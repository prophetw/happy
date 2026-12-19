@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
echo ============================================================
echo   Happy Windows Client + Worker Installer
echo   Default: Native Windows (no WSL2 or Node.js required)
echo   Optional: WSL2 Linux (-RuntimeMode wsl2)
echo ============================================================
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%scripts\install.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
  echo.
  echo [ERROR] Installation exited with code %EXIT_CODE%.
)
if "%HAPPY_NON_INTERACTIVE%"=="" (
  if not "%EXIT_CODE%"=="0" if "%~1"=="" pause
)
exit /b %EXIT_CODE%
