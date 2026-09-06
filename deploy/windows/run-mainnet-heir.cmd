@echo off
cd /d "%~dp0..\.."
set EV_NETWORK=mainnet
set EVERLINK_MOMENTS=2
set EVERLINK_STAGE=deploy
rem Succession, step two: deploy the heir on a fresh tenant, told which account it inherits from.
if not exist deploy\testnet\predecessor.address.txt (echo no deploy\testnet\predecessor.address.txt: run run-mainnet-heir-prepare.cmd first & goto :end)
set /p EVERLINK_PREDECESSOR=<deploy\testnet\predecessor.address.txt
echo heir of %EVERLINK_PREDECESSOR%
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\testnet\run.ps1"
:end
echo.
echo (full log in deploy\testnet\out\run.log)
timeout /t 900
