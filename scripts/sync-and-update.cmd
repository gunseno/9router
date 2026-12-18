@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0local-sync-update.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"
if %EXIT_CODE% neq 0 (
  echo.
  echo [9Router] Sync/Update gagal dengan exit code %EXIT_CODE%. Cek log di %%APPDATA%%\9router\logs\local-sync.log
)
exit /b %EXIT_CODE%
