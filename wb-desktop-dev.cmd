@echo off
rem wb-desktop DEV launcher (Kilo preview build)
rem Isolated on purpose: port 3084 + own data dir, safe beside the production 3081 instance
set "ELECTRON=%~dp0node_modules\electron\dist\electron.exe"
if not exist "%ELECTRON%" (
  echo [wb-dev] Electron not found. Run in this folder: pnpm install ^&^& pnpm build
  pause
  exit /b 1
)
set "WB_PORT=3084"
set "WB_LAN_PORT=0"
set "USERPROFILE=%LOCALAPPDATA%\wbhub-dev-exe-data"
set "HOME=%LOCALAPPDATA%\wbhub-dev-exe-data"
if not exist "%LOCALAPPDATA%\wbhub-dev-exe-data" mkdir "%LOCALAPPDATA%\wbhub-dev-exe-data"
echo [wb-dev] port 3084, data: %LOCALAPPDATA%\wbhub-dev-exe-data
start "" "%ELECTRON%" "%~dp0dist\main.cjs"
