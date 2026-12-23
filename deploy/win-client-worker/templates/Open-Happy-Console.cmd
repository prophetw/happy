@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install.ps1" -OpenConsole %*
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" if "%HAPPY_NON_INTERACTIVE%"=="" pause
exit /b %EXIT_CODE%
