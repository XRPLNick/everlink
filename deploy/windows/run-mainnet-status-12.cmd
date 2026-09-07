@echo off
cd /d "%~dp0..\.."
set EV_NETWORK=mainnet
rem the twelfth cluster (6 September), set aside as the predecessor when the thirteenth was prepared; still alive and still checked
node deploy\testnet\status.js deploy\testnet\predecessor.cluster.json > deploy\testnet\out\status-12.log 2>&1
type deploy\testnet\out\status-12.log
echo.
echo (log in deploy\testnet\out\status-12.log)
timeout /t 900
