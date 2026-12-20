@echo off
setlocal
cd /d "%~dp0..\..\.."
set "WHOMI_LAB_OUTPUT=%CD%\artifacts\whomi-ui\desktop\demo"
if not exist "%WHOMI_LAB_OUTPUT%\Whomi.html" (
  call npm.cmd run ui:build -- desktop
  if errorlevel 1 exit /b 1
)
set ELECTRON_RUN_AS_NODE=
start "" "node_modules\electron\dist\electron.exe" "src\dev\style-lab\desktop.cjs" --whomi-desktop-preview
