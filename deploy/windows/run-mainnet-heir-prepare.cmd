@echo off
cd /d "%~dp0..\.."
set EV_NETWORK=mainnet
rem Succession, step one: set the running cluster aside as the predecessor (files moved, nothing deleted),
rem then generate the heir's tenant key pair and print the address to fund.
node deploy\testnet\prepare-heir.js || goto :end
set EVERLINK_STAGE=keys
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\testnet\run.ps1"
:end
echo.
timeout /t 900
