# Kaki Docker Stack

Docker Compose backing services for Kaki. The default slim stack (`docker/docker-compose.yml`) runs PostgreSQL with `pgvector` and LiveKit only. The fictional Nanyang Kopi company services (Wiki.js, Gitea, Mattermost, Radicale, Mailpit) live in the demo overlay (`docker/docker-compose.demo.yml`) and are only used when you start it explicitly. Every demo credential is a local development dummy.

## Quickstart

From the repository root:

```bash
npm start    # slim stack (Postgres + LiveKit), Kaki server, web app, AI attendees, preflight
```

`npm start` starts the two slim containers through `npm run stack:up`, then the Kaki server and web app. It does **not** seed or index the demo data, and company search falls back to Postgres full-text search until you connect real tools or run the demo stack.

To also bring up the Nanyang Kopi demo services, seed them and index their records:

```bash
npm run demo:start       # KAKI_DEMO_STACK=1 npm start: full stack + seed + index
npm run demo:stop        # stop the full stack run
```

Or step by step:

```bash
npm run demo:stack:up    # docker compose with the base + demo overlay files
npm run seed             # waits for health, then seeds the active SCENARIO
npm run seed:verify      # verifies API access and seeded records
npm run index:knowledge  # embeds and indexes all 5 data sources into pgvector
```

`npm run seed` is idempotent and writes `docker/.env` (gitignored) with generated Gitea and Mattermost tokens.

## Service Ports

| Service | Local URL | Port | Purpose |
| --- | --- | --- | --- |
| **PostgreSQL (`pgvector`)** | `postgres://kaki:kaki_dev_password@127.0.0.1:5433/kaki` | `5433` (bound to `127.0.0.1`) | Structured company tables + `knowledge_chunks` vector store |
| **LiveKit** | `ws://127.0.0.1:7880` | `7880`, `7881` (bound to `127.0.0.1`), `7882/udp` (all interfaces, WebRTC media only) | WebRTC audio room for meetings and `/practice` |

LiveKit's API ports 7880/7881 are only reachable from this machine. Locally the server, the AI runner and the container share the `devkey` / `secret` pair, which is only usable from this machine because the API ports are loopback-bound. To use your own pair, set both `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` in `.env`. A public deployment must set a real pair: `deploy/self-host/docker-compose.override.yml` refuses to start LiveKit without one (see [`../deploy/self-host/README.md`](../deploy/self-host/README.md)).

The demo services (started only with `npm run demo:stack:up` or `npm run demo:start`) all bind to `127.0.0.1`:

| Service | Local URL | Port | Purpose |
| --- | --- | --- | --- |
| **Wiki.js** | `http://127.0.0.1:8081` | `8081` | Team wiki (RAG source + `wiki_page` action + auto meeting minutes) |
| **Gitea** | `http://127.0.0.1:8082` | `8082` (SSH `2222`) | Issue tracker (RAG source + `gitea_issue` action) |
| **Mattermost** | `http://127.0.0.1:8083` | `8083` | Team chat (RAG source + `mattermost_post` action) |
| **Mailpit** | `http://127.0.0.1:8084` | `8084` (SMTP `1025`) | Email server & web inbox (RAG source + `email` action) |
| **Radicale CalDAV** | `http://127.0.0.1:5232` | `5232` | CalDAV calendar server (`calendar_event` action) |

## Dev Logins (Unified `demo` / `demo`)

Demo services only (start them with `npm run demo:start`):

- **Wiki.js (`http://127.0.0.1:8081`):** `demo` / `demo`
- **Gitea (`http://127.0.0.1:8082`):** `demo` / `demo` (or `wei-ling` / `demo`)
- **Mattermost (`http://127.0.0.1:8083`):** `demo` / `demo` (or `weiling` / `demo`)
- **Radicale CalDAV (`http://127.0.0.1:5232`):** `demo` / `demo` (no password required)
- **Mailpit (`http://127.0.0.1:8084`):** Opens directly (no login required)

## Resetting the Stack

```bash
npm run stack:down                                      # stop the slim stack (demo:stack:down for the full one)
docker compose -f docker/docker-compose.yml down -v     # wipes all volumes
npm run demo:stack:up && npm run seed && npm run index:knowledge
```
