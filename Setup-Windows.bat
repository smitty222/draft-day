@echo off
cd /d "%~dp0"
where npm >nul 2>nul || (echo Please install Node.js first: https://nodejs.org & pause & exit /b 1)
call npm install
call npm run setup
pause