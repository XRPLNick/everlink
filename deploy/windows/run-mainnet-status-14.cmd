@echo off
cd /d "%~dp0..\.."
set EV_NETWORK=mainnet
rem the fourteenth cluster (7 September, on the peering code before the first word), set aside under deploy\testnet\clusters; its master key was never retired
node deploy\testnet\status.js deploy\testnet\clusters\cluster14.json > deploy\testnet\out\status-14.log 2>&1
type deploy\testnet\out\status-14.log
echo.
echo (log in deploy\testnet\out\status-14.log)
timeout /t 900
