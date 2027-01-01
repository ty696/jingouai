@echo off
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings" /v ProxyEnable /t REG_DWORD /d 0 /f >nul
taskkill /FI "WINDOWTITLE eq jingouai-vpn*" /T /F >nul 2>&1
echo VPN OFF
pause
