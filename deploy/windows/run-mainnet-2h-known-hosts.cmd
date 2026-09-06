@echo off
cd /d "%~dp0..\.."
set EV_NETWORK=mainnet
set EVERLINK_MOMENTS=2
set EVERLINK_STAGE=deploy
rem hosts known to form a mesh, in order of preference; a host without a free slot is skipped and the
rem ranked list follows. 6 September: the three of the eleventh cluster (kimchigraphics, zeb, arnie13),
rem plus a second host of arnie's for when arnie13 is full, as it was that evening.
set EVERLINK_PREFER_HOSTS=rfW86DFVRKUCc53pKdWTyGFMTfeYNNERhs,rLJU57DimMryraUobdL3iiAMhMmHHfCmnf,rfHECp4mtFnc6Y3jTsknjJocCisCVjtjf9,rBZYysfou3T4cYDFpqdotHtFG8FDRVAi1B
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\testnet\run.ps1"
echo.
echo (full log in deploy\testnet\out\run.log)
timeout /t 900
