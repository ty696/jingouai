sudo bash <<'EOS'
set -e
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq wireguard qrencode iptables-persistent curl >/dev/null

# 开启转发
echo 'net.ipv4.ip_forward=1' > /etc/sysctl.d/99-wireguard.conf
sysctl -q -p /etc/sysctl.d/99-wireguard.conf

IFACE=$(ip route show default | awk '{print $5; exit}')
PUBIP=$(curl -s --max-time 10 https://api.ipify.org || curl -s --max-time 10 https://ifconfig.me)
[ -n "$PUBIP" ] || { echo "拿不到公网IP，先检查网络"; exit 1; }

umask 077
mkdir -p /etc/wireguard
if [ -f /etc/wireguard/wg0.conf ]; then
  cp /etc/wireguard/wg0.conf "/etc/wireguard/wg0.conf.bak.$(date +%s)"
  echo "旧配置已备份"
fi
SKEY=$(wg genkey); SPUB=$(echo "$SKEY" | wg pubkey)
CKEY=$(wg genkey); CPUB=$(echo "$CKEY" | wg pubkey)
PSK=$(wg genpsk)

cat > /etc/wireguard/wg0.conf <<EOF
[Interface]
Address = 10.8.0.1/24
ListenPort = 51820
MTU = 1420
PrivateKey = $SKEY
PostUp = iptables -I INPUT 1 -p udp --dport 51820 -j ACCEPT; iptables -I FORWARD 1 -i wg0 -j ACCEPT; iptables -I FORWARD 1 -o wg0 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT; iptables -t nat -A POSTROUTING -s 10.8.0.0/24 -o $IFACE -j MASQUERADE
PostDown = iptables -D INPUT -p udp --dport 51820 -j ACCEPT; iptables -D FORWARD -i wg0 -j ACCEPT; iptables -D FORWARD -o wg0 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT; iptables -t nat -D POSTROUTING -s 10.8.0.0/24 -o $IFACE -j MASQUERADE

[Peer]
PublicKey = $CPUB
PresharedKey = $PSK
AllowedIPs = 10.8.0.2/32
EOF

cat > /etc/wireguard/client.conf <<EOF
[Interface]
PrivateKey = $CKEY
Address = 10.8.0.2/32
DNS = 1.1.1.1
MTU = 1420

[Peer]
PublicKey = $SPUB
PresharedKey = $PSK
Endpoint = $PUBIP:51820
AllowedIPs = 0.0.0.0/0
PersistentKeepalive = 25
EOF
chmod 600 /etc/wireguard/wg0.conf /etc/wireguard/client.conf

systemctl enable wg-quick@wg0 >/dev/null 2>&1 || true
systemctl restart wg-quick@wg0
sleep 1
echo "===== 服务状态 ====="
wg show wg0 || true
echo ""
echo "===== 手机扫这个码（WireGuard App 里扫码导入）====="
qrencode -t ansiutf8 < /etc/wireguard/client.conf
echo ""
echo "电脑用：把 /etc/wireguard/client.conf 内容存成 .conf 导入 WireGuard 客户端"
echo "注意：client.conf 含私钥，别发给任何人、别截图外传"
EOS
