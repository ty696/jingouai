sudo bash <<'EOS'
set -e
umask 077
if grep -q '10.8.0.3' /etc/wireguard/wg0.conf; then
  echo "电脑配置已存在，直接下载 ~/jingouai-pc.conf"
  exit 0
fi
CKEY=$(wg genkey); CPUB=$(echo "$CKEY" | wg pubkey)
PSK=$(wg genpsk)
SPUB=$(wg show wg0 public-key)
PUBIP=$(curl -s --max-time 10 https://api.ipify.org)
cat >> /etc/wireguard/wg0.conf <<EOF

[Peer]
PublicKey = $CPUB
PresharedKey = $PSK
AllowedIPs = 10.8.0.3/32
EOF
wg set wg0 peer "$CPUB" preshared-key <(echo "$PSK") allowed-ips 10.8.0.3/32
cat > /home/ubuntu/jingouai-pc.conf <<EOF
[Interface]
PrivateKey = $CKEY
Address = 10.8.0.3/32
DNS = 1.1.1.1
MTU = 1420

[Peer]
PublicKey = $SPUB
PresharedKey = $PSK
Endpoint = $PUBIP:51820
AllowedIPs = 0.0.0.0/0
PersistentKeepalive = 25
EOF
chown ubuntu:ubuntu /home/ubuntu/jingouai-pc.conf
chmod 600 /home/ubuntu/jingouai-pc.conf
echo "电脑配置已生成：~/jingouai-pc.conf"
EOS
