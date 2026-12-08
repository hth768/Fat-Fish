@echo off
cd /d "%~dp0"
if not exist node_modules\.bin\tsx.cmd (
  call npm ci || exit /b 1
)
call npm start -- --with-core %*
