@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows\setup-and-start.ps1" %*
exit /b %ERRORLEVEL%
