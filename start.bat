@echo off
cd /d "%~dp0"
echo Lancement de App Sauvegardes...
call npm start
if errorlevel 1 (
    echo.
    echo Une erreur est survenue au lancement.
    pause
)
