# Self-hosted server configuration

Reference configuration for running Kaki on your own Linux server behind Caddy with automatic HTTPS (for example at `kaki.example.com` from `/opt/kaki`).

| File here | Where it lives on the server | What it does |
| --- | --- | --- |
| `Caddyfile` | `/etc/caddy/Caddyfile` | HTTPS front door for `{$KAKI_DOMAIN}`: `/api`, `/ws` and `/health` go to the Kaki server on port 3001, `/rtc` goes to LiveKit on 7880, and everything else serves the built web app from `web/dist`. Port 8443 proxies Mattermost over HTTPS. |
| `docker-compose.override.yml` | `/opt/kaki/docker/docker-compose.override.yml` | Optional compose override when exposing the bundled sample tools on a server: binds public ports (Wiki.js 8081, Gitea 8082, Mailpit 8084, Radicale 5232), sets `KAKI_DOMAIN` (`kaki.example.com` by default) on Gitea and Mattermost, and passes `KAKI_PUBLIC_IP` to LiveKit. |

## Setup summary

1. Clone the repository to `/opt/kaki`, run `npm ci && npm run build`, and configure `/opt/kaki/.env` from `.env.example` (`KAKI_AUTH=1`, `KAKI_PUBLIC_URL=https://kaki.example.com`, `KAKI_TRUST_PROXY=1`, `KAKI_SECRET_KEY`, `KAKI_SERVICE_TOKEN`, `POSTGRES_URL`, Google OAuth credentials, and your LLM and speech keys).
2. Create `/opt/kaki/docker/.env` (from `docker/.env.example`, setting `KAKI_DOMAIN=kaki.example.com` and `KAKI_PUBLIC_IP=<server-ip>`) and `/opt/kaki/docker/livekit.env` (`LIVEKIT_KEYS=<key>: <secret>`), then start the Docker stack. None of these secret files are tracked in git.
3. Copy `Caddyfile` to `/etc/caddy/Caddyfile`, pass `KAKI_DOMAIN=kaki.example.com` (and `KAKI_APP_DIR` if your checkout is not `/opt/kaki`) to the `caddy` systemd unit, and reload Caddy.
4. Install the production systemd units, 30-day journald cap and nightly Postgres backup from [`../systemd/README.md`](../systemd/README.md), [`../journald/`](../journald/) and [`../backup/README.md`](../backup/README.md).
