# Script di installazione locale di Antigravity Swarm Monitor in Antigravity IDE
$ErrorActionPreference = "Stop"

$workspace = Split-Path -Parent $PSScriptRoot
Set-Location $workspace

$pkg = Get-Content (Join-Path $workspace "package.json") -Raw | ConvertFrom-Json
$publisher = $pkg.publisher
$name = $pkg.name
$version = $pkg.version

Write-Host "==> Compilazione estensione..." -ForegroundColor Cyan
node esbuild.js --minify

$vsix = Join-Path $workspace "$name-$version.vsix"
Write-Host "==> Confezionamento pacchetto VSIX..." -ForegroundColor Cyan
npx --yes @vscode/vsce package --no-dependencies --allow-missing-repository --out $vsix

$ideCli = "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd"

if (Test-Path $ideCli) {
    Write-Host "==> Registrazione estensione in Antigravity IDE CLI..." -ForegroundColor Cyan
    & $ideCli --install-extension $vsix --force
} else {
    Write-Host "==> Fallback: copia cartella estensione..." -ForegroundColor Yellow
    $targetDir = "$env:USERPROFILE\.antigravity-ide\extensions\$publisher.$name-$version-universal"
    if (Test-Path $targetDir) {
        Remove-Item -Recurse -Force $targetDir
    }
    New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
    Copy-Item "package.json" -Destination $targetDir
    Copy-Item "package.nls*.json" -Destination $targetDir -ErrorAction SilentlyContinue
    Copy-Item "README.md" -Destination $targetDir -ErrorAction SilentlyContinue
    Copy-Item "CHANGELOG.md" -Destination $targetDir -ErrorAction SilentlyContinue
    Copy-Item "LICENSE" -Destination $targetDir -ErrorAction SilentlyContinue
    Copy-Item -Recurse "l10n" -Destination "$targetDir\l10n" -ErrorAction SilentlyContinue
    Copy-Item -Recurse "out" -Destination "$targetDir\out"
    Copy-Item -Recurse "media" -Destination "$targetDir\media"
}

Write-Host "==> Estensione installata e registrata con successo!" -ForegroundColor Green
Write-Host "Ricarica la finestra di Antigravity (Ctrl+Shift+P -> Developer: Reload Window)." -ForegroundColor Yellow
