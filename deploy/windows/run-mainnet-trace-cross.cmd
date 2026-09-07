@echo off
cd /d "%~dp0..\.."
set EV_NETWORK=mainnet
set EVERLINK_STAGE=trace
rem Alice at this cluster pays Bob at another (docs/peering.md): the other cluster's cluster.json
rem (its nodes' domains and user ports) is deploy\testnet\other.cluster.json unless EVERLINK_BOB_CLUSTER says otherwise.
if "%EVERLINK_BOB_CLUSTER%"=="" set EVERLINK_BOB_CLUSTER=deploy\testnet\other.cluster.json
if not exist "%EVERLINK_BOB_CLUSTER%" (echo no %EVERLINK_BOB_CLUSTER%: copy the other cluster's contract\dist\cluster.json there first & goto :end)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\testnet\run.ps1"
:end
echo.
echo (full log in deploy\testnet\out\run.log)
timeout /t 900
