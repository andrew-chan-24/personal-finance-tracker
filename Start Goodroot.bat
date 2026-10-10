@echo off
setlocal
cd /d "%~dp0"
start "Goodroot local app" /min powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-goodroot.ps1"
endlocal
