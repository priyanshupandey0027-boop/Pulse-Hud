@echo off
title PulseHUD Telemetry Server
cd /d "%~dp0"
echo Starting PulseHUD on http://127.0.0.1:4177 ...
start "" cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:4177"
node server.js
pause
