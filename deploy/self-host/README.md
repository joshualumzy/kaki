# Self-hosted server configuration

Reference configuration for running Kaki on your own Linux server behind Caddy with automatic HTTPS (for example at `kaki.example.com` from `/opt/kaki`).

| File here | Where it lives on the server | What it does |
| --- | --- | --- |
| `Caddyfile` | `/etc/caddy/Caddyfile` | HTTPS front door for `{$KAKI_DOMAIN}`: `/api`, `/ws` and `/health` go to the Kaki server on port 3001, `/rtc` goes to LiveKit on 7880, and everything else serves the built web app from `web/dist`. Port 8443 proxies Mattermost over HTTPS. |
| `docker-compose.override.yml` | `/opt/kaki/docker/docker-compose.override.yml` | Compose override for a server that also exposes the bundled sample tools: binds public ports (Wiki.js 8081, Gitea 8082, Mailpit 8084, Radicale 5232), sets `KAKI_DOMAIN` (`kaki.example.com` by default) on Gitea and Mattermost, and passes `KAKI_PUBLIC_IP` to LiveKit. Its service definitions live in the demo overlay, so it must always be layered over **both** `docker/docker-compose.yml` and `docker/docker-compose.demo.yml`. |

## Setup summary

1. Clone the repository to `/opt/kaki`, run `npm ci && npm run build`, and configure `/opt/kaki/.env` from `.env.example` (`KAKI_AUTH=1`, `KAKI_PUBLIC_URL=https://kaki.example.com`, `KAKI_TRUST_PROXY=1`, `KAKI_SECRET_KEY`, `KAKI_SERVICE_TOKEN`, `POSTGRES_URL`, Google OAuth credentials, and your LLM and speech keys).
2. Create `/opt/kaki/docker/.env` (from `docker/.env.example`, setting `KAKI_DOMAIN=kaki.example.com`, `KAKI_PUBLIC_IP=<server-ip>` and a real `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` pair, e.g. `openssl rand -hex 32` for the secret). The compose files build LiveKit's `LIVEKIT_KEYS` from that pair and `docker compose up` **refuses to start** when either is missing — a public server must never run on the `devkey` / `secret` fallback that the loopback-bound local stack uses. None of these secret files are tracked in git.
3. Start the stack. The override needs the demo overlay underneath it, so always pass all three files:
   ```bash
   cd /opt/kaki/docker
   docker compose -f docker-compose.yml -f docker-compose.demo.yml -f docker-compose.override.yml up -d
   ```
   Then seed the sample tools once (`npm run seed && npm run index:knowledge` from `/opt/kaki`), as `npm start` seeds only when it manages the stack itself.
4. Copy `Caddyfile` to `/etc/caddy/Caddyfile`, pass `KAKI_DOMAIN=kaki.example.com` (and `KAKI_APP_DIR` if your checkout is not `/opt/kaki`) to the `caddy` systemd unit, and reload Caddy.
5. Install the production systemd units, 30-day journald cap and nightly Postgres backup from [`../systemd/README.md`](../systemd/README.md), [`../journald/`](../journald/) and [`../backup/README.md`](../backup/README.md).

## Slim self-hosting

A server that does not want the sample tools runs only the slim base stack (PostgreSQL + LiveKit) — no demo overlay, no seed:

```bash
cd /opt/kaki
npm run stack:up          # docker compose -f docker/docker-compose.yml up -d
```

LiveKit still binds its API ports to `127.0.0.1` (Caddy proxies `/rtc` to it) and still requires the real `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` pair in `docker/.env`. Workspaces then connect their own real tools from the web UI instead of using the bundled sample services.
