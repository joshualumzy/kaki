# Kaki next steps

Plan saved 10 December 2026. Finish and validate PR #2 before starting Phase 4.

Current baseline: `feat/phase3-mcp-integration`, clean before this plan. [PR #2](https://github.com/joshualumzy/kaki/pull/2) is open and draft. Its recorded evidence says phases 1–3 are implemented and reviewed, but real MCP, one-key startup and end-to-end journeys remain unverified. [Issue #1](https://github.com/joshualumzy/kaki/issues/1) is the active checklist; `REVIEW-next-steps.md` holds the broader roadmap.

## Finish PR 2

1. **Restore a passing database baseline.** Reproduce the two reported failures with Postgres enabled. Check the account-deletion fixture against the required calendar UID and determine the intended restart behaviour of an ended meeting before changing its test or code. Run the affected tests after each fix.
2. **Check the remaining user-facing failure.** Reproduce the minutes-save failure from the latest issue comment. If it still leaves history waiting forever, show a clear recoverable error while keeping sensitive details in server logs. Check whether the older deferred comments still apply before scheduling more work.
3. **Prove local startup.** Use the documented slim stack, local owner sign-in and one real AI key. Confirm default startup needs no demo company services and no embedding key. Preserve existing credentials and data.
4. **Prove one real MCP service.** Connect GitHub to a test workspace; confirm search returns a usable source, then draft and edit a harmless action. Confirm no write happens before approval; after explicit authorization of the concrete action, approve it and verify the result in GitHub. Check connection failure gives a clear error and workspace access stays isolated. A mock passing is not evidence of live compatibility.
5. **Prove the meeting journey.** Run a two-seat meeting, including a phone through HTTPS: join, speak, receive a task, review its draft, end the meeting and reopen saved history. Rerun existing click-through journeys with installed Chrome in an isolated browser. Record failures as reproducible bugs.
6. **Finish justified cleanup and validation.** Simplify the workspace routes and MCP client where it reduces complexity; decide how remaining connectors display provider errors. Use the required worker workflow, focused regression tests and review for changes, including a different-model review for security, private-data or data-loss changes. Run typecheck, build and the full Postgres-enabled test suite once after the final changes.
7. **Prepare the merge handoff.** Update PR #2 with actual results and remaining limits. Mark ready only when the checks above pass. Present the final diff and evidence before requesting merge approval. Remove session scratch files via Trash and stop only processes started for this work.

## After PR 2 merges

8. **Build companion mode.** Start with a browser companion where each person uses their own mic; add speech-to-text on the user's key so Azure Speech is optional. Agree on the first usable journey before implementation.
9. **Explore solo audio capture.** Prototype Chrome tab audio and measure transcription, speaker attribution and echo on a real call before committing to native macOS capture.
10. **Record the portfolio demo.** Capture the proven real-call journey, then update the repository presentation and portfolio.

## Inputs needed when execution reaches them

- A usable AI key, the intended GitHub MCP server and credentials, and a safe test repository. Inspect existing configuration first without exposing secrets; obtain authorization before paid calls or an external write.
- A second seat or phone for the device check. Ask for per-task consent if controlling the user's signed-in Chrome or desktop becomes necessary.

## Execution checkpoint on 10 December

- Database baseline fixed in local commit `703e1e9`: both failures were stale tests. Production calendar fixtures and ended-meeting review expectations are now covered. No production behaviour changed for this step.
- A minutes failure-handling candidate was written by GLM 5.3, with API/UI regressions. It remains uncommitted and is not accepted. Codex GPT-6.1 Sol review timed out before findings; the Gemini 4 Carbon High fallback completed and rejected the candidate.
- Coordinator reproduced an acceptance gap in that implementation: when both `saveMinutes` and `markMinutesSaveFailed` reject during an outage, the helper returns without recording any failure; after recovery the row has neither minutes nor `minutesError`. Do not accept or commit this fix until history can report the failure without depending on a second successful database write. Preserve this repro in the fix round.
- Combined checks: typecheck and build passed. Full suite with `POSTGRES_URL` and `--maxWorkers=4`: 2707 passed, 4 skipped. An earlier unbounded run had widespread timeouts and stalled test processes; it is not passing evidence.
- Live GitHub MCP: Kaki's production client discovered 49 tools and searched issue #1. It created, read back and closed [temporary issue #3](https://github.com/joshualumzy/kaki/issues/3). This verifies the client against the real provider, not the app's approval UI or live model drafting.
- The user authorized existing free school AI credentials with paid fallback, and GitHub MCP testing in `joshualumzy/kaki`. Keep the sandbox; group setup questions before work and use scoped approvals when required. Signed-in desktop/browser control still needs per-task consent.
- Infisical login expired. The user was asked to run `infisical login --domain https://app.infisical.com`; live startup, paid fallback and Azure Speech tests await usable credentials. No model calls were made by the app checks. Live voice still needs Azure Speech until Phase 4; the current one-key claim refers to the LLM setup.
- Review triage: fix the confirmed outage-recovery failure; preserve scheduled/in-flight minutes during unload and shutdown; prevent superseded retries overwriting newer minutes; add actual Postgres coverage of the new state and align publish-route failure text. Access control and static browser error redaction passed review. The coordinator reproduced the outage gap and checked the disposal and sweep code supporting the lifecycle findings. Do not add a poll-limit heuristic as the root fix.
- Still pending: the minutes lifecycle redesign and fix round, credential-backed startup and meeting/phone journey, justified cleanup of large modules, and PR handoff. Nothing has been pushed or merged.

## Proposed minutes lifecycle change

Use one owner for the minutes archive lifecycle, covering scheduled generation, active writes, saved output and failure. It should keep pending output available during a database interruption, serialize writes per meeting and supersede old work when the meeting resets. Unloading or orderly shutdown must finish scheduled generation and await pending archive work before closing storage. History must distinguish an actual pending job from unavailable minutes; an ended row with no output and no live job after restart must return a safe terminal error, even if the original failure marker never reached Postgres. Persist failure state when possible, but do not require that write to display the error. Keep this separate from externally publishing minutes.

Acceptance for the single fix round: API/UI regressions for preparation, success, write-plus-marker failure followed by recovery, unavailable output after restart, early unload/shutdown, reset/superseded saves, and a later successful save clearing failure. Exercise Postgres reads/writes as well as the in-memory adapter; then run focused checks and final combined validation. Avoid adding another general review round without user approval.

Next action: obtain the user's decision on this cohesive lifecycle change, as required by their rule to stop patching when fixes start piling up. Then finish it in a fresh batch before the broader cleanup. Reusable evidence, review findings and the failing reproduction are saved in `.local-backup/pr2-20261210-session/`. The partial candidate remains in the working tree for inspection; it must not be merged as-is.
