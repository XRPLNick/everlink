@echo off
cd /d "%~dp0..\.."
set EV_NETWORK=mainnet
rem Names the running heir (contract\dist\cluster.json, the tenant of tenant.mainnet.json) as the heir of the
rem cluster in deploy\testnet\predecessor.cluster.json. Set EVERLINK_NOTICE_SEC to ask for a longer notice than
rem the predecessor's minimum; set EVERLINK_CANCEL=1 to take the name back while the notice still runs.
if "%EVERLINK_CANCEL%"=="1" (node deploy\testnet\succeed.js --cancel) else (node deploy\testnet\succeed.js)
echo.
echo (result in deploy\testnet\out\succeed.json)
timeout /t 900
