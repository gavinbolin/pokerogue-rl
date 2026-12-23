@echo off
rem PlaySteam.bat - Steam launcher for the PokeRogue RL training sim.
rem Starts the sim server on http://127.0.0.1:8765/ if it is not already running,
rem opens it fullscreen in Chrome with its own profile, waits until that Chrome
rem window is closed, then stops the server only if this launcher started it.
rem   PlaySteam.bat --dry-run   do everything except open Chrome, then clean up.
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\play-steam.ps1" %*
exit /b %ERRORLEVEL%
