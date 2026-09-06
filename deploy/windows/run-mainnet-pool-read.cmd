@echo off
cd /d "%~dp0..\.."
set EV_NETWORK=mainnet
set NODE_TLS_REJECT_UNAUTHORIZED=0
rem read-only: the pool's value, shares and liquidity, and Alice's holding
node deploy\testnet\pool.js --read > deploy\testnet\out\pool-read.log 2>&1
type deploy\testnet\out\pool-read.log
echo.
echo (log in deploy\testnet\out\pool-read.log)
timeout /t 900
