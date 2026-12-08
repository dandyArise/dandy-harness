//! Stockage SQLite (mode WAL) des messages du bus.

use std::path::Path;
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result};
use rusqlite::{params, Connection};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct Message {
    pub id: i64,
    pub thread: String,
    pub author: String,
    pub recipient: Option<String>,
    pub content: String,
    pub created_at: String,
}

#[derive(Clone)]
pub struct Store {
    conn: Arc<Mutex<Connection>>,
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(dir) = path.parent() {
            if !dir.as_os_str().is_empty() {
                std::fs::create_dir_all(dir)
                    .with_context(|| format!("création du dossier {}", dir.display()))?;
            }
        }
        let conn = Connection::open(path)
            .with_context(|| format!("ouverture de {}", path.display()))?;
        let mode: String = conn.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
        anyhow::ensure!(mode.eq_ignore_ascii_case("wal"), "mode WAL refusé : {mode}");
        conn.execute_batch(
            "PRAGMA synchronous=NORMAL;
             PRAGMA busy_timeout=5000;
             CREATE TABLE IF NOT EXISTS messages (
                 id         INTEGER PRIMARY KEY AUTOINCREMENT,
                 thread     TEXT NOT NULL,
                 author     TEXT NOT NULL,
                 recipient  TEXT,
                 content    TEXT NOT NULL,
                 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
             );
             CREATE INDEX IF NOT EXISTS messages_thread_id ON messages(thread, id);",
        )?;
        Ok(Self { conn: Arc::new(Mutex::new(conn)) })
    }

    pub fn post(&self, thread: &str, author: &str, recipient: Option<&str>, content: &str) -> Result<Message> {
        let conn = self.conn.lock().expect("verrou SQLite empoisonné");
        conn.query_row(
            "INSERT INTO messages (thread, author, recipient, content) VALUES (?1, ?2, ?3, ?4)
             RETURNING id, thread, author, recipient, content, created_at",
            params![thread, author, recipient, content],
            row_to_message,
        )
        .context("insertion du message")
    }

    /// Messages du fil dont l'id est strictement supérieur à `after_id`, par ordre croissant.
    pub fn read(&self, thread: &str, after_id: i64, limit: u32) -> Result<Vec<Message>> {
        let conn = self.conn.lock().expect("verrou SQLite empoisonné");
        let mut stmt = conn.prepare_cached(
            "SELECT id, thread, author, recipient, content, created_at FROM messages
             WHERE thread = ?1 AND id > ?2 ORDER BY id LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![thread, after_id, limit], row_to_message)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().context("lecture des messages")
    }
}

fn row_to_message(r: &rusqlite::Row<'_>) -> rusqlite::Result<Message> {
    Ok(Message {
        id: r.get(0)?,
        thread: r.get(1)?,
        author: r.get(2)?,
        recipient: r.get(3)?,
        content: r.get(4)?,
        created_at: r.get(5)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn post_then_read_in_order_and_wal() {
        let dir = std::env::temp_dir().join(format!("dandy-bus-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = Store::open(&dir.join("bus.sqlite")).unwrap();
        let a = store.post("t1", "architect", Some("dev"), "bonjour").unwrap();
        store.post("autre", "po", None, "ailleurs").unwrap();
        let b = store.post("t1", "dev", None, "reçu").unwrap();
        let all = store.read("t1", 0, 50).unwrap();
        assert_eq!(all.iter().map(|m| m.id).collect::<Vec<_>>(), vec![a.id, b.id]);
        assert_eq!(all[0].recipient.as_deref(), Some("dev"));
        assert_eq!(store.read("t1", a.id, 50).unwrap().len(), 1);
        assert!(dir.join("bus.sqlite-wal").exists());
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
