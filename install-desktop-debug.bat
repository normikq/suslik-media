@echo off
setlocal
chcp 65001 >nul
rem Let Windows PowerShell load its own modules even when started from pwsh.
set "PSModulePath="
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-desktop-debug.ps1" %*
if errorlevel 1 (
    echo Build or installation failed.
    pause
    exit /b 1
)
