#!/usr/bin/env bash
# Runs a command with Kaki's keys loaded, so `npm start` works with or without a root .env.
#   1. A root .env wins when it exists (cp .env.example .env, then fill the required keys).
#   2. Otherwise the keys come from Infisical, when the CLI is installed and logged in.
#   3. Otherwise it stops with the exact fix.
# Inside `infisical run` the marker KAKI_SECRETS_LOADED=1 stops child npm scripts nesting it again.
cd "$(dirname "$0")/.." || exit 1

# Infisical projects and the environment both are read from.
SHARED_KEYS_PROJECT_ID=4bacf0cc-b676-4800-9d72-69562a6cb3e9 # project "shared-keys" (SOCLAAS_LLM_API_KEY)
KAKI_PROJECT_ID=96787326-2961-4fad-8e5e-fc3041ec8dc4        # project "kaki" (DeepSeek, Azure Speech, Google, KAKI_SECRET_KEY)
INFISICAL_ENV=dev

if [ "$#" -eq 0 ]; then
  echo "FAIL  with-secrets.sh needs a command to run." >&2
  exit 1
fi

if [ "${KAKI_SECRETS_LOADED:-}" = 1 ] || [ -f .env ]; then
  exec "$@"
fi

if command -v infisical >/dev/null 2>&1; then
  export KAKI_SECRETS_LOADED=1
  infisical run --projectId "$SHARED_KEYS_PROJECT_ID" --env "$INFISICAL_ENV" -- \
    infisical run --projectId "$KAKI_PROJECT_ID" --env "$INFISICAL_ENV" -- "$@"
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "FAIL  Infisical, or the command it ran, exited with status $status." >&2
    echo "      If Infisical is not logged in, run:  infisical login --domain https://app.infisical.com" >&2
  fi
  exit "$status"
fi

echo "FAIL  Kaki's keys are not set up: there is no root .env and the Infisical CLI is not installed." >&2
echo "      Either create one:  cp .env.example .env  then fill the required keys," >&2
echo "      or install and log in to the Infisical CLI, then run  npm start  again." >&2
exit 1
