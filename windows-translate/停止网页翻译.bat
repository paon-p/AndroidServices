@echo off
setlocal
set "NODE=%~dp0runtime\node\node.exe"
if not exist "%NODE%" (
    echo Offline runtime is missing. Copy the entire windows-translate folder.
    pause
    exit /b 1
)
"%NODE%" "%~dp0translate.mjs" stop
if errorlevel 1 (
    pause
    exit /b 1
)
