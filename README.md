# Kaki

Open-source meeting assistant that gives every seat a private wingman.

[Demo video](#demo-video) · [Highlights](#highlights) · [Screenshots](#screenshots) · [Architecture](#architecture) · [Setup automation](#setup-automation) · [Self-hosting](#self-hosting) · [Testing and evaluation](#testing-and-evaluation) · [Credits](#credits) · [Poster](docs/poster/kaki-a1-poster.pdf)

![Kaki meeting room](docs/images/meeting-room.png)
*A team meeting in progress: the owner and a guest, with Kaki's agenda, live transcript and a follow-up card in the side panel.*

Kaki (Singlish for "buddy" or "one of us") helps a small team run a meeting and finish the work it creates. Each person holds their own seat with a private wingman, while a neutral host keeps the clock and the notes. Follow-ups become to-do cards that a person can hand to Kaki to draft, and the minutes and to-dos stay in the workspace after the meeting ends. A simulated demo meeting at `/practice`, where AI colleagues from Nanyang Kopi fill the other seats, lets anyone try Kaki locally or on a self-hosted server with no sign-in.

## Demo video

https://github.com/user-attachments/assets/6a727e9f-396f-4da2-aadc-c5a6068e127c

*A small team's Monday meeting, before and after Kaki: the wingman privately hands Raj the answer, catches Aisha up, and turns the meeting's follow-ups into approved messages, an issue, a calendar event and wiki minutes. The film is made in code; its project is in [`trailer/`](trailer/README.md). Voices by ElevenLabs and Azure Speech.*

## Highlights

- Sign in with Google to get a personal workspace; Nanyang Kopi, a built-in read-only sample workspace for a fictional cafe chain with its tools pre-connected, lets anyone explore Kaki before connecting their own tools.
- A workspace connects Mattermost, Gitea, Wiki.js, email and a CalDAV calendar, stores their logins encrypted with AES-256-GCM, and tests each connection with one button.
- A meeting can start immediately or be scheduled, with an agenda typed by hand, drafted by Tell Kaki or imported from the calendar.
- Guests join by link or six-character meeting code (or QR code) under their own name, with no account required.
- One server runs multiple meetings at once, each with its own notes, transcript, tasks and per-seat WebSocket audience.
- Every person's wingman answers "what did I miss?" and role-aware questions from the live meeting first and workspace records second, citing sources and dates. Guests receive answers from the meeting only.
- In a team meeting, the owner sees who has not spoken yet, quiet attendees get a private catch-up, and the next item's owner gets a heads-up at the pace configured in setup.
- Follow-up cards draft Gitea issues, Mattermost posts, emails, wiki pages or calendar events, and check each draft against its source line. Nothing is written until the assigned person approves it.
- Any room can go off the record at any time; words spoken off the record are excluded from transcription, analysis and storage.
- After the meeting, the workspace keeps the minutes and to-dos with Copy, Download and completion checkboxes.
- Meetings are speech-driven, the layout adapts to phone screens, and any signed-in user can delete their account and all associated data (`/privacy` explains what Kaki stores).

## Screenshots

<table>
  <tr>
    <td align="center"><img src="docs/images/landing.png" alt="Kaki landing page" width="420"><br><sub>Choose a team meeting or the simulated practice demo.</sub></td>
    <td align="center"><img src="docs/images/phone-join.png" alt="Kaki join screen on a phone" width="260"><br><sub>The join screen on a phone.</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="docs/images/phone-room.png" alt="Kaki meeting room on a phone" width="260"><br><sub>The same meeting on a guest's phone.</sub></td>
    <td align="center"><img src="docs/images/minutes.png" alt="Kaki meeting minutes in the workspace" width="420"><br><sub>The minutes and to-dos stay in the workspace after the meeting.</sub></td>
  </tr>
</table>

## Contents

1. [Why Kaki](#why-kaki)
2. [Architecture](#architecture)
3. [How a meeting works](#how-a-meeting-works)
4. [Sign-in, security and privacy](#sign-in-security-and-privacy)
5. [Setup automation](#setup-automation)
6. [Self-hosting](#self-hosting)
7. [Integrations](#integrations)
8. [Testing and evaluation](#testing-and-evaluation)
9. [Repository structure](#repository-structure)
10. [Open source and licensing](#open-source-and-licensing)
11. [Credits](#credits)

## Why Kaki

Running a meeting means presenting, watching the clock, keeping the agenda moving and recording who agreed to do what. When the person who knows an answer stays quiet, an open question can stall the room or get lost after the call.

Most meeting tools treat a call as a single recording and produce one shared recap at the end. The harder problems happen while the call is live: keeping overlapping speakers separate, knowing when to stay quiet, delivering the right context to one seat without interrupting everyone else, and writing follow-ups into external tools only after a human checks them.

Kaki splits that work across three server-side agents: a shared host for the room, a private wingman per seat, and an action runner gated on human approval.

## Architecture

<img src="docs/images/diagrams/architecture.svg" alt="Kaki architecture: browsers, web app, Kaki server with its three agents, data stores, company tools, LiveKit and the NPC runner" width="100%">

*Browsers talk only to the Kaki server and to LiveKit; every model, speech and company-tool call happens on the server.*

The browser holds no API keys. It connects to LiveKit (the real-time WebRTC audio server) using a short-lived room token issued by the Kaki server. Every LLM call, Azure Speech call and external tool write runs in the Kaki server or the room runner.

One server process hosts multiple concurrent meetings. The meeting registry loads each meeting on demand, isolates its notes, transcript, tasks and WebSocket audience, and caps open rooms via `KAKI_MAX_OPEN_MEETINGS` (default 10). Meeting state persists to PostgreSQL so a server restart restores in-progress rooms. Workspace knowledge chunks live in the same database with `pgvector` for hybrid semantic and full-text search.

| Component | Responsibility | Code |
| --- | --- | --- |
| Kaki Host | Runs the agenda clock, maintains the structured meeting record, extracts open questions and follow-ups, dispatches cards to seats and triggers closing minutes. | `server/src/host/` |
| Kaki Wingman | Private per-seat assistant. Answers questions from the live meeting first and workspace records second, flags direct questions aimed at that seat, and surfaces relevant or conflicting records. Guests get meeting-only answers. | `server/src/wingman/` |
| Kaki Action | Drafts Gitea issues, Mattermost posts, emails, Wiki.js pages or CalDAV events when a person claims a task or clicks Do it for me, verifies grounding against the transcript, and executes only after human approval. | `server/src/action/` |
| Room & NPC runner | Joins every LiveKit room as a listener for server-side speech-to-text (STT). In `/practice`, one Director also plays the AI colleagues with multi-voice text-to-speech (TTS) and stops immediately when interrupted. | `server/src/npc/` |

### The path of one follow-up

When someone says "I'll email the supplier", the notetaker turns the spoken commitment into a suggested follow-up linked to that transcript line, the meeting owner dispatches it to that person's seat, and the email is sent only after the assignee reviews and approves the draft. In the local Docker stack the mail server is Mailpit; each workspace configures its own SMTP server when connecting email.

<img src="docs/images/diagrams/follow-up-path.svg" alt="The path of one follow-up, from a spoken line to an email in Mailpit" width="100%">

*From a spoken line to an email in the team's mail server, with a person approving every external write.*

| Step | Code |
| --- | --- |
| Notetaker proposes the follow-up and keeps the source line | `server/src/host/notetakerTasks.ts` |
| Owner dispatches it to a seat | `server/src/host/autoDispatch.ts` |
| Card is published to that seat only | `server/src/meeting/tasks.ts`, `web/src/meeting/room/ActiveRoleCards.tsx` |
| Draft is checked against its source and run | `server/src/action/runner.ts`, `server/src/action/draftGrounding.ts` |
| Email reaches the workspace SMTP server (Mailpit locally) | `server/src/action/email.ts` |

## How a meeting works

### Web routes

The front end is a single React 19, React Router 7 and Vite application styled with shared CSS tokens (`web/src/ui/`). On desktop the video stage sits beside the private dock; on phones the stage stacks above the dock with touch-sized controls pinned at the bottom.

| Route | Access | Purpose |
| --- | --- | --- |
| `/` | Public | Landing page: start a team meeting, open the simulated practice demo or enter a six-character meeting code. Signed-in users go straight to `/new`. |
| `/signin` | Public | Google sign-in, redirecting to `next` or `/new`. |
| `/new` | Signed in | Plan a meeting for now or later using a typed agenda, a Tell Kaki draft or a calendar import. |
| `/workspaces/:id` | Members | Workspace meetings, members and connected tools (connect, save, test, disconnect). |
| `/workspaces/:id/meetings/:meetingId` | Members | Saved minutes and to-dos of an ended meeting, with Copy, Download and to-do checkboxes. |
| `/join-workspace/:token` | Signed in | Accept a workspace invite link. |
| `/m/:id` | Link holders | Guest and member join lobby. |
| `/m/:id/room` | Admitted seats | Live team meeting room. |
| `/practice` | Public | Simulated demo meeting with AI colleagues from Nanyang Kopi (bound to the browser by cookie). |
| `/privacy`, `/terms` | Public | Privacy policy and terms of use. |

Unknown paths render a 404 page (`web/src/product/NotFoundPage.tsx`) with a link back to `/`.

### Per-seat privacy and live assistance

One route table (`server/src/app.ts`) declares every HTTP endpoint and its required access level (`public`, `user`, `session`, `host`, `host-or-practice`, `service`, `loopback` or `dev`). One WebSocket hub (`server/src/core/hub.ts`) routes live events strictly by audience so private cards never reach another participant's browser.

<img src="docs/images/diagrams/private-cards.svg" alt="Which seats receive shared notes, the shared task list, private task cards and Wingman cards" width="100%">

*Shared notes and the task list go to everyone; a private task card or Wingman card goes only to its target seat.*

During the call:

- The agenda clock tracks item time, overruns, pause and resume (`server/src/host/clock.ts`). Separate extraction passes capture notes, open questions and follow-ups, and a semantic verifier (`server/src/host/notetakerVerifier.ts`) checks each item against the transcript.
- Wingman combines `pgvector` cosine similarity (`qwen3-embedding`, 1024 dimensions) with PostgreSQL full-text search via reciprocal rank fusion (`k = 60` in `server/src/wingman/knowledge/search.ts`), enforcing similarity and keyword thresholds so unrelated records are dropped.
- Anyone in the room can toggle Off the record. While active, speech is ignored by transcription, agents and storage, and the minutes note only that an off-the-record span occurred.
- Reloading or dropping offline preserves a participant's seat within the rejoin grace window (`server/src/meeting/rejoin.ts`). Six-character meeting codes omit look-alike characters and enforce per-IP rate limits (`server/src/meeting/meetingCode.ts`).

### Task lifecycle and minutes

`server/src/meeting/tasks.ts` owns all task state transitions, and only the assigned seat can approve a draft:

```mermaid
stateDiagram-v2
  [*] --> SUGGESTED
  SUGGESTED --> DISPATCHED: owner sends it to a seat
  SUGGESTED --> DISMISSED
  DISPATCHED --> SUGGESTED: declined
  DISPATCHED --> DISMISSED
  DISPATCHED --> CLAIMED: accepted
  CLAIMED --> DRAFT_READY: Kaki drafts it
  CLAIMED --> COMPLETED: done by hand
  CLAIMED --> FAILED
  DRAFT_READY --> RUNNING: assignee approves
  RUNNING --> COMPLETED
  RUNNING --> FAILED
  FAILED --> RUNNING: retry
  FAILED --> CLAIMED
  COMPLETED --> SYNCED: recorded in the meeting
```

*Task states from `shared/src/task.ts`. Any active state can also transition to `SUPERSEDED` when replaced by an updated card.*

Each outgoing Mattermost post or email carries an attribution footer (`Posted by Kaki for <name>, approved in <meeting title>`). When a meeting ends, Kaki compiles Markdown minutes from the structured record, tasks and transcript, assigns the review card to a participant before publishing to Wiki.js, and archives the minutes and to-dos in the workspace history.

### Simulated practice demo (`/practice`)

`/practice` runs a standalone simulated meeting set in the fictional Nanyang Kopi & Toast workspace. AI colleagues wait silently while the visitor reads a short role briefing, then take turns speaking once the visitor clicks Start. Voice activity detection (`server/src/npc/vad.ts`) lets the visitor interrupt an AI speaker mid-sentence. When the visitor stays quiet, the facilitator steps down a gentle prompt ladder so the call keeps moving.

<img src="docs/images/diagrams/practice-silence.svg" alt="The practice host's steps when the guest goes quiet: check-in, colleague nudge, one offer, leave it open, move on" width="100%">

*Each silence moves one step down the ladder; speaking at any point resets it.*

See the [Practice meeting guide](docs/practice-meeting.md) for architecture and tuning details, and [`CONTEXT.md`](CONTEXT.md) for the domain glossary.

## Sign-in, security and privacy

- Sign-in uses Google OAuth (`server/src/auth/google.ts`) backed by PostgreSQL sessions with a 12-hour cookie lifetime. First sign-in creates a user record and a personal workspace. Guests join a single meeting through its link or code with no account, receiving a session scoped to that meeting.
- Workspace tool logins are encrypted at rest with AES-256-GCM under `KAKI_SECRET_KEY` (`server/src/workspace/secrets.ts`). API responses return only non-secret settings, and a workspace admin can test each connection from the settings page.
- Deleting an account (`DELETE /api/account`, confirmed by typing `DELETE`) ends the user's open meetings, removes their meetings, saved states, tool logins, knowledge chunks, memberships, workspaces, sessions and user row inside one PostgreSQL transaction (`server/src/account/deleteAccountData.ts`), closes active sockets and clears the session cookie.
- `.env` and `docker/.env` are git-ignored. `.env.example` lists variable names with empty secret values, and browsers never receive LLM, speech or service tokens.

## Setup automation

Local setup requires Node 22+ and Docker Desktop.

```bash
cp .env.example .env    # set at least one LLM key, plus the Azure Speech keys for live voice
npm start
```

`npm start` runs through `scripts/with-secrets.sh` and `scripts/live-up.sh`:

1. Loads `.env` if present (or falls back to Infisical CLI if logged in, otherwise prints the missing keys and exits).
2. Installs npm dependencies if `node_modules` is missing.
3. Starts the slim Docker stack (`docker/docker-compose.yml`: PostgreSQL with `pgvector`, plus LiveKit with its API ports bound to this machine only).
4. Starts the Kaki server (`http://localhost:3001`), the Vite web app (`http://localhost:5173`) and the room runner, then runs a preflight check.

The slim stack does not start, seed or index the Nanyang Kopi demo services. Meetings and `/practice` work right away, and Wingman answers from the live meeting while workspace search runs on Postgres full-text search until records are indexed (bring your own OpenAI-compatible key, or run the demo stack below). The one-key setup fills only `OPENAI_API_KEY`: it serves chat on any OpenAI-compatible endpoint and, on the official `api.openai.com`, embeddings too — a custom `OPENAI_BASE_URL` opts into embeddings explicitly with `KAKI_EMBED_PROVIDER` (see [`.env.example`](.env.example)).

Sign-in defaults to the local owner (`KAKI_AUTH=local`): a single loopback account with zero OAuth setup. Set `KAKI_AUTH=1` for multi-user email/password sign-in (with optional Google OAuth via `KAKI_GOOGLE_CLIENT_ID` / `KAKI_GOOGLE_CLIENT_SECRET` and `KAKI_SECRET_KEY` / `KAKI_SERVICE_TOKEN`), or `KAKI_AUTH=0` to turn sign-in off locally.

The Nanyang Kopi sample workspace is explicit:

```bash
npm run demo:start       # KAKI_DEMO_STACK=1 npm start: full stack (7 containers), seed and index
npm run demo:stop        # stop the full stack run
npm run demo:stack:up    # just the Docker containers (base + demo overlay)
npm run demo:stack:down  # stop them again
```

Open `http://localhost:5173` in Chrome (`/practice` works immediately). Demo and tuning settings are documented in [`.env.example`](.env.example).

```bash
npm start                 # Slim local stack: Postgres + LiveKit Docker, server, web app, runner, preflight
npm stop                  # Stop server, web app and runner (pass -- --stack to stop Docker too)
npm run demo:start        # Full stack with the Nanyang Kopi demo services, seeded and indexed
npm run dev               # Start server and Vite web app for development
npm run npc               # Run the LiveKit room listener and practice NPC runner
npm run stack:up          # Start the slim Docker Compose stack (Postgres + LiveKit)
npm run stack:down        # Stop the slim Docker Compose stack
npm run seed              # Idempotently seed the Kopitiam sample data (needs the demo stack)
npm run seed:verify       # Verify health and seeded records across the demo Docker stack
npm run index:knowledge   # Embed and index sample company records into pgvector
npm run knowledge:check   # Verify hybrid pgvector + full-text retrieval and role filtering
npm run meeting:reset     # Clear saved meeting state in PostgreSQL
npm run build             # Build shared, server and web workspaces
npm run typecheck         # Type-check all workspaces and scripts
npm test                  # Run the Vitest unit and integration suite
```

## Self-hosting

Templates for running Kaki on a Linux server (for example at `kaki.example.com` in `/opt/kaki`) live under [`deploy/`](deploy/self-host/README.md):

- [`deploy/self-host/`](deploy/self-host/README.md) provides a `Caddyfile` that terminates HTTPS for `{$KAKI_DOMAIN}`, proxies `/api/*`, `/ws*` and `/health` to the Kaki server on `127.0.0.1:3001`, proxies `/rtc*` to LiveKit on `127.0.0.1:7880`, and serves the built web app from `web/dist`. `docker-compose.override.yml` sets public hostnames (`${KAKI_DOMAIN:-kaki.example.com}`) and LiveKit's node IP (`${KAKI_PUBLIC_IP}`) when hosting the bundled Docker services; it must be layered over both the base and demo Compose files (`docker compose -f docker/docker-compose.yml -f docker/docker-compose.demo.yml -f deploy/self-host/docker-compose.override.yml up -d`) because the sample-tool service definitions live in the demo overlay, and it refuses to start LiveKit without real `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` values.
- [`deploy/systemd/`](deploy/systemd/README.md) holds `kaki-server.service` and `kaki-npc.service`, which run the API server and room runner with `NODE_ENV=production` so development-only flags such as fake speech are refused (`fakeSpeech` is reported on `/health`).
- [`deploy/journald/`](deploy/journald/kaki-retention.conf) caps systemd journal retention at 30 days with daily rotation so logs containing meeting text age out on schedule.
- [`deploy/backup/`](deploy/backup/README.md) runs `pg_dump` inside the PostgreSQL container at 02:30 UTC via `kaki-backup.timer`, verifies the compressed SQL dump, stores it `0600` in `/var/backups/kaki` and removes dumps older than 7 days. Restore steps are in [`deploy/backup/README.md`](deploy/backup/README.md#restore).

## Integrations

All local backing services are defined in [`docker/docker-compose.yml`](docker/docker-compose.yml) (the slim default) with the fictional Nanyang Kopi services in [`docker/docker-compose.demo.yml`](docker/docker-compose.demo.yml) — see [`docker/README.md`](docker/README.md). On a demo stack, the seeded fictional Nanyang Kopi accounts use `demo` / `demo` (plus colleague accounts `wei-ling` in Gitea or `weiling` in Mattermost, `arjun`, `mei` and `daniel` with password `demo`, configured in `docker/seed/env.ts`).

| Service | Role in Kaki | Local endpoint | Default local login | Connector |
| --- | --- | --- | --- | --- |
| PostgreSQL + `pgvector` | Accounts, workspaces, persisted meetings and 1024-d embeddings | `127.0.0.1:5433` | `kaki` / `kaki_dev_password` | `server/src/persist/`, `server/src/wingman/knowledge/` |
| LiveKit + Azure Speech | WebRTC audio rooms, VAD, server STT and practice TTS | `ws://127.0.0.1:7880` | Random pair generated per `npm start` run (`LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET`) | `server/src/services/livekit.ts`, `server/src/npc/` |
| Gitea | Creates repository issues from approved drafts | `http://127.0.0.1:8082` | `demo` / `demo` | `server/src/action/gitea.ts` |
| Mattermost | Posts approved updates to team channels | `http://127.0.0.1:8083` | `demo` / `demo` | `server/src/action/mattermost.ts` |
| Wiki.js | Publishes wiki pages and approved meeting minutes via GraphQL | `http://127.0.0.1:8081` | `demo` / `demo` | `server/src/action/wiki.ts` |
| Mailpit | Receives approved SMTP emails and provides a local web inbox | `http://127.0.0.1:8084` | None | `server/src/action/email.ts` |
| Radicale | Stores calendar events over CalDAV | `http://127.0.0.1:5232` | `demo` / `demo` | `server/src/action/calendar.ts` |

## Testing and evaluation

`npm test` runs the Vitest suite across `shared/`, `server/`, `web/`, `docker/seed/` and `scripts/`, covering unit logic and full HTTP + WebSocket integration flows. `npm run typecheck` checks all TypeScript projects with zero emit.

End-to-end browser tests use Playwright against installed Google Chrome:

- `npm run playtest:live` drives a visitor through a live `/practice` session with AI colleagues.
- `npm run playtest:ai` pairs an LLM visitor persona (nine styles) against `/practice` and scores the transcript with a separate judge model.
- Twelve click-through journeys (`scripts/clickthrough/journey-a.ts` through `journey-l.ts`) verify Google sign-in, workspace tool tests, multi-seat guest meetings, Off the record, ending and publishing minutes, scheduled meetings, the Nanyang Kopi sample workspace, `/practice`, mobile viewports, invite codes, and recovery from dropped connections or denied microphones.

### AMI Meeting Corpus evaluation

`npm run eval:notetaker -- --ami` benchmarks the notetaker on unscripted human meetings from the [AMI Meeting Corpus](https://groups.inf.ed.ac.uk/ami/corpus/). Each transcript is replayed into Kaki Host, and an LLM judge pairs extracted items against the corpus's human-written abstractive summaries of follow-up actions and open problems. Two of the six meetings (`--holdout`) were held out from prompt and verifier tuning; each meeting was run twice under identical settings.

Generalizing open-question detection raised recall on the four working meetings from 41% to 78% while cutting extra questions from 11.5 to 2.6 per meeting, and raised recall on the two hold-out meetings from 28% to 50% while cutting extra questions from 9.5 to 3.3:

| Split | Open problems caught | Extra questions / meeting | Follow-ups caught | Extra follow-ups / meeting |
| --- | --- | --- | --- | --- |
| 4 working meetings (before) | 41% | 11.5 | 59% | 0.8 |
| 4 working meetings (after) | 78% | 2.6 | 59% | 1.8 |
| 2 hold-out meetings (before) | 28% | 9.5 | 21% | 0 |
| 2 hold-out meetings (after) | 50% | 3.3 | 14% | 0 |

Follow-up recall held at 59% on the working set and moved from 21% to 14% on the small hold-out set, where most missed items are informal role divisions ("you take the interface design") that the notetaker does not yet turn into cards. Many "extra" follow-ups are concrete checks made in the dialogue that the human summary omitted. Full methodology and user playtest notes are in [`docs/testing.md`](docs/testing.md).

## Repository structure

```text
├── shared/                 # Typed protocol: events, commands, task states, scenario and setup parsers
│   └── src/
├── server/
│   ├── src/account/        # Transactional account and data deletion
│   ├── src/action/         # Kaki Action connectors (Gitea, Mattermost, email, Wiki.js, calendar)
│   ├── src/auth/           # Google OAuth, sessions, guest joins and meeting-code admission
│   ├── src/core/           # WebSocket hub, per-seat audience routing, scenario loader, idle tracker
│   ├── src/host/           # Kaki Host (agenda clock, notetaker, semantic verifier, AMI evals)
│   ├── src/http/           # Access-controlled route table, limiters and HTTP handlers
│   ├── src/meeting/        # Multi-meeting registry, codes, sessions, rejoin grace, task store
│   ├── src/npc/            # LiveKit room STT listener; in /practice, Director, VAD, barge-in, TTS
│   ├── src/persist/        # PostgreSQL meeting state persistence
│   ├── src/services/       # Shared LLM (with provider failover) and LiveKit clients
│   ├── src/wingman/        # Kaki Wingman (per-seat helper, hybrid pgvector + FTS search, indexer)
│   ├── src/workspace/      # Workspaces, memberships and AES-256-GCM encrypted tool credentials
│   └── test/               # Server unit and integration tests
├── web/
│   ├── src/auth/           # Session state hook and auth API client
│   ├── src/kaki/           # Scenario context and typed WebSocket hook (useKaki)
│   ├── src/landing/        # Public landing page
│   ├── src/meeting/        # Practice demo wrapper and shared overlays
│   ├── src/meeting/room/   # Live stage, private dock, captions, task cards and mobile layout
│   ├── src/net/            # Fetch timeout and plain-English error helpers
│   ├── src/product/        # Sign-in, new meeting, workspace settings, guest join, history, legal, 404
│   └── src/ui/             # Shared design tokens and UI primitives
├── scenarios/              # Scenario packs: kopitiam sample workspace and ami-eval transcripts
├── docker/                 # Docker Compose stack and idempotent seed scripts
├── scripts/                # Local stack launcher, preflight checks, AI playtests and Chrome journeys
├── deploy/
│   ├── self-host/          # Caddyfile ({$KAKI_DOMAIN}) and Docker Compose override for self-hosting
│   ├── systemd/            # Production systemd units (kaki-server.service, kaki-npc.service)
│   ├── journald/           # 30-day systemd journal retention config
│   └── backup/             # Nightly PostgreSQL backup script, systemd timer and restore guide
├── trailer/                # Remotion project for the demo film (scenes, audio and render scripts)
└── docs/                   # Practice meeting guide, testing guide, SVG diagrams, screenshots and poster
```

## Open source and licensing

Kaki is released under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`). You may use, study, modify and self-host Kaki under the terms of the AGPL-3.0; running a modified version as a network service requires publishing the corresponding source under the same licence.

Direct npm dependencies use permissive licences: MIT (`react`, `react-dom`, `react-router-dom`, `vite`, `qrcode`, `ws`, `pg`, `tsx`, `vitest`, `microsoft-cognitiveservices-speech-sdk`), MIT-0 (`nodemailer`) and Apache-2.0 (`livekit-client`, `@livekit/components-react`, `livekit-server-sdk`, `@livekit/rtc-node`, `typescript`, `playwright`).

The optional Docker Compose services run as unmodified separate processes over HTTP, SMTP, CalDAV, WebRTC or PostgreSQL wire protocol:

| Service | Licence |
| --- | --- |
| PostgreSQL + `pgvector` | PostgreSQL Licence |
| LiveKit server | Apache-2.0 |
| Gitea | MIT |
| Mailpit | MIT |
| Mattermost Team Edition | Source AGPL-3.0; compiled binaries MIT |
| Wiki.js | AGPL-3.0 |
| Radicale | GPL-3.0 |

Meeting audio and transcripts contain personal data. Teams self-hosting Kaki should inform participants, obtain consent, configure retention limits and review where speech and transcript data are processed (LiveKit for audio transport, Azure Speech for recognition, and the configured OpenAI-compatible LLM gateway for notes and drafts; setting `KAKI_REPLAY=1` replays a local transcript without live audio). All Nanyang Kopi & Toast names, records, emails and `demo` credentials in this repository are fictional.

## Credits

Created by **Xiao Xiao** (Kaki Host) and **Joshua Lum Zi Yuan** (Kaki Wingman).

Kaki originated as a project in IT5007 at the National University of Singapore ([project poster](docs/poster/kaki-a1-poster.pdf)). Notetaker evaluation transcripts under `scenarios/ami-eval/meetings/` are derived from the [AMI Meeting Corpus](https://groups.inf.ed.ac.uk/ami/corpus/) (Carletta et al., 2005) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Demo trailer voices in [`trailer/`](trailer/README.md) were generated with ElevenLabs and Azure Speech.
