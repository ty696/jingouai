@echo off
start "jingouai-vpn" /min ssh -i %USERPROFILE%\.ssh\oracle.key -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes -D 1080 -N ubuntu@129.203.184.218
timeout /t 3 /nobreak >nul
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings" /v ProxyEnable /t REG_DWORD /d 1 /f >nul
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings" /v ProxyServer /t REG_SZ /d "socks=127.0.0.1:1080" /f >nul
start chrome https://muse.ai https://x.com
echo VPN ON
pause
