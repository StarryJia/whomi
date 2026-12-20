@echo off
setlocal
cd /d "%~dp0..\..\.."
set "WHOMI_LAB_OUTPUT=%CD%\artifacts\whomi-ui\orange"
if not exist "%WHOMI_LAB_OUTPUT%\Whomi.html" (
  node src/dev/whomi-ui/build.mjs orange
  if errorlevel 1 exit /b 1
)
set ELECTRON_RUN_AS_NODE=
start "" "node_modules\electron\dist\electron.exe" "src\dev\whomi-ui\desktop.cjs"
