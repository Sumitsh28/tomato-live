#!/usr/bin/env bash
# Puts Caddy (automatic Let's Encrypt HTTPS) in front of the API.
# Hostname: <public-ip-with-dashes>.sslip.io, a free wildcard DNS name that resolves to the IP.
# Plain http://<ip> keeps working too. Run as root on the EC2 host. Idempotent.
set -euo pipefail
TOKEN=$(curl -s -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60')
IP=$(curl -s -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/public-ipv4)
HOST="${IP//./-}.sslip.io"
cat > /opt/Caddyfile <<CADDY
$HOST {
	reverse_proxy tl-api:3000 {
		flush_interval -1
	}
}
:80 {
	reverse_proxy tl-api:3000 {
		flush_interval -1
	}
}
CADDY
# API no longer owns port 80; Caddy does. Keep a loopback port for local checks.
if docker port tl-api 2>/dev/null | grep -q '0.0.0.0:80'; then
  docker rm -f tl-api >/dev/null
  docker run -d --name tl-api --network tl --restart unless-stopped --env-file /opt/tomato.env -e ROLE=api -p 127.0.0.1:3000:3000 tomato-live >/dev/null
fi
docker rm -f tl-caddy >/dev/null 2>&1 || true
docker run -d --name tl-caddy --network tl --restart unless-stopped -p 80:80 -p 443:443 \
  -v /opt/Caddyfile:/etc/caddy/Caddyfile:ro -v tl-caddy-data:/data -v tl-caddy-config:/config caddy:2 >/dev/null
echo "HTTPS: https://$HOST"
