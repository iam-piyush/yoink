$ErrorActionPreference = "Stop"

$HostName = "com.yoink.native_host"
$DataDir = if ($env:YOINK_DATA_DIR) { $env:YOINK_DATA_DIR } else { Join-Path $env:LOCALAPPDATA "Yoink" }

$RegPaths = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Chromium\NativeMessagingHosts\$HostName"
)

foreach ($RegPath in $RegPaths) {
    if (Test-Path $RegPath) {
        Remove-Item -Path $RegPath -Recurse -Force
        Write-Host "Removed registry key $RegPath"
    }
}

Remove-Item -Path (Join-Path $DataDir "$HostName.json") -Force -ErrorAction SilentlyContinue
Remove-Item -Path (Join-Path $DataDir "native-host-launcher.bat") -Force -ErrorAction SilentlyContinue
Write-Host "Yoink Native Messaging host uninstalled. User downloads and SQLite DB were preserved."
