@echo off
setlocal
"%~dp0runtime\python\python.exe" -B -X utf8 "%~dp0excel-translate.py" %*
exit /b %errorlevel%
