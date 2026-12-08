//! dandy-bus : serveur MCP (Streamable HTTP) qui sert de fil de discussion partagé
//! entre ChatGPT (PO), Claude Code (architecte) et Codex (développeur).
//!
//! Configuration par variables d'environnement :
//! - `DANDY_BUS_ADDR`          adresse d'écoute (défaut 127.0.0.1:8787)
//! - `DANDY_BUS_DB`            fichier SQLite (défaut ./data/bus.sqlite)
//! - `DANDY_BUS_TOKEN`         jeton secret ; s'il est défini, chaque requête MCP doit
//!   présenter `Authorization: Bearer <jeton>` ou passer par
//!   l'URL `/mcp/<jeton>` (pour les clients sans en-têtes)
//! - `DANDY_BUS_ALLOWED_HOSTS` hôtes supplémentaires acceptés (séparés par des virgules),
//!   ex. le domaine du tunnel ; `*` désactive le contrôle
//!   (refusé sans jeton)

mod store;

use std::net::SocketAddr;
use std::path::PathBuf;

use anyhow::{bail, Context, Result};
use axum::{
    extract::{Request, State},
    http::{header, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use rmcp::{
    handler::server::{router::tool::ToolRouter, wrapper::Parameters},
    model::{ServerCapabilities, ServerConfig},
    schemars, tool, tool_handler, tool_router,
    transport::streamable_http_server::{
        session::local::LocalSessionManager, StreamableHttpServerConfig, StreamableHttpService,
    },
    ServerHandler,
};
use serde::Deserialize;
use store::Store;

const MAX_CONTENT_BYTES: usize = 64 * 1024;
const DEFAULT_LIMIT: u32 = 50;
const MAX_LIMIT: u32 = 200;

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct PostMessageArgs {
    /// Identifiant du fil (projet ou sujet), ex. "demo".
    pub thread: String,
    /// Rôle de l'auteur : "po" (ChatGPT), "architect" (Claude), "dev" (Codex) ou "human".
    pub author: String,
    /// Destinataire facultatif (même vocabulaire que `author`), absent = tout le monde.
    #[serde(default)]
    pub to: Option<String>,
    /// Texte du message (64 Kio maximum).
    pub content: String,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct ReadMessagesArgs {
    /// Identifiant du fil à lire.
    pub thread: String,
    /// Ne renvoyer que les messages d'id strictement supérieur (0 ou absent = depuis le début).
    #[serde(default)]
    pub after_id: Option<i64>,
    /// Nombre maximal de messages (défaut 50, maximum 200).
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Clone)]
pub struct Bus {
    store: Store,
    tool_router: ToolRouter<Self>,
}

fn check_label(name: &str, value: &str) -> Result<(), String> {
    let ok = !value.is_empty()
        && value.len() <= 64
        && value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    if ok {
        Ok(())
    } else {
        Err(format!("`{name}` doit faire 1 à 64 caractères [A-Za-z0-9._-]"))
    }
}

#[tool_router]
impl Bus {
    pub fn new(store: Store) -> Self {
        Self { store, tool_router: Self::tool_router() }
    }

    #[tool(
        description = "Publie un message dans un fil partagé entre les agents (PO, architecte, développeur, humain). Renvoie le message enregistré avec son id.",
        annotations(title = "Publier un message", read_only_hint = false, destructive_hint = false, idempotent_hint = false, open_world_hint = false)
    )]
    async fn post_message(&self, Parameters(a): Parameters<PostMessageArgs>) -> Result<String, String> {
        check_label("thread", &a.thread)?;
        check_label("author", &a.author)?;
        if let Some(to) = &a.to {
            check_label("to", to)?;
        }
        if a.content.trim().is_empty() || a.content.len() > MAX_CONTENT_BYTES {
            return Err(format!("`content` doit être non vide et faire au plus {MAX_CONTENT_BYTES} octets"));
        }
        let store = self.store.clone();
        let msg = tokio::task::spawn_blocking(move || {
            store.post(&a.thread, &a.author, a.to.as_deref(), &a.content)
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))?;
        tracing::info!(id = msg.id, thread = %msg.thread, author = %msg.author, "message publié");
        serde_json::to_string(&msg).map_err(|e| e.to_string())
    }

    #[tool(
        description = "Lit les messages d'un fil partagé, du plus ancien au plus récent. Utiliser `after_id` avec le dernier id déjà lu pour ne récupérer que les nouveaux.",
        annotations(title = "Lire les messages", read_only_hint = true, open_world_hint = false)
    )]
    async fn read_messages(&self, Parameters(a): Parameters<ReadMessagesArgs>) -> Result<String, String> {
        check_label("thread", &a.thread)?;
        let after = a.after_id.unwrap_or(0).max(0);
        let limit = a.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
        let store = self.store.clone();
        let msgs = tokio::task::spawn_blocking(move || store.read(&a.thread, after, limit))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("{e:#}"))?;
        let last_id = msgs.last().map(|m| m.id).unwrap_or(after);
        serde_json::to_string(&serde_json::json!({ "messages": msgs, "last_id": last_id }))
            .map_err(|e| e.to_string())
    }
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for Bus {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build()).with_instructions(
            "Bus de discussion de dandy harness. Rôles : po = ChatGPT (Product Owner), \
             architect = Claude (architecte / tech lead), dev = Codex (développeur), human = décideur. \
             Lis le fil avec read_messages avant de répondre, puis publie avec post_message en \
             indiquant ton rôle dans `author`.",
        )
    }
}

#[derive(Clone)]
struct Auth {
    token: Option<String>,
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

async fn require_token(State(auth): State<Auth>, req: Request, next: Next) -> Response {
    let Some(token) = auth.token.as_deref() else {
        return next.run(req).await;
    };
    let path_ok = req
        .uri()
        .path()
        .strip_prefix("/mcp/")
        .is_some_and(|t| constant_time_eq(t.as_bytes(), token.as_bytes()));
    let header_ok = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .is_some_and(|t| constant_time_eq(t.trim().as_bytes(), token.as_bytes()));
    if path_ok || header_ok {
        next.run(req).await
    } else {
        tracing::warn!(path = %req.uri().path(), "requête refusée : jeton absent ou invalide");
        (StatusCode::UNAUTHORIZED, "jeton requis").into_response()
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,rmcp=warn".into()),
        )
        .init();

    let db = PathBuf::from(std::env::var("DANDY_BUS_DB").unwrap_or_else(|_| "data/bus.sqlite".into()));

    // `dandy-bus dump <fil>` : affiche le fil en JSON directement depuis SQLite (vérifications).
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("dump") {
        let thread = args.get(1).context("usage : dandy-bus dump <fil>")?;
        let msgs = Store::open(&db)?.read(thread, 0, u32::MAX)?;
        println!("{}", serde_json::to_string_pretty(&msgs)?);
        return Ok(());
    }

    let addr: SocketAddr = std::env::var("DANDY_BUS_ADDR")
        .unwrap_or_else(|_| "127.0.0.1:8787".into())
        .parse()
        .context("DANDY_BUS_ADDR invalide")?;
    let token = std::env::var("DANDY_BUS_TOKEN").ok().filter(|t| !t.is_empty());
    if let Some(t) = &token {
        if t.len() < 24 || !t.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            bail!("DANDY_BUS_TOKEN doit faire au moins 24 caractères [A-Za-z0-9_-]");
        }
    } else if !addr.ip().is_loopback() {
        bail!("écoute sur {addr} sans DANDY_BUS_TOKEN refusée");
    }
    let extra_hosts: Vec<String> = std::env::var("DANDY_BUS_ALLOWED_HOSTS")
        .unwrap_or_default()
        .split(',')
        .map(|h| h.trim().to_string())
        .filter(|h| !h.is_empty())
        .collect();

    let store = Store::open(&db)?;
    let mut config = StreamableHttpServerConfig::default();
    if extra_hosts.iter().any(|h| h == "*") {
        if token.is_none() {
            bail!("DANDY_BUS_ALLOWED_HOSTS=* exige DANDY_BUS_TOKEN");
        }
        config = config.disable_allowed_hosts();
    } else if !extra_hosts.is_empty() {
        let mut hosts = vec!["localhost".to_string(), "127.0.0.1".into(), "::1".into()];
        hosts.extend(extra_hosts.iter().cloned());
        config = config.with_allowed_hosts(hosts);
    }
    let ct = config.cancellation_token.clone();
    let service: StreamableHttpService<Bus, LocalSessionManager> = StreamableHttpService::new(
        move || Ok(Bus::new(store.clone())),
        Default::default(),
        config,
    );

    let mut mcp = Router::new().route_service("/mcp", service.clone());
    if let Some(t) = &token {
        mcp = mcp.route_service(&format!("/mcp/{t}"), service);
    }
    let app = mcp
        .layer(middleware::from_fn_with_state(Auth { token: token.clone() }, require_token))
        .route("/health", get(|| async { "ok" }));

    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .with_context(|| format!("écoute sur {addr}"))?;
    tracing::info!(
        %addr,
        db = %db.display(),
        token = token.is_some(),
        hosts = ?extra_hosts,
        "dandy-bus prêt sur http://{addr}/mcp"
    );
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            let _ = tokio::signal::ctrl_c().await;
            ct.cancel();
        })
        .await?;
    Ok(())
}
