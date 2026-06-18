@echo off
title Orthopride Guarulhos - Disparador WhatsApp

echo.
echo ================================================
echo   Time MM - Disparador WhatsApp
echo ================================================
echo.

node -v >nul 2>&1
if %errorlevel% neq 0 (
    echo [ERRO] Node.js nao encontrado!
    echo.
    echo Instale o Node.js em: https://nodejs.org
    echo Versao LTS recomendada
    echo.
    pause
    exit /b 1
)

echo [OK] Node.js encontrado:
node -v

if not exist "node_modules" (
    echo.
    echo [INFO] Instalando dependencias...
    echo       Aguarde, pode demorar alguns minutos
    echo.
    npm install
    if %errorlevel% neq 0 (
        echo.
        echo [ERRO] Falha na instalacao das dependencias.
        pause
        exit /b 1
    )
    echo.
    echo [OK] Dependencias instaladas!
)

if not exist "data" mkdir data

echo.
echo [INFO] Iniciando servidor na porta 2002...
echo.
echo ================================================
echo   Acesse: http://localhost:2002
echo   Pressione CTRL+C para encerrar
echo ================================================
echo.

start /b cmd /c "timeout /t 3 >nul && start http://localhost:2002/login.html"

node server.js

pause
