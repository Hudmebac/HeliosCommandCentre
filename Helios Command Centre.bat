@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title Helios Command Centre

set "ELECTRON=node_modules\electron\dist\electron.exe"

if not exist "%ELECTRON%" (
  echo   First run: installing dependencies...
  echo.
  call npm install --no-audit --no-fund
  if errorlevel 1 goto :failed
  if not exist "%ELECTRON%" (
    echo   Downloading the Electron runtime...
    node node_modules\electron\install.js
    if errorlevel 1 goto :failed
  )
)

if not exist "%ELECTRON%" goto :failed
start "" "%ELECTRON%" "%~dp0."
exit /b 0

:failed
echo.
echo   Helios could not start.
echo   Open a terminal here and run:
echo.
echo       npm install
echo       node node_modules\electron\install.js
echo       npm run diagnose
echo.
pause
exit /b 1
