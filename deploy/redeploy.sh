#!/bin/bash
# In-place redeploy on the EC2 host (run as root, e.g. from Session Manager):
#   sudo bash /opt/app/deploy/redeploy.sh
# Pulls main, reads the AI key from SSM Parameter Store, rebuilds, restarts api + worker
# (Postgres/Redis data and the JWT secret/admin password are kept), then runs the test suites.
set -euo pipefail
cd /opt/app
git pull --ff-only
KEY=$(aws ssm get-parameter --region ap-south-1 --name /tomato-live/ANTHROPIC_API_KEY --with-decryption --query Parameter.Value --output text 2>/dev/null || true)
[ "$KEY" = "None" ] && KEY=""
grep -v -e '^ANTHROPIC_API_KEY=' -e '^SUPPORT_TIMEOUT_MS=' /opt/tomato.env > /opt/tomato.env.new || true
printf 'ANTHROPIC_API_KEY=%s\nSUPPORT_TIMEOUT_MS=15000\n' "$KEY" >> /opt/tomato.env.new
chmod 600 /opt/tomato.env.new && mv /opt/tomato.env.new /opt/tomato.env
echo "AI key present: $([ -n "$KEY" ] && echo yes || echo no)"
unset KEY
DOCKER_BUILDKIT=0 docker build -q -t tomato-live /opt/app
docker rm -f tl-api tl-worker >/dev/null 2>&1 || true
docker run -d --name tl-api --network tl --restart unless-stopped --env-file /opt/tomato.env -e ROLE=api $( [ -n "$(docker ps -aq -f name=^tl-caddy$)" ] && echo "-p 127.0.0.1:3000:3000" || echo "-p 80:3000") tomato-live >/dev/null
until curl -fsS localhost/ready >/dev/null; do sleep 2; done
docker run -d --name tl-worker --network tl --restart unless-stopped --env-file /opt/tomato.env -e ROLE=worker -e MIGRATE_ON_BOOT=false tomato-live >/dev/null
echo "Deployed $(git rev-parse --short HEAD). Running tests..."
ADMINPW=$(grep '^ADMIN_PASSWORD=' /opt/tomato.env | cut -d= -f2)
docker exec -e BASE_URL=http://localhost:3000 -e ADMIN_PASSWORD="$ADMINPW" tl-api node --import tsx scripts/eval-smoke.ts > /opt/smoke.txt 2>&1 || true
echo "SMOKE: $(tail -1 /opt/smoke.txt)"
docker exec -e BASE_URL=http://localhost:3000 -e ADMIN_PASSWORD="$ADMINPW" tl-api node --import tsx scripts/e2e-full.ts > /opt/e2e.txt 2>&1 || true
grep -E '^\[support\]|^FAIL|passed$' /opt/e2e.txt | sed 's/^/E2E: /'
