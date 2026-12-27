#!/bin/bash
# EC2 user data (Amazon Linux 2023). Installs Docker, pulls the repo, runs
# postgres + redis + api + worker, then runs the smoke test and the hostile
# load simulator against itself and prints the results to the system log
# (EC2 console: Actions > Monitor and troubleshoot > Get system log).
exec > >(tee -a /var/log/tomato-setup.log | logger -t tomato -s 2>/dev/console) 2>&1
set -x
dnf install -y docker git openssl
systemctl enable --now docker
until git clone --depth 1 https://github.com/Sumitsh28/tomato-live.git /opt/app; do sleep 20; done
ADMINPW=$(openssl rand -hex 12)
cat > /opt/tomato.env <<ENV
NODE_ENV=production
PORT=3000
JWT_SECRET=$(openssl rand -hex 32)
ADMIN_EMAIL=admin@tomato.local
ADMIN_PASSWORD=$ADMINPW
WEBHOOK_SECRET=whsec_aiopen_r2_test
ENABLE_EVAL_HOOKS=true
RATE_LIMIT_PROFILE=eval
TRUST_PROXY_HOPS=0
LOG_LEVEL=warn
DATABASE_URL=postgres://tomato:tomato@tl-postgres:5432/tomato
REDIS_URL=redis://tl-redis:6379
ENV
chmod 600 /opt/tomato.env
docker network create tl || true
docker run -d --name tl-postgres --network tl --restart unless-stopped -e POSTGRES_USER=tomato -e POSTGRES_PASSWORD=tomato -e POSTGRES_DB=tomato -v pgdata:/var/lib/postgresql/data postgres:16-alpine -c max_connections=300
docker run -d --name tl-redis --network tl --restart unless-stopped -v redisdata:/data redis:7-alpine redis-server --appendonly yes --maxmemory-policy noeviction
DOCKER_BUILDKIT=0 docker build -t tomato-live /opt/app
until docker exec tl-postgres pg_isready -U tomato; do sleep 2; done
docker run -d --name tl-api --network tl --restart unless-stopped --env-file /opt/tomato.env -e ROLE=api -p 80:3000 tomato-live
until curl -fsS localhost/ready; do sleep 3; done
docker run -d --name tl-worker --network tl --restart unless-stopped --env-file /opt/tomato.env -e ROLE=worker -e MIGRATE_ON_BOOT=false tomato-live
set +x
IMDS=$(curl -s -X PUT http://169.254.169.254/latest/api/token -H "X-aws-ec2-metadata-token-ttl-seconds: 300")
echo "TOMATO_DEPLOYED url=http://$(curl -s -H "X-aws-ec2-metadata-token: $IMDS" http://169.254.169.254/latest/meta-data/public-hostname)"
echo "TOMATO_ADMIN_PASSWORD=$ADMINPW"
docker exec -e BASE_URL=http://localhost:3000 -e ADMIN_PASSWORD=$ADMINPW tl-api node --import tsx scripts/eval-smoke.ts > /opt/smoke.txt 2>&1
sed 's/^/TOMATO_SMOKE /' /opt/smoke.txt | tail -40
docker exec -e BASE_URL=http://localhost:3000 -e ADMIN_PASSWORD=$ADMINPW tl-api node --import tsx scripts/simulator.ts --riders 100 --orders 300 --duration 120 --hostile --speed 60 --timeout 720 > /opt/sim.txt 2>&1
sed -n '/RESULT/,$p' /opt/sim.txt | sed 's/^/TOMATO_SIM /'
echo "TOMATO_SETUP_DONE"
