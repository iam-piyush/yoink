# Yoink Windows Bootstrap Script (PowerShell 5.1+ / 7+, no admin required)
$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path "$PSScriptRoot\..\..").Path
$BackendDir = Join-Path $RepoRoot "apps\backend"
$ExtDir = Join-Path $RepoRoot "apps\extension"
$WebDir = Join-Path $RepoRoot "apps\web"

Write-Host "==> Checking Python & Node.js..."
$Python = Get-Command python -ErrorAction SilentlyContinue
if (-not $Python) {
    throw "Python 3.12+ is required. Install from https://www.python.org/downloads/."
}
& python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)"
if ($LASTEXITCODE -ne 0) {
    throw "Python 3.12 or newer is required."
}
$Node = Get-Command node -ErrorAction SilentlyContinue
if (-not $Node) {
    throw "Node.js 20+ is required. Install from https://nodejs.org/."
}

$VenvDir = Join-Path $BackendDir ".venv"
if (-not (Test-Path $VenvDir)) {
    & python -m venv $VenvDir
}
$VenvPython = Join-Path $VenvDir "Scripts\python.exe"
& $VenvPython -m pip install --upgrade pip
& $VenvPython -m pip install -e $BackendDir

Push-Location $ExtDir
npm install
npm run build
Pop-Location

Push-Location $WebDir
npm install
Pop-Location

& (Join-Path $VenvDir "Scripts\yoink.exe") doctor

Write-Host ""
Write-Host "Yoink setup complete!"
Write-Host "Next steps:"
Write-Host "  1. Start backend:   $VenvDir\Scripts\yoink.exe serve"
Write-Host "  2. Start dashboard: cd `"$WebDir`"; npm run dev"
Write-Host "  3. Load extension:  chrome://extensions -> Developer mode -> Load unpacked -> $ExtDir\dist"
Write-Host "  4. Register host:   $PSScriptRoot\install-native-host.ps1 -ExtensionId <EXTENSION_ID>"
