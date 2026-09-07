@echo off
cd /d "%~dp0..\.."
set EV_NETWORK=mainnet
set EVERLINK_MOMENTS=2
set EVERLINK_STAGE=deploy
rem Succession, step two: deploy the heir on a fresh tenant, told which account it inherits from.
rem The hosts known to form a mesh go first (as in run-mainnet-2h-known-hosts.cmd); a host without a free slot is skipped.
set EVERLINK_PREFER_HOSTS=rfW86DFVRKUCc53pKdWTyGFMTfeYNNERhs,rLJU57DimMryraUobdL3iiAMhMmHHfCmnf,rfHECp4mtFnc6Y3jTsknjJocCisCVjtjf9,rBZYysfou3T4cYDFpqdotHtFG8FDRVAi1B
if not exist deploy\testnet\predecessor.address.txt (echo no deploy\testnet\predecessor.address.txt: run run-mainnet-heir-prepare.cmd first & goto :end)
set /p EVERLINK_PREDECESSOR=<deploy\testnet\predecessor.address.txt
echo heir of %EVERLINK_PREDECESSOR%
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\testnet\run.ps1"
:end
echo.
echo (full log in deploy\testnet\out\run.log)
timeout /t 900
