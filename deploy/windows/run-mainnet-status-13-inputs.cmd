@echo off
cd /d "%~dp0..\.."
set EV_NETWORK=mainnet
rem diagnostic: the thirteenth cluster's status with the rounds that collected inputs among the peering events (see deploy\testnet\status.js, EVERLINK_PEER_FILTER)
set EVERLINK_PEER_EVENTS=60
set "EVERLINK_PEER_FILTER=inputs collected: 1|inputs collected: 2|inputs collected: 3|hello|does not verify|domain"
node deploy\testnet\status.js deploy\testnet\clusters\cluster13.json > deploy\testnet\out\status-13.log 2>&1
type deploy\testnet\out\status-13.log
echo.
echo (log in deploy\testnet\out\status-13.log)
timeout /t 600
