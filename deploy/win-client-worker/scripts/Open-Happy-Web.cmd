@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -OpenBrowser %*
set "code=%errorlevel%"
if not defined HAPPY_NON_INTERACTIVE if not "%code%"=="0" pause
exit /b %code%
