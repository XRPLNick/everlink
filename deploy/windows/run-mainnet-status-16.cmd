@echo off
cd /d "%~dp0..\.."
set EV_NETWORK=mainnet
rem the sixteenth cluster (7 September, the read link: Bob's side of the cross-cluster proof), set aside under deploy\testnet\clusters while the seventeenth is deployed beside it
node deploy\testnet\status.js deploy\testnet\clusters\cluster16.json > deploy\testnet\out\status-16.log 2>&1
type deploy\testnet\out\status-16.log
echo.
echo (log in deploy\testnet\out\status-16.log)
timeout /t 900
