# Démarre le bus MCP dandy-bus en local (http://127.0.0.1:8787/mcp).
# Le jeton secret est créé au premier lancement dans data/token (ignoré par git).
# -AllowedHosts : hôtes supplémentaires acceptés, ex. le domaine du tunnel, ou "*".
param(
    [string]$Address = "127.0.0.1:8787",
    [string]$AllowedHosts = ""
)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$tokenFile = Join-Path $root "data\token"
if (-not (Test-Path $tokenFile)) {
    New-Item -ItemType Directory -Force (Split-Path $tokenFile) | Out-Null
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $token = -join ($bytes | ForEach-Object { $_.ToString("x2") })
    [System.IO.File]::WriteAllText($tokenFile, $token)
    Write-Host "Jeton créé dans $tokenFile"
}

cargo build --release --quiet
if ($LASTEXITCODE -ne 0) { throw "échec de la compilation" }

$env:DANDY_BUS_TOKEN = (Get-Content $tokenFile -Raw).Trim()
$env:DANDY_BUS_ADDR = $Address
$env:DANDY_BUS_DB = Join-Path $root "data\bus.sqlite"
$env:DANDY_BUS_ALLOWED_HOSTS = $AllowedHosts
& (Join-Path $root "target\release\dandy-bus.exe")
