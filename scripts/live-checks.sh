#!/usr/bin/env bash
# Prerequisite checks for scripts/live-up.sh. Sourced, not run: the tests call these with temporary files.
# Nothing here prints a value from an env file; it only tells whether a key is set.

# Print the key names .env.example marks as required, one per line, from its "# required:" line.
required_keys() { # example-file
  [ -f "$1" ] || return 1
  awk '
    /^#[[:space:]]*required:/ {
      sub(/^#[[:space:]]*required:[[:space:]]*/, "")
      n = split($0, names, /[[:space:]]+/)
      for (i = 1; i <= n; i++) if (names[i] != "") print names[i]
    }
  ' "$1"
}

# Print each "# required-any:" group from .env.example, one space-separated group per line.
required_any_groups() { # example-file
  [ -f "$1" ] || return 1
  awk '
    /^#[[:space:]]*required-any:/ {
      sub(/^#[[:space:]]*required-any:[[:space:]]*/, "")
      n = split($0, names, /[[:space:]]+/)
      out = ""
      for (i = 1; i <= n; i++) {
        if (names[i] != "") out = (out == "" ? names[i] : out " " names[i])
      }
      if (out != "") print out
    }
  ' "$1"
}

# Print the value of KEY in an env file, without the surrounding quotes, or nothing when it is not set.
env_value() { # env-file key
  local file="$1" key="$2" line value
  [ -f "$file" ] || return 1
  line=$(grep -E "^[[:space:]]*${key}[[:space:]]*=" "$file" 2>/dev/null | tail -n 1)
  [ -n "$line" ] || return 1
  value=${line#*=}
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  case "$value" in
    \"*\") value=${value#\"}; value=${value%\"} ;;
    \'*\') value=${value#\'}; value=${value%\'} ;;
  esac
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  printf '%s' "$value"
}

# Print each required key (or required-any group joined with "|") that is missing or empty.
# A key already set in the shell counts as set.
missing_required_keys() { # env-file example-file
  local env_file="$1" example="$2" key group satisfied candidate
  while IFS= read -r key; do
    [ -n "$key" ] || continue
    [ -n "${!key:-}" ] && continue
    [ -z "$(env_value "$env_file" "$key")" ] && echo "$key"
  done < <(required_keys "$example")

  while IFS= read -r group; do
    [ -n "$group" ] || continue
    satisfied=0
    for candidate in $group; do
      if [ -n "${!candidate:-}" ] || [ -n "$(env_value "$env_file" "$candidate")" ]; then
        satisfied=1
        break
      fi
    done
    [ "$satisfied" = 1 ] || echo "${group// /|}"
  done < <(required_any_groups "$example")
  return 0
}

# Whether a key is set in the environment, in .env, or (for the seed-generated tokens) in docker/.env.
key_is_set() { # key file...
  local key="$1" file
  shift
  [ -n "${!key:-}" ] && return 0
  for file in "$@"; do
    [ -n "$(env_value "$file" "$key")" ] && return 0
  done
  return 1
}

# Whether a /health body reports the dev-only scripted speech as on.
# Returns 0 when it is on, 1 when it is off, and 2 when the body does not say (so a check fails loudly).
health_reports_fake_speech() { # health-json
  local body
  body=$(printf '%s' "$1" | tr -d '[:space:]')
  case "$body" in
    *'"fakeSpeech":true'*) return 0 ;;
    *'"fakeSpeech":false'*) return 1 ;;
    *)
      echo "FAIL  /health did not report fakeSpeech; cannot check this deployment." >&2
      return 2
      ;;
  esac
}

# The port the Kaki API listens on: PORT from the shell, else the root .env, else the server default.
kaki_api_port() { # env-file
  local port="${PORT:-}"
  [ -n "$port" ] || port="$(env_value "$1" PORT)"
  [ -n "$port" ] || port=3001
  printf '%s' "$port"
}

# Whether this run includes the optional Nanyang Kopi demo tools. Only KAKI_DEMO_STACK=1 turns them on.
demo_stack_enabled() {
  [ "${KAKI_DEMO_STACK:-0}" = 1 ]
}

# The npm script that starts the Docker stack for this run: slim by default, full demo when enabled.
stack_up_script() {
  if demo_stack_enabled; then printf 'demo:stack:up'; else printf 'stack:up'; fi
}

# The npm script that stops the Docker stack for this run: slim by default, full demo when enabled.
stack_down_script() {
  if demo_stack_enabled; then printf 'demo:stack:down'; else printf 'stack:down'; fi
}

# Export the integration settings the seed generates in docker/.env, unless the shell or the user's
# .env already set them (their values win). The names it exported are appended to WIRED_KEYS.
WIRED_KEYS=()
wire_generated_env() { # preferred-env generated-env
  local preferred="$1" generated="$2" key value
  for key in POSTGRES_URL \
             GITEA_URL GITEA_TOKEN GITEA_ORG GITEA_REPO \
             MATTERMOST_URL MATTERMOST_TOKEN MATTERMOST_TEAM MATTERMOST_CHANNEL \
             MAILPIT_URL MAILPIT_SMTP_HOST MAILPIT_SMTP_PORT EMAIL_FROM \
             WIKI_URL WIKI_ADMIN_EMAIL WIKI_ADMIN_PASSWORD CALDAV_URL; do
    [ -n "${!key:-}" ] && continue
    [ -n "$(env_value "$preferred" "$key")" ] && continue
    value=$(env_value "$generated" "$key")
    [ -n "$value" ] || continue
    export "$key=$value"
    WIRED_KEYS+=("$key")
  done
  return 0
}
