#!/bin/bash
set -e
export DEBIAN_FRONTEND=noninteractive
sudo apt-get update -qq
sudo apt-get install -y -qq openvpn easy-rsa iptables-persistent
if [ ! -d ~/easy-rsa ]; then
  make-cadir ~/easy-rsa
  cd ~/easy-rsa
  ./easyrsa init-pki
  ./easyrsa --batch build-ca nopass
  ./easyrsa --batch build-server-full server nopass
  ./easyrsa --batch build-client-full client nopass
  ./easyrsa gen-dh
  openvpn --genkey secret ta.key
fi
cd ~/easy-rsa
sudo cp pki/ca.crt pki/issued/server.crt pki/private/server.key pki/dh.pem ta.key /etc/openvpn/server/
sudo tee /etc/openvpn/server/server.conf >/dev/null <<'EOF'
port 1194
proto udp
dev tun
ca ca.crt
cert server.crt
key server.key
dh dh.pem
server 10.9.0.0 255.255.255.0
push "redirect-gateway def1 bypass-dhcp"
push "dhcp-option DNS 1.1.1.1"
keepalive 10 120
tls-auth ta.key 0
cipher AES-256-GCM
auth SHA256
persist-key
persist-tun
status /var/log/openvpn-status.log
verb 3
explicit-exit-notify 1
EOF
echo 1 | sudo tee /proc/sys/net/ipv4/ip_forward >/dev/null
sudo iptables -t nat -C POSTROUTING -s 10.9.0.0/24 -o $(ip route | awk '/default/{print $5; exit}') -j MASQUERADE 2>/dev/null || sudo iptables -t nat -A POSTROUTING -s 10.9.0.0/24 -o $(ip route | awk '/default/{print $5; exit}') -j MASQUERADE
sudo iptables -C FORWARD -s 10.9.0.0/24 -j ACCEPT 2>/dev/null || sudo iptables -A FORWARD -s 10.9.0.0/24 -j ACCEPT
sudo netfilter-persistent save >/dev/null 2>&1 || true
sudo systemctl enable --now openvpn-server@server
IP=$(curl -s ifconfig.me)
cat > ~/jingouai.ovpn <<EOF
client
dev tun
proto udp
remote $IP 1194
resolv-retry infinite
nobind
persist-key
persist-tun
remote-cert-tls server
cipher AES-256-GCM
auth SHA256
key-direction 1
verb 3
<ca>
$(cat pki/ca.crt)
</ca>
<cert>
$(cat pki/issued/client.crt)
</cert>
<key>
$(cat pki/private/client.key)
</key>
<tls-auth>
$(cat ta.key)
</tls-auth>
EOF
echo DONE ~/jingouai.ovpn
sudo systemctl is-active openvpn-server@server
