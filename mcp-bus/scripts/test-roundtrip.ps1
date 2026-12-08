# Test de bout en bout : `claude -p` publie un message sur le bus, `codex exec` le relit
# et répond, puis le fil est vérifié directement dans SQLite.
# Prérequis : le bus tourne (scripts/start-bus.ps1) et data/token existe.
# Aucune configuration globale n'est modifiée : les deux CLI reçoivent le serveur MCP
# uniquement pour cet appel.
param(
    [string]$Url = "http://127.0.0.1:8787/mcp",
    # Modèle Codex ; vide = celui de ~/.codex/config.toml
    [string]$CodexModel = ""
)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$token = (Get-Content (Join-Path $root "data\token") -Raw).Trim()
$env:DANDY_BUS_TOKEN = $token

$thread = "roundtrip-" + (Get-Date -Format "yyyyMMdd-HHmmss")
$nonce = [guid]::NewGuid().ToString("N").Substring(0, 12)
$work = Join-Path ([System.IO.Path]::GetTempPath()) "dandy-bus-$thread"
New-Item -ItemType Directory -Force $work | Out-Null

# --- Claude : écrit ---
$claudeConfig = Join-Path $work "claude-mcp.json"
@{ mcpServers = @{ "dandy-bus" = @{ type = "http"; url = $Url; headers = @{ Authorization = "Bearer $token" } } } } |
    ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 $claudeConfig

Write-Host "1/3 claude -p publie dans le fil $thread (code $nonce)"
$claudeOut = claude -p "Tu es l'architecte (author=architect). Appelle l'outil post_message du serveur dandy-bus avec thread='$thread', author='architect', to='dev', content='Code de vérification : $nonce. Merci de confirmer la réception.'. Réponds ensuite uniquement par l'id renvoyé." `
    --mcp-config $claudeConfig --strict-mcp-config `
    --allowedTools "mcp__dandy-bus__post_message" --output-format text
if ($LASTEXITCODE -ne 0) { throw "claude -p a échoué : $claudeOut" }
Write-Host "   claude : $claudeOut"

# --- Codex : relit et répond ---
Write-Host "2/3 codex exec relit le fil et répond"
# Codex écrit sa progression sur stderr : ne pas la traiter comme une erreur PowerShell.
$ErrorActionPreference = "Continue"
$codexLog = Join-Path $work "codex-stderr.log"
$modelArgs = @(); if ($CodexModel) { $modelArgs = @("-m", $CodexModel) }
$codexOut = $null | codex exec @modelArgs --skip-git-repo-check --ephemeral --sandbox read-only -C $work `
    -c "mcp_servers.dandy-bus.url=`"$Url`"" `
    -c 'mcp_servers.dandy-bus.bearer_token_env_var="DANDY_BUS_TOKEN"' `
    -c 'mcp_servers.dandy-bus.default_tools_approval_mode="approve"' `
    "Tu es le développeur (author=dev). Avec le serveur MCP dandy-bus, appelle read_messages avec thread='$thread', trouve le code de vérification laissé par l'architecte, puis appelle post_message avec thread='$thread', author='dev', to='architect', content='Reçu, code <le code>'. Termine en écrivant uniquement le code trouvé." 2>$codexLog
if ($LASTEXITCODE -ne 0) { throw "codex exec a échoué (voir $codexLog) : $codexOut" }
$ErrorActionPreference = "Stop"
$codexLast = ($codexOut | Select-Object -Last 1)
Write-Host "   codex : $codexLast"

# --- Vérification directe dans SQLite ---
Write-Host "3/3 vérification du fil dans SQLite"
$env:DANDY_BUS_DB = Join-Path $root "data\bus.sqlite"
$msgs = & (Join-Path $root "target\release\dandy-bus.exe") dump $thread | ConvertFrom-Json
$msgs | Format-Table id, author, recipient, content -AutoSize | Out-String | Write-Host

$fromClaude = $msgs | Where-Object { $_.author -eq "architect" -and $_.content -like "*$nonce*" }
$fromCodex = $msgs | Where-Object { $_.author -eq "dev" -and $_.content -like "*$nonce*" }
if ($fromClaude -and $fromCodex -and ($codexOut -join "`n") -like "*$nonce*") {
    Write-Host "SUCCÈS : Claude a écrit, Codex a relu le même fil et a répondu." -ForegroundColor Green
    exit 0
}
Write-Host "ÉCHEC : message Claude=$([bool]$fromClaude), réponse Codex=$([bool]$fromCodex)" -ForegroundColor Red
exit 1
