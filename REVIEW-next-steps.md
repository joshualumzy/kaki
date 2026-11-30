# Next Steps Review & Product Roadmap (`REVIEW-next-steps.md`)

Reviewed against `main` on 30 Nov 2026 (`2531` tests passing, local stack running on ports `5173` and `3001`).

---

## 1. Refined Product Vision

Right now Kaki has strong core internals wrapped in university-showcase scaffolding: a 7-container fictional company (`Nanyang Kopi`), a custom WebRTC room that asks teams to leave Zoom, an Azure sleep/wake demo VM, and a hard requirement on the NUS SoClaaS gateway plus Azure Speech.

The goal is to turn Kaki into an open-source meeting assistant people can actually adopt, with **no cloud service operated by you**, running the **same codebase** in two ways:

1. **Local / Solo mode (`npm start` on a laptop):**
   - Zero Google OAuth setup (automatic local owner account on `127.0.0.1`).
   - **One** user-supplied API key (OpenAI-compatible BYOK).
   - Connects to the user's real tools via **MCP** (no fake Gitea/Mattermost/Wiki.js/Mailpit/Radicale containers needed).
   - Works beside Zoom/Meet/Teams by capturing mic + computer call audio when nobody else on the call has Kaki.
2. **Team self-hosted mode (a team's own VPS, office box, or Tailscale network):**
   - Keeps Kaki's sharpest differentiator over Granola/Otter/Fireflies: **multi-seat meetings** (`kaki.host` shared agenda clock and canonical minutes, private per-seat `kaki.wingman`, whole-room Off the Record, and live task card dispatch onto a teammate's screen).
   - Alongside Zoom/Meet/Teams, teammates open the Kaki meeting link as a **companion sidecar tab**: Zoom carries the call audio/video while each person's browser sends only *their own mic* to Kaki for transcription. That gives exact speaker names with zero diarization guesswork, zero speakerphone echo, private Wingman answers, and cross-seat card dispatch.

### How to test multi-seat / self-hosted flows with $0 cloud cost
- **Automated 2-seat runs on one Mac:** `scripts/clickthrough/lib.ts:265-301` already opens isolated Owner + Guest Chrome contexts with `KAKI_FAKE_STT=1` (`speakLine`). Keep using this for dispatch, privacy, and regression checks.
- **Manual 2-device runs (your Mac + your phone):** Mobile browsers block microphone access on plain `http://192.168.x.x` LAN URLs because `getUserMedia` requires HTTPS outside `localhost`. Run `cloudflared tunnel --url http://localhost:5173` (or `tailscale funnel`) to get a free temporary `https://` URL on your Mac, then join Seat 2 from your phone or paste the link to one friend during a real Zoom call. Stop the tunnel when done.

---

## 2. Existing Features: Keep, Reshape, or Retire

Roughly 70% of the codebase already fits the target product and stays as-is; the work sits in four adapter seams.

| Area | Verdict | Code | Notes |
| --- | --- | --- | --- |
| Typed protocol & per-seat privacy | **Keep** | `shared/`, `server/src/core/hub.ts`, `audience.ts` | Cleanest part of the architecture; powers private Wingman notes and targeted task cards. |
| `kaki.host` (clock, notetaker, semantic verifier, auto-dispatch, AMI evals) | **Keep** | `server/src/host/` | Grounded extraction, revision handling, and evaluation harness carry straight over to real calls. |
| Task lifecycle, draft review & human approval gate | **Keep** | `server/src/meeting/tasks.ts`, `server/src/action/runner.ts`, `draftGrounding.ts` | Strict state machine (`SUGGESTED -> DISPATCHED -> CLAIMED -> DRAFT_READY -> RUNNING -> COMPLETED`) works identically on top of MCP tools. |
| Multi-meeting registry, 6-char codes, guest links, Off the Record, history | **Keep** | `server/src/meeting/`, `web/src/product/`, `web/src/meeting/room/Dock.tsx` | Essential for team self-hosting and sidecar rooms. |
| LLM & embedding config | **Reshape** | `server/src/services/llm.ts`, `server/src/wingman/knowledge/gateway.ts` | Replace hardcoded `soclaas \| deepseek` + mandatory `soclaas` 1024-d embeddings with generic 1-key BYOK (keep `soclaas` as a preset/base URL for your own dev). |
| Auth & session setup | **Reshape** | `server/src/auth/`, `server/src/app.ts:203-253`, `web/src/product/SignInPage.tsx` | Add zero-config local single-user auth on loopback, plus simple password/invite auth (alongside optional Google OAuth) for self-hosting teams. |
| External tool connectors & company search | **Reshape** | `server/src/action/`, `server/src/workspace/`, `server/src/wingman/knowledge/` | Add MCP client support for search (Wingman) and writes (Action), replacing bespoke Gitea/Mattermost/Wiki.js/Mailpit/Radicale connectors. |
| Audio input | **Reshape** | `server/src/npc/runner.ts`, `web/src/meeting/room/` | Add (a) browser mic-only **Companion Mode** for team calls on Zoom/Meet and (b) **Local Computer Audio + Mic** capture for solo external calls, plus BYOK Whisper/OpenAI-compatible STT so Azure Speech isn't mandatory. |
| Storage & 7-container Docker stack | **Reshape / Demote** | `docker/docker-compose.yml`, `scripts/live-up.sh` | Default `npm start` should need at most Postgres (or local SQLite via Node 22 `node:sqlite`) and zero fake company containers. Move the 5 Kopitiam apps behind an optional demo command or retire them once MCP lands. |
| Azure sleep/wake & cloud scripts | **Retire** | `wake/`, `deploy/idle/`, `deploy/cloud/`, `scripts/cloud.sh` | Delete once the Azure VM and Static Web App are decommissioned. |
| `/practice` mode & NPC Director (`14,503` LOC) | **Freeze or Remove** | `server/src/npc/` (`conversation.ts` is `5,716` lines), `web/src/meeting/PracticePage.tsx`, `scenarios/kopitiam/` | High non-determinism and maintenance cost for a feature unrelated to real Zoom/MCP meetings. Either remove `/practice` when pivoting, or freeze it untouched as an optional demo. Do not invest more prompt/topic tuning in it unless keeping it is a priority. |

---

## 3. Review of Every Item in Issue #1 (Body & Comments)

### Body Item 1 — Real services through MCP
- **Still a real problem?** Yes. Today `server/src/action/tools.ts:11-25` and `server/src/workspace/tools.ts` hardcode exactly five self-hosted services (`gitea_issue`, `mattermost_post`, `wiki_page`, `email`, `calendar_event`), and `server/src/wingman/knowledge/indexer.ts` pre-indexes those same five sources into pgvector. Real teams use Slack, GitHub, Linear, Notion, Gmail, and Google Calendar.
- **Does the proposed next step make sense?** Yes. MCP pushes OAuth/token schemas and API churn out to standard MCP servers while Kaki keeps its approval gate and grounding check.
- **Better or simpler approach?**
  - Separate **write actions** from **Wingman read/search**:
    1. *Action (`kaki.action`):* Connect workspace MCP servers (`stdio` locally, Streamable HTTP/SSE when self-hosted), discover tools via `tools/list`, let `fit.ts` (`server/src/action/fit.ts:60-81`) match a task against discovered MCP tool descriptions instead of the 5 hardcoded `TOOL_MEANING` strings, render the proposed JSON arguments as editable fields on the card, and call `tools/call` only on `RUNNING` (after human `Approve`).
    2. *Wingman (`kaki.wingman`):* Instead of pre-indexing everything into pgvector every 30 minutes (`server/src/app.ts:497-517`), let Wingman call read-only MCP search tools on demand during the call (with a short per-meeting cache) and keep local DB search only for Kaki's own past meeting minutes/to-dos. That also removes the hard requirement on an embedding model.
- **Rough effort:** **Large** (1–2 weeks if done cleanly across Action + Wingman + Workspace UI; **Medium** if shipped first for `kaki.action` + local `mcp.json` config before building a UI).
- **Decide first:** Will MCP servers be configured via a config file (`mcp.json`, fastest for local/self-hosters) or through the Workspace Settings UI (or config file first, UI later)? And once MCP works, do you delete the 5 fake Kopitiam connectors or keep one lightweight mock MCP server for tests? *(Recommended: `mcp.json` first + one tiny in-process mock MCP server for Vitest/click-through tests, then delete the 5 Docker app connectors.)*

### Body Item 2 — Work inside Zoom, Meet and Teams by listening on the user's own computer
- **Still a real problem?** Yes. Today every meeting spins up a LiveKit WebRTC room (`server/src/npc/runner.ts:304-340`), expecting attendees to hold their call *inside* Kaki. Teams won't leave Zoom/Meet/Teams.
- **Does the proposed next step make sense?** Yes for **solo calls** (e.g. external calls where only you run Kaki), but as we discussed, local system-audio capture alone loses cross-seat task dispatch and speaker identity when a whole team uses Kaki.
- **Better or simpler approach?** Split this into **two stages**, cheapest first:
  1. **Stage 2A — Team "Companion / Sidecar" mode (works in any browser, zero OS audio drivers):** Everyone stays on Zoom/Meet for audio & video and opens the team's Kaki meeting link in a narrow browser window beside it. Kaki disables room audio playback (no echo, no double audio) and transcribes each participant's own microphone track per seat. Speaker separation, private Wingman, Off the Record, and cross-seat card dispatch all work immediately, even on laptop speakers.
  2. **Stage 2B — Solo local system-audio + mic capture (macOS `ScreenCaptureKit` / Screen & System Audio Recording, or Chrome tab-audio `getDisplayMedia` for Google Meet/Teams web):** Captures two channels—Channel 1 = your mic (`You`), Channel 2 = remote call audio (`Call` / diarized speakers)—and feeds the exact same `postHumanLine` / transcript seam (`server/src/npc/runner.ts:106-119`). Testing `getDisplayMedia({ audio: true })` in Chrome against a web Meet/Zoom tab is a 1-day prototype to measure Wingman latency and laptop-speaker echo before writing a native macOS helper.
- **Rough effort:** **Small–Medium** for Stage 2A (sidecar mic-only mode); **Large** for Stage 2B (native OS audio capture + echo handling + remote speaker diarization).
- **Decide first:** Ship browser-based Companion Mode (2A) + Chrome tab-audio capture first, or build a native macOS audio helper (`ScreenCaptureKit`) for desktop Zoom/Teams apps?

### Body Item 3 — Run locally, and take it off Azure when the course ends
*(Grouped with Comment 1 bullet 5 "delete `wake/`" and Comment 3 bullet 2 "update the repo's About link".)*
- **Still a real problem?** Yes.
  - Repo `homepageUrl` still points to `https://green-sky-0c9a41800.4.azurestaticapps.net` (verified via `gh repo view`).
  - `README.md:5, 30, 75-110` points visitors at the Azure start page and `kaki.southeastasia.cloudapp.azure.com` ports.
  - `wake/`, `deploy/idle/`, `deploy/cloud/`, and `scripts/cloud.sh` (`package.json:17-19`) all exist solely for the sleeping Azure VM.
  - Meanwhile, "download, add your own AI key, run" **does not actually work** for an outsider today (see Missing Items M1–M3 below: `auth: off` 404s on "Run a team meeting", `SOCLAAS_LLM_API_KEY` is hardcoded as required, and Azure Speech is mandatory).
- **Does the proposed next step make sense?** Completely.
- **Better or simpler approach?** Separate **cloud retirement + docs** (fast) from **true 1-key local onboarding** (Missing Items M1–M3):
  1. Deallocate/delete the Azure VM + Static Web App on Azure when you're ready to stop hosting it.
  2. In the repo: `trash` `wake/`, `deploy/idle/`, `scripts/cloud.sh`, and `cloud:*` scripts in `package.json`; convert `deploy/cloud/` into a generic `deploy/self-host/` example (`Caddyfile` + `docker-compose` using `$KAKI_DOMAIN` instead of `kaki.southeastasia.cloudapp.azure.com`).
  3. Update `README.md` and the GitHub repo `About` URL to lead with the demo trailer + local/self-host quickstart.
- **Rough effort:** **Small** for retiring Azure files/links; **Medium** once paired with true 1-key BYOK + local single-user auth.
- **Decide first:** Have course grades been finalized so the live Azure URL is no longer needed by markers? Once yes, pull it down immediately.

### Body Item 4 — Portfolio and pinned repo
- **Still a real problem?** Open task (external to code, plus repo presentation). Currently `README.md` still reads partly like an IT5007 grading submission (matriculation numbers at `README.md:50-53`, React hooks rubric table at `README.md:380-395`, broken private org issue links `IT5007-2610/it5007-courseproject-group-14` at `README.md:515-529`).
- **Does the proposed next step make sense?** Yes—pinning it on GitHub and featuring the Remotion trailer (`trailer/`) + architecture on your portfolio site makes sense, *after* cleaning the README so visitors see an open-source product rather than a course report.
- **Better or simpler approach?** Keep `docs/poster/` untouched (as historical/graded record), keep a one-line credit to NUS IT5007, and tighten `README.md` around: 90-second trailer, what problem Kaki solves beside Zoom + MCP, architecture diagram, and 2-minute local/self-host setup.
- **Rough effort:** **Small**.
- **Decide first:** Whether to pin the repo right after README/Azure cleanup, or wait until 1-key BYOK lands so curious engineers who `git clone` it can run it without an NUS key.

---

### Comment 1, Bullet 1 — AI colleagues' instructions (`server/src/npc/director.ts` & `conversation.ts`)
- **Still a real problem?** Verified in code:
  - `server/src/npc/` totals **14,503 lines** across 35 files (`conversation.ts` alone is **5,716 lines**, `turnPlanner.ts` is **863 lines**, `meetingState.ts` is **722 lines**, `director.ts` is **576 lines**).
  - `buildSystemPrompt` + `itemRules` + `describeNpc` in `server/src/npc/director.ts:46-290` still packs ~245 lines of overlapping prose constraints.
  - Duplicated constants/helpers are still there: `MAX_FOLLOW_UPS = 2` is defined in both `server/src/npc/conversation.ts:80` and `server/src/npc/turnPlanner.ts:312`; `contentWords()` is exported in `server/src/npc/meetingState.ts:241` and duplicated privately in `server/src/npc/conversation.ts:177`; `HandoverGuard` (`director.ts:378-400`) and `conversation.ts` silently drop generated sentences that trip post-hoc guards.
- **Does the proposed next step make sense?** Only **if** `/practice` is central to Kaki's future. Given the pivot to real meetings (Zoom/Meet + MCP), refactoring a 5,700-line NPC state machine has very low payoff and high regression risk.
- **Better or simpler approach?** Skip prompt surgery unless you decide `/practice` is a headline feature. If you keep `/practice` as a frozen secondary demo, at most deduplicate `MAX_FOLLOW_UPS` and `contentWords` (5-minute cleanup) and leave the prompt/planner untouched. If you retire `/practice`, you eventually delete ~13,000 lines of NPC roleplay code.
- **Rough effort:** **Large** (as written, with live playtest verification); **Zero / Small** if `/practice` is frozen or removed.
- **Decide first:** Settle Comment 3 Bullet 1 (*Practice mode: keep, mark as beta, or remove?*) before touching a line of `server/src/npc/`.

### Comment 1, Bullet 2 — Practice topics (all 5 `kopitiam` items are `contested`)
- **Still a real problem?** Verified in `scenarios/kopitiam/scenario.json:103, 222, 338, 455, 571`—every single agenda item sets `"contested": true`, so the `'observe'` branch in `server/src/npc/director.ts:58-62` never runs in the shipped scenario.
- **Does the proposed next step make sense?** Same as above: makes `/practice` more varied, but orthogonal to real human meetings.
- **Better or simpler approach?** Hold unless `/practice` stays as a primary showcase path. Flipping one item in `scenario.json` to `"contested": false` and setting `KAKI_AGENDA_ITEMS=2` (one observe, one decide) is small in JSON, but still requires live Azure TTS/LLM playtesting to verify turn-taking and auto-advance (`onAdvanceAgenda`).
- **Rough effort:** **Small–Medium** (mostly live verification).
- **Decide first:** Same gate—decide `/practice`'s fate first.

### Comment 1, Bullet 3 — Email connector: ambiguous SMTP timeout + `@example.com` recipients
- **Still a real problem?** Both bugs are 100% live in code:
  1. **False "Nothing was sent" & duplicate sends:** `server/src/action/email.ts:374-384` wraps `transport.sendMail` errors in `plainReason(error, 'the mail server')`. In `server/src/action/runner.ts:44-57`, `plainReason` maps *both* `ETIMEDOUT`/`ECONNRESET` (`:52`) and every non-connection error (`:56`) to `"Nothing was sent. Press Retry."` If SMTP drops after `DATA` is accepted, the email already went out, and Retry mints a new `messageId` (`email.ts:372`) and sends a second copy.
  2. **Invented `@example.com` addresses:** `server/src/action/email.ts:331` explicitly instructs the model: *"if no email address is listed for the recipient... always provide a sensible address at `@example.com`... and never leave `to` empty."* Meanwhile `parseDraft` (`email.ts:104-105`), `fit.ts:37`, and `run` (`email.ts:367-370`: `'Add a valid recipient email address before sending'`) **already** handle an empty `to` cleanly!
- **Does the proposed next step make sense?** Yes—even if MCP eventually replaces `email.ts`, fixing these two lines now prevents embarrassing behaviour in demos (and `plainReason` in `runner.ts:47-57` is shared across **all** action connectors, including future MCP calls!).
- **Better or simpler approach?**
  1. Delete the `@example.com` instruction in `server/src/action/email.ts:331` and tell the model to set `"to": ""` when no address is in the context/facts.
  2. In `server/src/action/runner.ts:44-57`, split pre-connection errors (`ECONNREFUSED`, `ENOTFOUND`, `EHOSTUNREACH` -> safe to say *"Nothing was sent"*) from mid-flight/unknown errors (`ETIMEDOUT`, `ECONNRESET`, 5xx -> *"Couldn't confirm whether ${service} received it. Check before pressing Retry."*), and reuse a deterministic `messageId` derived from `task.id` instead of a fresh `randomUUID()` on every retry (`email.ts:372`).
- **Rough effort:** **Small** (~30 lines + unit tests in `server/test/`).
- **Decide first:** Nothing blocking—worth fixing regardless of MCP timing because `runner.ts` stays in the MCP world.

### Comment 1, Bullet 4 — Wake endpoint (`/api/wake` anonymous with no limit)
- **Still a real problem?** Verified in `wake/api/src/functions.js:11-15` and `wake/api/src/handlers.js:45-71`: `POST /api/wake` is `authLevel: 'anonymous'` with zero rate limiting, so a script hitting it every 10 minutes would restart the Azure VM whenever `deploy/idle/` deallocates it.
- **Does the proposed next step make sense?** **No—skip it** if you are retiring Azure (Item 3). Building a persistent rate-limit store in Azure Functions for code you're about to delete is wasted work.
- **Better or simpler approach?** Deallocate/retire Azure (Item 3) and `trash wake/`. (If Azure had to stay up for months, an in-memory per-instance cooldown timestamp in `handlers.js` + Static Web App WAF rule would cover 95% of accidental loops in 10 lines without a external store—but retiring Azure is cleaner.)
- **Rough effort:** **Skipped** (`0` once Item 3 runs).
- **Decide first:** Confirm Azure retirement timeline.

### Comment 1, Bullet 5 — Delete `wake/` once the server no longer sleeps
- Covered under **Body Item 3** above. Verified `wake/` is completely self-contained (no imports from `shared/`, `server/`, or `web/`). **Effort: Small.**

---

### Comment 2, Bullet 1 — Join page flashes the signed-out name form before sign-in resolves
- **Still a real problem?** Verified in `web/src/product/JoinPage.tsx:19, 97-101, 160-194` (and documented as a known race in `scripts/clickthrough/lib.ts:452-454`!).
  - `JoinPage` fires `useMe()` (`GET /api/auth/me`) and `getMeetingInfo(id)` (`GET /api/meetings/:id/info`) concurrently.
  - When `getMeetingInfo` resolves while `auth.status === 'loading'`, `signedIn` evaluates to `false` (`JoinPage.tsx:97-101`), so `:161` renders the guest `<form>` (*"Your name"* + *"Join meeting"*) for a frame before `auth.status` flips to `'ready'` and swaps in *"You will join as {user.name}."*
- **Does the proposed next step make sense?** Yes—easy polish win on a core team-meeting page that stays in the product.
- **Better or simpler approach?** In `web/src/product/JoinPage.tsx:129`, treat `info === null || auth.status === 'loading'` as the single loading gate (`Loading this meeting…`) before rendering the join section. Both requests already run in parallel, so total wait time is `max(info, me)` with zero flash.
- **Rough effort:** **Small** (~5 lines + 1 test in `JoinPage.test.tsx`).
- **Decide first:** None—ready anytime.

### Comment 2, Bullet 2 — Sample workspace can't publish minutes
- **Still a real problem?** Verified—and **there are actually two separate places in `server/src/http/routes/workspaces.ts` blocking it**, plus a UX bug on to-dos:
  1. `workspaces.ts:538`: `const canEdit = !isSample && (meeting.ownerUserId === userId || membership === 'admin');` forces `canEdit = false` for `sample-nanyang-kopi`. That hides the publish UI (`web/src/product/MeetingHistoryPage.tsx:317`), disables to-do checkboxes (`:245`), **and** displays *"Only the meeting owner or a workspace admin can tick a to-do"* (`:259`) *even to the user who owns that meeting*!
  2. **Hidden second bug (`workspaces.ts:541-543, 580-582`):** `wikiConnected` checks `context.workspaceTools.get(historyWorkspaceId, 'wiki')` (the Postgres `workspace_tools` table, which has **no rows** for `sample-nanyang-kopi`), instead of `context.toolSource.toolsFor(historyWorkspaceId)` (which `GET /api/workspaces/:id` uses at `workspaces.ts:1042`!). So even if `canEdit` allowed the owner, `wikiConnected` would still be `false`!
- **Does the proposed next step make sense?** Yes, with one nuance: once you drop the 5 fake Kopitiam Docker containers in favor of real MCP workspaces, the built-in `sample-nanyang-kopi` workspace itself goes away (or becomes purely a read-only static example).
- **Better or simpler approach?**
  - **Short term (while Sample Workspace exists):** Let `meeting.ownerUserId === userId` tick their own meeting's to-dos in `sample-nanyang-kopi` (since `workspaces.ts:529` already scopes sample meeting history strictly to `meeting.ownerUserId === userId`!), keep external Wiki publishing off (or explain clearly in UI *"Nanyang Kopi is a sample workspace; copy or download your minutes"* instead of falsely saying *"Only the meeting owner... can tick a to-do"*).
  - **Medium term (with MCP):** Retire `sample-nanyang-kopi` once local single-user workspaces + MCP land.
- **Rough effort:** **Small**.
- **Decide first:** Keep `sample-nanyang-kopi` temporarily (fix misleading copy + allow owner to tick their own sample to-dos), or leave until MCP retires the sample workspace?

### Comment 2, Bullet 3 — To-do card slow (>90 s / 42 s) when school smart model (`x-test-2` on SoClaaS) is slow
- **Still a real problem—and why did the >90 s case happen?** Verified in code, and the >90 s mystery has a **concrete root cause**:
  1. **Default smart timeout is actually 20 s, not 60 s:** `.env.example:53` has `# KAKI_LLM_SMART_TIMEOUT_MS=60000` commented out. When unset in Infisical/env, `smartLlmFromEnv()` (`server/src/services/llm.ts:695-701`) passes `undefined` to `createOpenAiLlm`, which uses `DEFAULT_TIMEOUT_MS = 20_000` (`llm.ts:68`).
  2. **`withFallback` has no memory / circuit breaker (`server/src/services/llm.ts:593-608`):** Every single `smartLlm.complete()` call hits `primary` (`x-test-2`) fresh, waits a full **20 s** to time out, and only then calls `fallback` (`deepseek`, ~4–8 s).
  3. **Sequential `smartLlm` calls stack 20 s timeouts back-to-back:**
     - Up to **7 s** waiting for the next notetaker tick (`server/src/host/index.ts:51`).
     - **Call 1 — Notetaker extraction (`server/src/host/notetaker.ts:692`):** 20 s `x-test-2` timeout + ~5 s DeepSeek = **~25 s**.
     - *(If `reply.revisionsError` triggers the immediate retry at `notetaker.ts:694-698`, add **another ~25 s** right here!)*
     - **Call 2 — Semantic verifier (`notetaker.ts:150, 500`):** `verifier` defaults to the exact same `smartLlm` instance! Another 20 s `x-test-2` timeout + ~5 s DeepSeek = **+25 s** (already **~52–57 s** for a normal 2-call pass, matching your `42–55 s` runs).
     - **Call 3 — Fit check + Action draft (`server/src/action/fit.ts:117` + `server/src/action/index.ts:35-43`):** `fit.ts` calls `fastLlm` (up to 15 s if `qwen3.6:35b` on SoClaaS is also slow) and drafting calls `smartLlm` a **third** time (+20 s `x-test-2` timeout + ~5 s DeepSeek = **~80–95+ s** total—or **>90 s** on extraction alone whenever `revisionsError` retried once!).
- **Does the proposed next step make sense?** Worth fixing right in `withFallback` (`llm.ts:593`), because **you still use SoClaaS as your dev key**, and any future self-hoster configuring a backup provider wants real failover, not 20 s × 3 dead waits per card.
- **Better or simpler approach?** Add a simple **60-second cooldown** inside `withFallback` (`server/src/services/llm.ts:593`): when `primary` fails with a timeout or 5xx, route subsequent calls straight to `fallback` for the next 60 s before probing `primary` again. One timeout costs 20 s once, and Verifier + Draft answer in ~4 s instead of burning another 40–65 s.
- **Rough effort:** **Small** (~25 lines in `server/src/services/llm.ts` + fast unit test with fake clock/client).
- **Decide first:** None—high-leverage quality-of-life fix for your own local dev runs immediately.

---

### Comment 3, Bullet 1 — Practice mode: keep, mark as beta, or remove?
- **Code reality:** `/practice` + AI colleagues account for nearly **14,500 lines** in `server/src/npc/` plus `scenarios/kopitiam/` and require Azure multi-voice TTS (`server/src/npc/azureTts.ts`) and LiveKit audio publishing per character (`runner.ts:326-334`). Note that `server/src/npc/runner.ts` currently *also* acts as the server-side STT listener for **real** meetings (`KAKI_LISTENER_IDENTITY` at `runner.ts:319-323`), so deleting `npc/` outright today would break real-meeting STT until browser/Whisper STT replaces it.
- **Recommendation:**
  1. **Now:** **Freeze `/practice` and label it "Simulated Demo (Beta)"** (or de-emphasize it below Team Meeting). Do **not** spend time on Comment 1 Bullets 1 & 2.
  2. **Once Sidecar / Local-Audio STT lands:** Decouple the ~250-line human STT listener from the ~14,000-line NPC roleplay engine, and either drop `/practice` cleanly or move it behind an optional demo flag so core Kaki stays lean and deterministic.
- **Rough effort:** **Small** to freeze/relabel now; **Medium** to cleanly excise later once STT is decoupled.
- **Decide first:** Confirm you're happy freezing `/practice` (skipping the NPC prompt/topic work) while building BYOK, MCP, and Zoom/Meet support.

### Comment 3, Bullet 2 — Update the repo's `About` link (with Item 3)
- Covered under **Body Item 3**. Currently `https://green-sky-0c9a41800.4.azurestaticapps.net`; point to the demo video or repo quickstart via `gh repo edit --homepage ...` when retiring Azure (note: your guidelines say no remote pushes/changes until approved, so keep this with the Azure cutover step). **Effort: Small.**

---

## 4. Important Things Missing from Issue #1

These are concrete blockers and rough edges found in the code and in headless Chrome against `http://localhost:5173` that are **not** explicitly called out in Issue #1 yet:

### M1. Default local `npm start` (`KAKI_AUTH` off) leads straight to a `404` dead-end on "Run a team meeting"
- **Evidence:**
  - `server/src/index.ts:70` sets `authEnabled = process.env.KAKI_AUTH === '1'` (`false` by default).
  - When `auth` is `undefined`, `server/src/app.ts:211-214` registers **only** `/health`, `/idle`, `/api/practice`, and `/api/auth/me`. None of `/api/meetings`, `/api/workspaces`, `/api/tell-kaki`, or `/api/auth/google/start` exist!
  - Yet in Chrome on `http://localhost:5173/`, `web/src/landing/LandingPage.tsx:48-52, 74-76` still renders **Sign in** and **Run a team meeting** -> `/signin?next=/new`, and `web/src/product/SignInPage.tsx:121-124` renders **Sign in with Google** -> `/api/auth/google/start?next=%2Fnew`, which returns raw JSON `HTTP 404 {"error":"Not found"}`.
  - Also, `.live-logs/dev.log` warns on boot that `KAKI_SECRET_KEY` is unset, so tool logins cannot be saved even if workspaces were reachable.
- **Fix:** Add **local single-user mode** (default when bound to loopback without external auth configured): auto-create/sign in a local owner user + personal workspace in storage and auto-generate a persisted local secret key so **Run a team meeting**, workspaces, and tool connections work out of the box on `npm start` with zero Google Cloud OAuth setup. For team self-hosting on a server, add simple password/invite login alongside optional Google OAuth.

### M2. "Bring Your Own Key" is blocked by hardcoded NUS `soclaas` & 4-key preflight checks
- **Evidence:**
  - `server/src/services/llm.ts:433, 446-467` restricts `LlmProviderName` to `'soclaas' | 'deepseek'`.
  - `server/src/services/llm.ts:567-571` (`requiredLlmSecrets`) **always** requires `SOCLAAS_LLM_API_KEY` even if `KAKI_LLM_MAIN=deepseek` and `KAKI_LLM_BACKUP=none`!
  - `server/src/wingman/knowledge/gateway.ts:27-59` hardcodes `soclaas` for `/embeddings` and throws unless `KAKI_EMBED_DIMENSIONS === 1024` (`:55-57`).
  - `.env.example:6` and `scripts/live-up.sh:21-27` abort `npm start` unless all 4 keys (`SOCLAAS_LLM_API_KEY`, `FEIFEI_DEEPSEEK_API_KEY`, `AZURE_SPEECH_KEY`, `AZURE_SPEECH_REGION`) are set.
  - `scripts/with-secrets.sh:10-11` has your personal Infisical project IDs hardcoded in the startup wrapper.
- **Fix:** Allow **one** standard OpenAI-compatible provider config (`OPENAI_API_KEY` / `KAKI_LLM_API_KEY` + optional `BASE_URL`, fast model, smart model—keeping a `soclaas` preset or `.env` override so your Infisical workflow keeps working seamlessly). For search, make embeddings optional (Postgres full-text search in `server/src/wingman/knowledge/search.ts` already exists and works without vectors, or accept configurable embedding dimensions/models) — and once MCP search lands, external tools won't need local embeddings at all.

### M3. Mandatory Azure Speech + LiveKit runner dependency for STT
- **Evidence:**
  - `server/src/app.ts:185, 432` defines `speechRecognition?: 'server' | 'browser'`, and `server/src/meeting/instance.ts:1231` checks it, **but** `server/src/index.ts:101-116` never wires an env var to enable `'browser'`, and `web/src/` has no browser speech/audio-chunk transcription sender. Every meeting today requires LiveKit Docker + `npm run npc` + `AZURE_SPEECH_KEY`.
- **Fix:** Support an OpenAI-compatible `/audio/transcriptions` (Whisper / Groq / OpenAI / local `whisper.cpp`) or browser STT path alongside Azure Speech. Then a user with **one** OpenAI or Groq key gets LLM + STT together with zero Azure account.

### M4. Heavy 7-container Docker boot (including `linux/amd64` Mattermost emulation on Apple Silicon)
- **Evidence:**
  - `docker/docker-compose.yml:68-70` runs `mattermost/mattermost-team-edition:10.2.0` under `platform: linux/amd64` (emulated on Apple Silicon, `start_period: 120s`), alongside Wiki.js, Gitea, Radicale, Mailpit, LiveKit, and Postgres, and `scripts/live-up.sh:57-73` runs `stack:up` + `seed` + `index:knowledge` on every `npm start`.
- **Fix:** Once MCP + browser/local audio land, trim default `npm start` down to just Kaki (+ lightweight Postgres or built-in Node 22 `node:sqlite`), cutting cold start from minutes and several GB of RAM to ~2 seconds.

### M5. Course-submission artifacts & stale claims in `README.md`
- **Evidence:**
  - `README.md:50-53`: Student matriculation numbers in a public repo.
  - `README.md:515-529`: Links to `https://github.com/IT5007-2610/it5007-courseproject-group-14/issues/*` (inaccessible/404 to public visitors).
  - `README.md:380-410`: Grading-rubric tables (*"Built with React: `useEffect`, `useRef`, `createContext`..."*, *"PostgreSQL instead of MongoDB"*).
  - `README.md:174`: Claims *"Any other path redirects to `/`"*, whereas `web/src/App.tsx:32` renders `<NotFoundPage />` (`404` screen).
- **Fix:** Rewrite `README.md` for open-source adopters and hiring managers/engineers (keep `docs/poster/` untouched as required).

---

## 5. Decisions Needed First

Before any implementation starts, pick your answers on these four product calls:

1. **Practice mode (`/practice`):** Freeze as a secondary "Simulated Demo (Beta)" for now (skipping the NPC prompt/topic overhaul), or remove `/practice` outright? *(Recommended: freeze now, skip NPC tuning, remove or isolate behind a demo flag once Zoom/MCP is live.)*
2. **Azure retirement timing:** Is course grading completely done so we can remove `wake/`, `deploy/idle/`, `scripts/cloud.sh`, and Azure links in the very first cleanup branch?
3. **Storage target for local/self-host:** Keep **Postgres** (one lightweight container, keeps multi-user self-hosting + transactions + FTS identical between local and team server) or add **SQLite (`node:sqlite`)** so solo local users don't even need Docker? *(Recommended: keep just the single Postgres container—or optional SQLite—once the other 6 containers are dropped; dropping Mattermost/Gitea/Wiki/Mailpit/Radicale already removes 90% of the weight.)*
4. **Zoom / Meet / Teams first milestone:** Start with **Browser Companion Mode** (works for teams on Zoom/Meet immediately + Chrome tab-audio capture for Meet/Teams web in ~2 days), then add native macOS system-audio capture (`ScreenCaptureKit`) for desktop Zoom? *(Recommended: yes—proves the real-call UX fast before writing native OS audio glue.)*

---

## 6. Suggested Order to Tackle Them

Ordered so every branch is small, keeps `main` green, and unlocks real dogfooding as early as possible:

### Phase 1 — Quick Polish, Bug Fixes & Cloud Retirement *(Small PRs, immediate portfolio hygiene)*
1. **LLM fallback cooldown (`Small`):** Add a 60 s circuit-breaker cooldown in `server/src/services/llm.ts` (`withFallback`) so a slow SoClaaS smart model fails over once instead of stalling cards for 60–90+ s across Notetaker -> Verifier -> Draft.
2. **Join page flash + Email connector fixes (`Small`):** Hold `JoinPage.tsx` until `useMe()` settles; drop `@example.com` from `email.ts:331`; fix `runner.ts:47-57` (`plainReason`) so ambiguous timeouts don't claim *"Nothing was sent"* and make `email.ts` `messageId` deterministic per task.
3. **Retire Azure & reshape `README.md` (`Small`):** Once you deallocate Azure, `trash` `wake/`, `deploy/idle/`, `scripts/cloud.sh`; turn `deploy/cloud/` into generic `deploy/self-host/`; remove course rubric clutter, matriculation numbers, and broken `IT5007-2610` issue links from `README.md`; freeze/badge `/practice`.

### Phase 2 — Frictionless Local & Self-Hosted Onboarding *(Make `git clone && npm start` truly work)*
4. **1-Key BYOK LLM & optional embeddings (`Medium`):** Generalize `server/src/services/llm.ts` and `wingman/knowledge/gateway.ts` so a user supplies **one** OpenAI-compatible API key (OpenAI / Gemini / DeepSeek / Anthropic-proxy / Ollama, while preserving your Infisical `soclaas` setup), with FTS fallback when no embedding model is configured.
5. **Zero-setup local auth + self-host password/invite auth (`Medium`):** Fix the `auth: off` 404 dead-end (`server/src/app.ts:211`, `SignInPage.tsx`) by auto-signing in a local owner on loopback and adding non-Google auth for self-hosted team servers (keeping Google OAuth optional).

### Phase 3 — Real Tools via MCP & Dropping the Fake Company Stack *(Turn Kaki from demo into real workflow)*
6. **MCP integration for `kaki.action` and `kaki.wingman` (`Large`, split into 2 PRs):**
   - **6a:** MCP client + `mcp.json` workspace config + `fit.ts` dynamic tool matching + human-approved `tools/call` execution in `kaki.action`.
   - **6b:** On-demand MCP search tools in `kaki.wingman` + retiring the 5 fake Docker apps (Wiki.js, Gitea, Mattermost, Mailpit, Radicale) and `sample-nanyang-kopi` from default `npm start`.

### Phase 4 — Live Calls Beside Zoom, Meet & Teams *(Dogfoodable in real meetings)*
7. **BYOK STT + Team Companion Sidecar Mode (`Medium`):** Browser mic capture -> Whisper/OpenAI-compatible STT (with Azure Speech kept optional), muted room playback so teammates can run Kaki right beside a Zoom/Meet call with exact speaker attribution and cross-seat card dispatch, removing LiveKit from Companion Mode.
8. **Solo Computer-Audio Capture (`Large`, prototype first):** Start with Chrome tab-audio (`getDisplayMedia`) spike to test Wingman speed and laptop-speaker echo on real call audio, followed by native macOS `ScreenCaptureKit` helper for desktop Zoom/Teams calls when you're the only one using Kaki.
9. **Portfolio & GitHub Pin (`Small`):** Record a short clip of Kaki working on a real call with real GitHub/Slack/Calendar via MCP, pin `joshualumzy/kaki`, and add to your portfolio site.
