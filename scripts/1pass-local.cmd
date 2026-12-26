@echo off
setlocal DisableDelayedExpansion
node.exe "%~dp0package\lib\cli.js" local %*
exit /b %errorlevel%
