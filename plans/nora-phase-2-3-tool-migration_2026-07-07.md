# Plan · Nora Phase 2+3 - Port Remaining Tools and Remove the Deterministic Layer

> Revised 2026-08-08 after Phase 1 landed. Changes are marked "Phase 1 finding" where they came from
> the implementation rather than the original audit.

## Brief

Phase 1 landed a working native tool-calling orchestrator at `/api/nora/chat-v2` with two tools against the unified Sofia dataset. Phase 2+3 extends that pattern to the four remaining sub-agents, closes the two response-shape gaps Phase 1 opened, removes the deterministic and text-surgery layer each tool replaces, and cuts the frontend over so the tool-calling path is the demo path.

## Stack

- Node 20 + Express (`nora-mobile/server.js`) - orchestrator, converted to tool-calling in Phase 1
- `openai` npm 4.104.0 - already installed, covers Claude through Anthropic's OpenAI-compatible endpoint, so no new dependency
- Anthropic Claude Haiku 4.5 - sole model, `ANTHROPIC_API_KEY` / `CLAUDE_BASE_URL` / `CLAUDE_MODEL` in `nora-mobile/.env` (paid API, every /goal turn bills, cost approval applies)
- Python 3.11 + FastAPI - two services: `luca/server.py` on 8001 (trip and price research), `luca/api.py` on 8000 (banking, investment, portfolio, market, profile)
- LangGraph - backs the banking interrupt and resume flow, unchanged by this work
- Sofia CSV dataset (`luca/data/*.csv`) - unified and date-shifted in Phase 1, treated as fixed here

## Scope

- `trip_research` tool wrapping `POST /research` on `luca/server.py`, with `destination`, `duration_days`, `travelers`, `month`, `origin` as tool parameters so the model fills them directly and the separate `extractTripParams` LLM call disappears (Phase 1 finding: tool arguments replace the extraction step, not just the dispatch step)
- `price_research` tool wrapping `POST /price-research`, with `item`, `category`, `region` as tool parameters, replacing `extractPriceParams` the same way
- `investment` tool replacing the regex ladder in `runInvestment`, exposing portfolio summary, market snapshot, and ETF overview through a `view` parameter plus optional `ticker`, rather than branch conditions
- `banking` tool preserving the existing interrupt contract: propose action, return `banking_confirm` card, resume via `/api/nora/confirm`, handling confirm, cancel, and chained-confirmation paths
- Restore `suggestedReplies` and `memoryUpdates` to the chat-v2 response (Phase 1 finding: the old route derived both from the `{invoke}` JSON blob, and chat-v2 currently returns hardcoded empty arrays, so suggestion chips and memory writes are silently dead on the new path)
- Plumb `sessionState` and `threadId` through the chat-v2 request body (Phase 1 finding: chat-v2 accepts only `messages`, `memory`, `demoMode`, `profileId`, and banking cannot work without `threadId`)
- Decide and apply one behavior for ambiguous input (Phase 1 finding: Claude asks a clarifying question instead of emitting card JSON when key facts are missing, which is defensible product behavior but means a vague prompt returns no card)
- Removal of each deterministic handler only after the tool replacing it passes verification, following the migration table in References
- Removal of the five text-surgery functions that rewrite model output after generation
- Frontend cutover: point `nora-screens.jsx:28` at `/api/nora/chat-v2`, leaving the card rendering components themselves unchanged
- `agent/` directory marked inert with a README note stating it is reference-only and not runtime, without deleting its contents

## Out of Scope

- Any change to card rendering logic in `nora-components.jsx`, or to card components in `nora-screens.jsx` beyond the single fetch URL
- Showcase mode, `showcase-transcript.json`, and the `showcase_sofia` persona, which stay dormant and untouched
- The other four synthetic personas beyond Sofia
- Adding new capabilities, cards, or sub-agents that do not already exist
- Nora voice and tone tuning, even if removing text surgery changes how replies read
- Re-architecting either Python service or the LangGraph graph itself
- Deleting the `agent/` directory contents, the old `/api/nora/chat` route, or any Python code
- Replacing `extractJson` inside the sub-agent card-content calls, which is a separate concern from the routing blob this migration targets

## Constraints

- No deterministic handler is deleted until the tool that replaces it has passed its own verification step in the same run
- Banking's confirm and cancel round-trips must both work before any banking-related handler is touched
- The frontend cutover happens only after all six tools verify, and the old route stays in the codebase as a rollback target even though it cannot currently be exercised
- No new npm or Python dependencies
- Tool schemas follow the Phase 1 `ORCHESTRATOR_TOOLS` registration pattern rather than introducing a second convention
- Sub-agent calls use the `runSubAgent(name, conversation, memory, customerContext, { llmClient, model })` options signature established in Phase 1
- No regex intent-matching or `extractJson` parsing in the chat-v2 routing path when the run completes
- No secrets printed to logs or committed

## Definition of Done

All six tools dispatch through native `tool_calls` across a 15-prompt test set including banking confirm and cancel round-trips, chat-v2 returns non-empty `suggestedReplies` and `memoryUpdates`, the frontend calls chat-v2, and every handler and text-surgery function in the migration table is absent from the codebase.

## Acceptance Criteria

- `trip_research`, `price_research`, `investment`, and `banking` each appear in `ORCHESTRATOR_TOOLS` with a populated JSON Schema `properties` block, not an empty one
- `trip_research` and `price_research` receive their arguments from the model's `tool_calls` payload, with no separate extraction LLM call remaining
- Each of the four new tools dispatches correctly for its primary prompt and two off-script rephrasings, twelve dispatches total, using data-bearing prompts so an ambiguous-input clarifying question is not mistaken for a routing failure
- Banking propose-then-confirm completes end to end: tool call, `banking_confirm` card, `/api/nora/confirm` resumes the graph, final result message returned
- Banking cancel path returns a cancellation result without leaving the graph suspended
- A chained banking confirmation returns a second confirm card rather than erroring
- `runInvestment` contains no regex branch conditions, and portfolio, market snapshot, and ETF overview are each reachable through the `view` parameter
- A chat-v2 response to a goal-shaped prompt contains at least one `suggestedReplies` entry and at least one `memoryUpdates` entry
- A chat-v2 request carrying `sessionState.threadId` round-trips that id to Luca and back through a banking confirmation
- `nora-screens.jsx` fetches `/api/nora/chat-v2`, and a browser session completes a spending review and a goal plan end to end
- Every handler and text-surgery function in the migration table is absent, verified by grep on the function names
- `agent/README.md` states the directory is reference-only and not runtime

## Verification

0. Pre-flight: confirm the Anthropic key loads, both Python services respond on `/health`, and Phase 1's two tools still dispatch correctly as a regression check before adding more
1. Start the stack with `.\start-demo.ps1`, confirm ports 3001, 8000, and 8001 all respond
2. After each tool is ported, send its primary prompt plus two rephrasings, capturing the `tool_calls` array with its arguments and the resulting card type, and only then delete that tool's handler from the migration table
3. For banking specifically, run three separate flows and capture the full request and response chain for each: confirm, cancel, and chained double-confirmation
4. Assert `suggestedReplies.length > 0` and `memoryUpdates.length > 0` on a chat-v2 response before treating that work as done
5. After each handler deletion, re-send the full prompt set accumulated so far and confirm no regressions
6. Grep the codebase for every function name in the migration table plus `extractJson` in the chat-v2 routing path, confirming zero matches
7. Log the token count of one full request with all six tool schemas loaded and compare against the Phase 1 baseline of 4,422 prompt tokens
8. After the frontend cutover, load the UI in a browser and complete one spending review and one goal plan, confirming cards render and suggestion chips appear

## Turn Budget

Stop after 95 turns, or sooner once the DoD condition holds.

## References

Migration table, handler to replacing tool:

| Deterministic handler (`nora-mobile/server.js`) | Replaced by | Delete in |
|---|---|---|
| `isStarterPlanRequest`, `buildStarterPlanFromExpenseReview` | `goal_plan` tool, built in Phase 1 | Phase 3 |
| `runInvestment` regex ladder | `investment` tool | Phase 3 |
| `deterministicPlanningFollowup` | orchestrator handles in-context | Phase 3 |
| `deterministicDeferralFollowup` | orchestrator handles in-context | Phase 3 |
| `deterministicCapabilitiesReply` | orchestrator answers directly | Phase 3 |
| `normalizeExpenseAmountMentions` | nothing, trusted model output | Phase 3 |
| `formatNoraParagraphs` | nothing, trusted model output | Phase 3 |
| `addInvestmentBridgeMention` | nothing, trusted model output | Phase 3 |
| `cleanInvestmentFallbackText` | nothing, trusted model output | Phase 3 |
| `ensureCardMentions` | nothing, trusted model output | Phase 3 |

Phase 1 artifacts this plan builds on (line numbers as of 2026-08-08):

- `nora-mobile/server.js:971` - `ORCHESTRATOR_TOOLS`, the schema array to extend
- `nora-mobile/server.js:990` - `runToolCallingOrchestrator`, the dispatch loop
- `nora-mobile/server.js:1601` - `/api/nora/chat-v2` route, where `sessionState` must be added
- `nora-mobile/server.js:1254` - `runInvestment`, the regex ladder to remove
- `nora-mobile/server.js:1394` - old `/api/nora/chat`, kept as rollback target
- `nora-mobile/server.js:1722` - `/api/nora/confirm`, the banking resume endpoint that must keep working
- `nora-mobile/public/nora-screens.jsx:28` - the frontend fetch to cut over
- `luca/main.py:61` - `banking_next`, the LangGraph routing that produces the interrupt
- `luca/scripts/shift_demo_dates.py` - Phase 1 date shift, already run, do not re-run
- `plans/nora-phase-1-tool-calling_2026-07-07.md` - the pattern this plan extends

## Risks / Open Questions

- Banking is the highest-risk port. It is the only tool with cross-service suspended state, and its failure mode is a graph that silently does not resume, which is hard to diagnose from a transcript. Run the banking step supervised rather than unattended
- The `AALTO_API_KEY` currently returns 401 when called directly, so the old `/api/nora/chat` route cannot be exercised (Phase 1 finding). This removes the working fallback the original plan assumed: if chat-v2 regresses, there is no second path to demo from. Treat the frontend cutover as the point of no return and verify thoroughly before it
- Restoring `suggestedReplies` and `memoryUpdates` needs a design decision, not just wiring. Options are additional tools the model can call, a structured section in the model's text response, or a second lightweight call. Prefer whichever keeps the single-loop shape rather than reintroducing a JSON blob
- The ambiguous-input behavior is a genuine product judgment call. Embracing the clarifying question is more adaptive and matches the concept doc, but makes card appearance non-deterministic for a given prompt. Tightening the sub-agent prompt to commit with stated defaults is more demo-predictable but less honest. Decide deliberately and record which was chosen
- Removing the five text-surgery functions is the real test of the Claude plus tool-calling bet. If output quality visibly drops without them, that is a finding worth recording rather than reflexively restoring the patches
- Context budget is no longer a significant risk. The Phase 1 baseline measured 4,422 prompt tokens with two tools, so four more tool schemas leave ample headroom
- Showcase mode is a client-side static replay and should be unaffected by server-side deletions, but check this once before the deletions rather than assuming it
