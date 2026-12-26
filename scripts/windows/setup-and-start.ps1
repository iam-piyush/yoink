param(
    [string]$ExtensionId = "",
    [switch]$Rebuild,
    [switch]$NoOpen,
    [switch]$Stop
)

$ErrorActionPreference = "Stop"

# Yoink One-Command Setup & Launcher (Windows, PowerShell 5.1+/7+, no admin required)
$RepoRoot = (Resolve-Path "$PSScriptRoot\..\..").Path
$BackendDir = Join-Path $RepoRoot "apps\backend"
$ExtDir = Join-Path $RepoRoot "apps\extension"
$WebDir = Join-Path $RepoRoot "apps\web"
$VenvDir = Join-Path $BackendDir ".venv"
$VenvPython = Join-Path $VenvDir "Scripts\python.exe"
$YoinkExe = Join-Path $VenvDir "Scripts\yoink.exe"

$DataDir = if ($env:YOINK_DATA_DIR) { $env:YOINK_DATA_DIR } else { Join-Path $env:LOCALAPPDATA "Yoink" }
$RunDir = Join-Path $DataDir "run"
$LogDir = Join-Path $DataDir "logs"
$BackendPidFile = Join-Path $RunDir "backend.pid"
$WebPidFile = Join-Path $RunDir "web.pid"
$BackendUrl = "http://127.0.0.1:47620"
$WebUrl = "http://127.0.0.1:3000"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Stop-ProcessTree {
    param([int]$ProcessId)
    & taskkill /T /F /PID $ProcessId *> $null
}

function Stop-PidFile {
    param([string]$PidFile, [string]$Label)
    if (Test-Path $PidFile) {
        $rawPid = (Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
        if ($rawPid -match '^\d+$') {
            $proc = Get-Process -Id ([int]$rawPid) -ErrorAction SilentlyContinue
            if ($proc) {
                Write-Host "==> Stopping $Label (pid $rawPid)..."
                Stop-ProcessTree -ProcessId ([int]$rawPid)
            }
        }
        Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
    }
}

if ($Stop) {
    Stop-PidFile -PidFile $WebPidFile -Label "dashboard"
    Stop-PidFile -PidFile $BackendPidFile -Label "backend"
    Write-Host "Stopped."
    exit 0
}

if ($ExtensionId -and ($ExtensionId -notmatch '^[a-p]{32}$')) {
    throw "Invalid Chrome Extension ID (expected 32 lowercase characters a-p)."
}

# Prerequisite checks
$Python = Get-Command python -ErrorAction SilentlyContinue
if (-not $Python) {
    throw "Python 3.12+ is required. Install from https://www.python.org/downloads/."
}
& python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)"
if ($LASTEXITCODE -ne 0) {
    throw "Python 3.12 or newer is required."
}
if (-not (Get-Command node -ErrorAction SilentlyContinue) -or -not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
    throw "Node.js 20+ and npm are required. Install from https://nodejs.org/."
}

function Test-UrlOk {
    param([string]$Url)
    try {
        $resp = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 2
        return ($resp.StatusCode -lt 500)
    } catch {
        return $false
    }
}

function Wait-ForUrl {
    param([string]$Url, [string]$Label, [int]$TimeoutSeconds = 25)
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        if (Test-UrlOk -Url $Url) { return }
        Start-Sleep -Milliseconds 250
    }
    throw "Timed out waiting for $Label at $Url"
}

New-Item -ItemType Directory -Force -Path $DataDir, $RunDir, $LogDir | Out-Null

# 1. Backend venv + install
if (-not (Test-Path $YoinkExe) -or $Rebuild) {
    Write-Host "==> Setting up Python backend..."
    if (-not (Test-Path $VenvDir)) {
        & python -m venv $VenvDir
    }
    & $VenvPython -m pip install --upgrade pip
    & $VenvPython -m pip install -e $BackendDir
}

# 2. Extension deps + dist/ build
if (-not (Test-Path (Join-Path $ExtDir "node_modules"))) {
    Write-Host "==> Installing extension dependencies..."
    Push-Location $ExtDir
    & npm.cmd install
    Pop-Location
}
if (-not (Test-Path (Join-Path $ExtDir "dist\manifest.json")) -or $Rebuild) {
    Write-Host "==> Building Chrome extension..."
    Push-Location $ExtDir
    & npm.cmd run build
    Pop-Location
}

# 3. Dashboard deps + .env.local + build
if (-not (Test-Path (Join-Path $WebDir "node_modules"))) {
    Write-Host "==> Installing dashboard dependencies..."
    Push-Location $WebDir
    & npm.cmd install
    Pop-Location
}
$EnvLocal = Join-Path $WebDir ".env.local"
if (-not (Test-Path $EnvLocal)) {
    $EnvContent = "NEXT_PUBLIC_YOINK_API_URL=http://127.0.0.1:47620`r`nNEXT_PUBLIC_YOINK_WS_URL=ws://127.0.0.1:47620/api/v1/events`r`nYOINK_AUTO_PAIR=true`r`n"
    [System.IO.File]::WriteAllText($EnvLocal, $EnvContent, $Utf8NoBom)
    Write-Host "==> Created apps\web\.env.local (loopback auto-pair enabled)"
}
if (-not (Test-Path (Join-Path $WebDir ".next\BUILD_ID")) -or $Rebuild) {
    Write-Host "==> Building Next.js dashboard..."
    Push-Location $WebDir
    & npm.cmd run build
    Pop-Location
}

# 4. Native Messaging host registration
$HostInstaller = Join-Path $PSScriptRoot "install-native-host.ps1"
if ($ExtensionId) {
    Write-Host "==> Registering Native Messaging host for $ExtensionId..."
    & $HostInstaller -ExtensionId $ExtensionId
} else {
    $ManifestFile = Join-Path $DataDir "com.yoink.native_host.json"
    if (-not (Test-Path $ManifestFile)) {
        Write-Host ""
        Write-Host "==> Chrome extension setup (one-time manual Chrome step):"
        Write-Host "    1. Open chrome://extensions -> enable Developer mode"
        Write-Host "    2. Click Load unpacked -> select: $ExtDir\dist"
        Write-Host "    3. Copy the 32-character Extension ID"
        $InputId = Read-Host "    Paste Extension ID to register Native Host now (Enter to skip)"
        if ($InputId) {
            $InputId = $InputId.Trim()
            if ($InputId -match '^[a-p]{32}$') {
                & $HostInstaller -ExtensionId $InputId
            } else {
                Write-Host "    WARNING: Invalid Extension ID format; skipping Native Host registration."
            }
        }
        Write-Host ""
    }
}

$BackendProc = $null
$WebProc = $null

try {
    if (Test-UrlOk -Url "$BackendUrl/api/v1/health") {
        Write-Host "==> Backend already running at $BackendUrl"
    } else {
        Write-Host "==> Starting Yoink backend ($BackendUrl)..."
        $BackendProc = Start-Process -FilePath $YoinkExe -ArgumentList "serve" `
            -RedirectStandardOutput (Join-Path $LogDir "backend.log") `
            -RedirectStandardError (Join-Path $LogDir "backend.err.log") `
            -NoNewWindow -PassThru
        [System.IO.File]::WriteAllText($BackendPidFile, "$($BackendProc.Id)`r`n", $Utf8NoBom)
        Wait-ForUrl -Url "$BackendUrl/api/v1/health" -Label "backend" -TimeoutSeconds 25
    }

    if (Test-UrlOk -Url $WebUrl) {
        Write-Host "==> Dashboard already running at $WebUrl"
    } else {
        Write-Host "==> Starting Next.js dashboard ($WebUrl)..."
        $WebProc = Start-Process -FilePath "npm.cmd" -ArgumentList @("run", "start") `
            -WorkingDirectory $WebDir `
            -RedirectStandardOutput (Join-Path $LogDir "web.log") `
            -RedirectStandardError (Join-Path $LogDir "web.err.log") `
            -NoNewWindow -PassThru
        [System.IO.File]::WriteAllText($WebPidFile, "$($WebProc.Id)`r`n", $Utf8NoBom)
        Wait-ForUrl -Url $WebUrl -Label "dashboard" -TimeoutSeconds 25
    }

    Write-Host ""
    Write-Host "Yoink is ready:"
    Write-Host "  Dashboard: $WebUrl"
    Write-Host "  Backend:   $BackendUrl"
    Write-Host "  Extension: $ExtDir\dist"
    Write-Host "  Logs:      $LogDir"

    if (-not $NoOpen -and ($env:YOINK_NO_OPEN -ne "1")) {
        Start-Process $WebUrl | Out-Null
    }

    if ($BackendProc -or $WebProc) {
        Write-Host ""
        Write-Host "Press Ctrl+C to stop Yoink."
        while ($true) {
            if ($BackendProc -and $BackendProc.HasExited) {
                throw "Backend exited unexpectedly. Check $LogDir\backend.err.log"
            }
            if ($WebProc -and $WebProc.HasExited) {
                throw "Dashboard exited unexpectedly. Check $LogDir\web.err.log"
            }
            Start-Sleep -Seconds 1
        }
    }
} finally {
    if ($WebProc -and -not $WebProc.HasExited) {
        Stop-ProcessTree -ProcessId $WebProc.Id
    }
    if ($BackendProc -and -not $BackendProc.HasExited) {
        Stop-ProcessTree -ProcessId $BackendProc.Id
    }
    if ($WebProc) { Remove-Item $WebPidFile -Force -ErrorAction SilentlyContinue }
    if ($BackendProc) { Remove-Item $BackendPidFile -Force -ErrorAction SilentlyContinue }
}
