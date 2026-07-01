#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-/home/ec2-user/jagong-api}"
BRANCH="${DEPLOY_BRANCH:-master}"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"

cd "$APP_DIR"

git fetch origin "$BRANCH"
git checkout "$BRANCH"
git pull --ff-only origin "$BRANCH"

docker compose -f "$COMPOSE_FILE" build api
docker compose -f "$COMPOSE_FILE" run --rm api npx prisma migrate deploy

if [ "${RUN_SEED:-false}" = "true" ]; then
  docker compose -f "$COMPOSE_FILE" run --rm api npm run seed:prod
fi

docker compose -f "$COMPOSE_FILE" up -d --remove-orphans
docker compose -f "$COMPOSE_FILE" ps
