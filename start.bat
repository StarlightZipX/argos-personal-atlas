@echo off
title ARGOS Personal Atlas - Live World Explorer
cd /d "%~dp0"
echo Starting ARGOS Personal Atlas on http://localhost:3847 ...
start "" "http://localhost:3847"
node --use-system-ca "%~dp0server.js"
pause
