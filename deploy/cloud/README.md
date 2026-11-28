# Cloud server configuration

Copies of the files the Azure VM (`kaki.southeastasia.cloudapp.azure.com`) runs with, taken from the live server on 2026-11-28 so the deployment can be rebuilt from the repository.

| File here | Where it lives on the VM | What it does |
| --- | --- | --- |
| `Caddyfile` | `/etc/caddy/Caddyfile` | HTTPS front door: `/api`, `/ws` and `/health` go to the Kaki server on port 3001, `/rtc` to LiveKit on 7880, everything else is the built web app in `web/dist`; port 8443 serves Mattermost over HTTPS. |
| `docker-compose.override.yml` | `~/app/docker/docker-compose.override.yml` | Opens the demo tools on the VM's public ports (wiki 8081, Gitea 8082, Mailpit 8084, calendar 5232), points Gitea and Mattermost at the public host name, and runs LiveKit on the VM's public IP. |

Not copied, because they hold secrets: `~/app/.env`, `~/app/docker/.env` and `~/app/docker/livekit.env` (`LIVEKIT_KEYS`). Their values are kept in the team's secret store, not in git. The systemd units the VM runs are in `deploy/systemd/`, `deploy/idle/` and `deploy/backup/`.
