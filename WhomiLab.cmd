@echo off
cd /d "%~dp0"
if not exist "artifacts\WhomiLab\package.json" (
  call npm.cmd run desktop:lab:build
  if errorlevel 1 (
    pause
    exit /b 1
  )
)
powershell.exe -NoProfile -Command "Start-Process -FilePath node.exe -ArgumentList 'scripts/desktop-lab/open.mjs' -WindowStyle Hidden"
if errorlevel 1 pause
