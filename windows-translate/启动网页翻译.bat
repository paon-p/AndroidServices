@echo off
setlocal
set "NODE=%~dp0runtime\node\node.exe"
if not exist "%NODE%" (
    echo Offline runtime is missing. Copy the entire windows-translate folder.
    pause
    exit /b 1
)
"%NODE%" "%~dp0translate.mjs" start
if errorlevel 1 (
    pause
    exit /b 1
)
if /i not "%~1"=="--no-browser" start "" "http://127.0.0.1:8178/"
