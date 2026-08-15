@echo off
setlocal
cd /d "%~dp0"

echo ============================================
echo   Build de l'executable App Sauvegardes
echo ============================================
echo.

REM Verifie que Node.js est installe
where node >nul 2>nul
if errorlevel 1 (
    echo [ERREUR] Node.js n'est pas installe ou pas dans le PATH.
    echo Installez-le depuis https://nodejs.org puis relancez ce script.
    pause
    exit /b 1
)

REM Installe les dependances si node_modules est absent
if not exist "node_modules" (
    echo Installation des dependances npm...
    call npm install
    if errorlevel 1 (
        echo [ERREUR] Echec de npm install.
        pause
        exit /b 1
    )
) else (
    echo Dependances deja presentes, verification rapide...
    call npm install
)

echo.
echo Compilation de l'executable portable avec electron-builder...
call npm run build
if errorlevel 1 (
    echo.
    echo [ERREUR] Le build a echoue.
    pause
    exit /b 1
)

echo.
echo ============================================
echo   Build termine avec succes !
echo   L'executable se trouve dans le dossier "dist"
echo ============================================
echo.

if exist "dist" (
    explorer "dist"
)

pause
