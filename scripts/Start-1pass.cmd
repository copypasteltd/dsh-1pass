@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0"
where.exe node.exe >nul 2>nul
if errorlevel 1 (echo Install Node.js 20 or newer and put it on PATH. & pause & exit /b 1)
echo 1pass Local API - http://127.0.0.1:17831
echo Unlock once. This grants local apps under this OS account read access for the duration you enter.
echo Keep the window open. Stop with Ctrl+C. GUI locking does not stop this standalone session.
node.exe "%~dp0package\lib\cli.js" serve --ask-hours
if errorlevel 1 (echo Check DSH_HOME, the vault password, and port 17831. & pause & exit /b 1)
endlocal
