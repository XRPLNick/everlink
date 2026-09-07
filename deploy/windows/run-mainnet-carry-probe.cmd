@echo off
cd /d "%~dp0..\.."
set EV_NETWORK=mainnet
rem diagnostic: how the other cluster's node (deploy\testnet\other.cluster.json) takes an input from a user who does not stay - see deploy\testnet\carry-probe.js
node deploy\testnet\carry-probe.js deploy\testnet\other.cluster.json > deploy\testnet\out\carry-probe.log 2>&1
type deploy\testnet\out\carry-probe.log
echo.
echo (log in deploy\testnet\out\carry-probe.log)
timeout /t 600
