# Expose le bus local en HTTPS via un tunnel rapide Cloudflare (aucun compte requis)
# et affiche l'URL secrète à donner à ChatGPT (mode développeur > connecteur MCP).
# Prérequis : le bus tourne (scripts/start-bus.ps1) et cloudflared est installé :
#   winget install --id Cloudflare.cloudflared
# L'URL contient le jeton : ne la partage pas. Ctrl+C coupe le tunnel.
param([int]$Port = 8787)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$token = (Get-Content (Join-Path $root "data\token") -Raw).Trim()

if (-not (Get-Command cloudflared -ErrorAction SilentlyContinue)) {
    throw "cloudflared introuvable. Installe-le avec : winget install --id Cloudflare.cloudflared"
}
try { Invoke-WebRequest "http://127.0.0.1:$Port/health" -UseBasicParsing | Out-Null }
catch { throw "Le bus ne répond pas sur le port $Port : lance d'abord scripts/start-bus.ps1" }

# L'en-tête Host est réécrit vers l'adresse locale : le contrôle anti-rebinding du serveur
# reste actif, et le jeton protège l'accès public.
$log = Join-Path ([System.IO.Path]::GetTempPath()) "dandy-bus-tunnel.log"
Remove-Item $log -ErrorAction SilentlyContinue
$proc = Start-Process cloudflared -PassThru -NoNewWindow -RedirectStandardError $log `
    -ArgumentList "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:$Port", "--http-host-header", "127.0.0.1:$Port"

$public = $null
for ($i = 0; $i -lt 60 -and -not $public; $i++) {
    Start-Sleep -Seconds 1
    if (Test-Path $log) {
        $m = Select-String -Path $log -Pattern "https://[a-z0-9-]+\.trycloudflare\.com" | Select-Object -First 1
        if ($m) { $public = $m.Matches[0].Value }
    }
}
if (-not $public) { Stop-Process $proc -ErrorAction SilentlyContinue; throw "URL du tunnel introuvable, voir $log" }

Write-Host ""
Write-Host "URL du connecteur ChatGPT (secrète) :" -ForegroundColor Green
Write-Host "  $public/mcp/$token"
Write-Host "Authentification du connecteur : aucune (le jeton est dans l'URL)."
Write-Host "Tunnel actif, Ctrl+C pour l'arrêter."
try { Wait-Process -Id $proc.Id } finally { Stop-Process $proc -ErrorAction SilentlyContinue }
