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

Next action: reproduce the two database failures. This planning task has not started services, called AI providers, changed GitHub, or run implementation checks.
