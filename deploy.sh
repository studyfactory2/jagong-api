#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-/home/ec2-user/jagong-api}"
BRANCH="${DEPLOY_BRANCH:-master}"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
API_STOPPED=false
API_REPLACED=false
MIGRATIONS_STARTED=false
MIGRATIONS_COMPLETE=false
PREVIOUS_API_IMAGE_ID=""
PREVIOUS_API_IMAGE_REF=""

require_clean_worktree() {
  local worktree_status

  worktree_status="$(git status --porcelain --untracked-files=normal)"
  if [ -n "$worktree_status" ]; then
    echo "Deployment refused: the server worktree has local changes." >&2
    printf '%s\n' "$worktree_status" >&2
    return 1
  fi
}

require_deterministic_build_inputs() {
  local hidden_index_files
  local ignored_build_files

  hidden_index_files="$(
    git ls-files -v | awk '
      substr($0, 1, 1) == "S" || substr($0, 1, 1) ~ /[a-z]/ { print }
    '
  )"
  if [ -n "$hidden_index_files" ]; then
    echo "Deployment refused: tracked files use assume-unchanged or skip-worktree flags." >&2
    printf '%s\n' "$hidden_index_files" >&2
    return 1
  fi

  ignored_build_files="$(
    git ls-files --others --ignored --exclude-standard -- \
      'package*.json' 'tsconfig*.json' nest-cli.json prisma src
  )"
  if [ -n "$ignored_build_files" ]; then
    echo "Deployment refused: ignored files exist in Docker build inputs." >&2
    printf '%s\n' "$ignored_build_files" >&2
    return 1
  fi
}

require_tracked_root_compose_file() {
  COMPOSE_FILE="${COMPOSE_FILE#./}"

  if [ -z "$COMPOSE_FILE" ] || [[ "$COMPOSE_FILE" == */* ]]; then
    echo "Deployment refused: COMPOSE_FILE must be a file at the repository root." >&2
    return 1
  fi

  if [ ! -f "$COMPOSE_FILE" ] || [ -L "$COMPOSE_FILE" ] || \
    ! git ls-files --error-unmatch -- "$COMPOSE_FILE" >/dev/null 2>&1; then
    echo "Deployment refused: $COMPOSE_FILE must be a tracked regular file." >&2
    return 1
  fi
}

wait_for_api_health() {
  local attempt
  local container_id
  local health_status

  container_id="$(docker compose -f "$COMPOSE_FILE" ps -q api)"
  if [ -z "$container_id" ]; then
    echo "The new API container was not created." >&2
    return 1
  fi

  for ((attempt = 1; attempt <= 30; attempt += 1)); do
    if ! health_status="$(
      docker inspect \
        --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' \
        "$container_id"
    )"; then
      echo "The new API container could not be inspected." >&2
      return 1
    fi

    case "$health_status" in
      healthy)
        echo "The new API container is healthy."
        return 0
        ;;
      unhealthy | exited | dead)
        echo "The new API container entered state: $health_status" >&2
        return 1
        ;;
    esac

    sleep 5
  done

  echo "The new API container did not become healthy within 150 seconds." >&2
  return 1
}

verify_closed_study_ledger() {
  docker compose -f "$COMPOSE_FILE" run --rm --no-deps -T api \
    node prisma/verify-study-ledger-closed.cjs
}

restart_previous_api_on_failure() {
  local exit_code=$?
  trap - EXIT

  if [ "$API_STOPPED" = "true" ]; then
    if [ "$MIGRATIONS_STARTED" = "true" ] && [ "$MIGRATIONS_COMPLETE" != "true" ]; then
      echo "CRITICAL: migration execution did not complete. The API remains stopped to prevent writes against a partially migrated schema." >&2
      echo "Inspect 'npx prisma migrate status' and recover the database before restarting the API." >&2
    elif [ "$API_REPLACED" = "true" ]; then
      echo "Deploy failed after replacing the API; restoring the previous image."
      if [ -z "$PREVIOUS_API_IMAGE_ID" ] || [ -z "$PREVIOUS_API_IMAGE_REF" ]; then
        echo "CRITICAL: no previous API image was captured. Manual recovery is required." >&2
      elif ! docker image tag "$PREVIOUS_API_IMAGE_ID" "$PREVIOUS_API_IMAGE_REF" || \
        ! docker compose -f "$COMPOSE_FILE" up -d --no-deps --force-recreate api; then
        echo "CRITICAL: the previous API image could not be restored. Manual recovery is required." >&2
      else
        echo "The previous API image was restored."
      fi
    else
      echo "Deploy failed while the API was stopped; restarting the previous API container."
      if ! docker compose -f "$COMPOSE_FILE" start api; then
        echo "CRITICAL: the previous API container could not be restarted. Manual recovery is required." >&2
      fi
    fi
  fi

  exit "$exit_code"
}

trap restart_previous_api_on_failure EXIT

cd "$APP_DIR"

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "Deployment refused: $APP_DIR is not a Git worktree." >&2
  exit 1
fi

if ! command -v flock >/dev/null 2>&1; then
  echo "Deployment refused: the flock command is required." >&2
  exit 1
fi

DEPLOY_LOCK_FILE="/tmp/jagong-api-deploy.lock"
exec 9>>"$DEPLOY_LOCK_FILE"
if ! flock -n 9; then
  echo "Deployment refused: another deployment is already running." >&2
  exit 1
fi
printf 'pid=%s started=%s\n' "$$" "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" >&9

require_clean_worktree
require_deterministic_build_inputs
git fetch origin "$BRANCH"
git checkout "$BRANCH"
git pull --ff-only origin "$BRANCH"
require_clean_worktree
require_deterministic_build_inputs
require_tracked_root_compose_file

LOCAL_COMMIT="$(git rev-parse HEAD)"
REMOTE_COMMIT="$(git rev-parse "origin/$BRANCH^{commit}")"
if [ "$LOCAL_COMMIT" != "$REMOTE_COMMIT" ]; then
  echo "Deployment refused: local $BRANCH does not exactly match origin/$BRANCH." >&2
  echo "Local:  $LOCAL_COMMIT" >&2
  echo "Remote: $REMOTE_COMMIT" >&2
  exit 1
fi

echo "Deploying origin/$BRANCH at commit $LOCAL_COMMIT."

previous_api_container_id="$(docker compose -f "$COMPOSE_FILE" ps -q api)"
if [ -n "$previous_api_container_id" ]; then
  PREVIOUS_API_IMAGE_ID="$(docker inspect --format '{{.Image}}' "$previous_api_container_id")"
  PREVIOUS_API_IMAGE_REF="$(docker inspect --format '{{.Config.Image}}' "$previous_api_container_id")"
fi

docker compose -f "$COMPOSE_FILE" build api

echo "Checking that no study ledger rows are open before stopping the API."
verify_closed_study_ledger

echo "Stopping the API for the database migration."
API_STOPPED=true
docker compose -f "$COMPOSE_FILE" stop -t 30 api

echo "Rechecking the study ledger after the API stopped."
verify_closed_study_ledger

MIGRATIONS_STARTED=true
docker compose -f "$COMPOSE_FILE" run --rm api npx prisma migrate deploy
MIGRATIONS_COMPLETE=true

if [ "${RUN_SEED:-false}" = "true" ]; then
  docker compose -f "$COMPOSE_FILE" run --rm api npm run seed:prod
fi

API_REPLACED=true
docker compose -f "$COMPOSE_FILE" up -d --no-deps api
wait_for_api_health

API_STOPPED=false
API_REPLACED=false
trap - EXIT

docker compose -f "$COMPOSE_FILE" up -d --remove-orphans
docker compose -f "$COMPOSE_FILE" ps
