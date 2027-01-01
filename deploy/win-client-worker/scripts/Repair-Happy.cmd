@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0repair.ps1" %*
set "code=%errorlevel%"
if not defined HAPPY_NON_INTERACTIVE pause
exit /b %code%
