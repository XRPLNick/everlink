@echo off
cd /d "%~dp0..\.."
set EV_NETWORK=mainnet
rem the eleventh cluster (4 September), archived when the twelfth was deployed; still alive and still checked
node deploy\testnet\status.js deploy\testnet\clusters\cluster11.json > deploy\testnet\out\status-11.log 2>&1
type deploy\testnet\out\status-11.log
echo.
echo (log in deploy\testnet\out\status-11.log)
timeout /t 900
