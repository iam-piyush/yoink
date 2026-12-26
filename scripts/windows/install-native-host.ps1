param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[a-p]{32}$')]
    [string]$ExtensionId
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path "$PSScriptRoot\..\..").Path
$VenvPython = Join-Path $RepoRoot "apps\backend\.venv\Scripts\python.exe"
if (-not (Test-Path $VenvPython)) {
    throw "Backend venv not found at $VenvPython. Run scripts\windows\install.ps1 first."
}

# Reject cmd.exe metacharacters in interpreter path to prevent batch command injection.
if ($VenvPython -match '[&|<>^"%!\r\n]') {
    throw "Unsupported special characters in Python path: $VenvPython"
}

$DataDir = if ($env:YOINK_DATA_DIR) { $env:YOINK_DATA_DIR } else { Join-Path $env:LOCALAPPDATA "Yoink" }
if ($DataDir -match '[&|<>^"%!\r\n]') {
    throw "Unsupported special characters in YOINK_DATA_DIR: $DataDir"
}
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$WrapperPath = Join-Path $DataDir "native-host-launcher.bat"
$WrapperContent = "@echo off`r`nsetlocal`r`nset `"YOINK_DATA_DIR=$DataDir`"`r`n`"$VenvPython`" -m yoink.native_host %*`r`n"
[System.IO.File]::WriteAllText($WrapperPath, $WrapperContent, $Utf8NoBom)

$HostName = "com.yoink.native_host"
$ManifestPath = Join-Path $DataDir "$HostName.json"
$Manifest = @{
    name            = $HostName
    description     = "Yoink Local Download Manager Native Messaging Host"
    path            = $WrapperPath
    type            = "stdio"
    allowed_origins = @("chrome-extension://$ExtensionId/")
} | ConvertTo-Json -Depth 4
# Write UTF-8 WITHOUT BOM (PowerShell 5.1 Set-Content -Encoding UTF8 emits a BOM that Chromium rejects).
[System.IO.File]::WriteAllText($ManifestPath, $Manifest, $Utf8NoBom)

# Register per-user HKCU keys (no Administrator privileges required)
$RegPaths = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Chromium\NativeMessagingHosts\$HostName"
)

foreach ($RegPath in $RegPaths) {
    $ParentKey = Split-Path $RegPath -Parent
    if (Test-Path (Split-Path $ParentKey -Parent)) {
        New-Item -Path $RegPath -Force | Out-Null
        Set-ItemProperty -Path $RegPath -Name "(default)" -Value $ManifestPath
        Write-Host "Registered $RegPath -> $ManifestPath"
    }
}

Write-Host "Native Messaging host registered for extension ID: $ExtensionId"
Write-Host "Restart your browser if it does not immediately detect the host."
