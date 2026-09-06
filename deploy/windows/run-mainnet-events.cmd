@echo off
cd /d "%~dp0..\.."
set EV_NETWORK=mainnet
rem read-only: the nodes' own diagnostic events, filtered (default: every submission and its result);
rem set EVERLINK_FILTER=word^|word and EVERLINK_COUNT=n first for something else
node deploy\testnet\events.js > deploy\testnet\out\events.log 2>&1
type deploy\testnet\out\events.log
echo.
echo (log in deploy\testnet\out\events.log)
timeout /t 900
