@echo off
taskkill /FI "WINDOWTITLE eq jingouai-vpn*" /T /F >nul 2>&1
start "jingouai-vpn" /min cmd /c "for /L %%i in (1,1,999) do ssh -i %USERPROFILE%\.ssh\oracle.key -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes -D 1080 -N ubuntu@129.203.184.218"
timeout /t 4 /nobreak >nul
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings" /v ProxyEnable /t REG_DWORD /d 1 /f >nul
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings" /v ProxyServer /t REG_SZ /d "socks=127.0.0.1:1080" /f >nul
start chrome --user-data-dir="%USERPROFILE%\jingouai-chrome" --proxy-server=socks5://127.0.0.1:1080 https://muse.ai https://x.com
echo VPN ON - keep this window open
pause
