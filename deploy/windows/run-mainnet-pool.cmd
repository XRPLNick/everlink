@echo off
cd /d "%~dp0..\.."
set EV_NETWORK=mainnet
set NODE_TLS_REJECT_UNAUTHORIZED=0
rem the pool on the running cluster, with real money: Alice funds a 2 XAH channel, buys in with 1 XAH,
rem sells back, is paid out, closes the channel. Hashes land in deploy\testnet\out\pool.json.
node deploy\testnet\pool.js > deploy\testnet\out\pool.log 2>&1
type deploy\testnet\out\pool.log
echo.
echo (log in deploy\testnet\out\pool.log; hashes in deploy\testnet\out\pool.json)
timeout /t 900
