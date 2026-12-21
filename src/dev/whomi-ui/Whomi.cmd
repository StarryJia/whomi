@echo off
setlocal
cd /d "%~dp0..\..\.."
if not exist "artifacts\whomi-ui\v2\demo\Whomi.html" (
  call npm.cmd run ui:build
  if errorlevel 1 exit /b 1
)
set ELECTRON_RUN_AS_NODE=
start "" "node_modules\electron\dist\electron.exe" "src\dev\whomi-ui\desktop.cjs"
