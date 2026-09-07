@echo off
cd /d "%~dp0..\.."
set EV_NETWORK=mainnet
rem the thirteenth cluster (7 September, the heir of the twelfth, on the peering code), set aside under deploy\testnet\clusters while the fourteenth is deployed beside it
node deploy\testnet\status.js deploy\testnet\clusters\cluster13.json > deploy\testnet\out\status-13.log 2>&1
type deploy\testnet\out\status-13.log
echo.
echo (log in deploy\testnet\out\status-13.log)
timeout /t 900
