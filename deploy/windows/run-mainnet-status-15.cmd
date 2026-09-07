@echo off
cd /d "%~dp0..\.."
set EV_NETWORK=mainnet
rem the fifteenth cluster (7 September, the peering code with the first word but with the carry that never was), set aside under deploy\testnet\clusters; its master key was never retired
node deploy\testnet\status.js deploy\testnet\clusters\cluster15.json > deploy\testnet\out\status-15.log 2>&1
type deploy\testnet\out\status-15.log
echo.
echo (log in deploy\testnet\out\status-15.log)
timeout /t 900
