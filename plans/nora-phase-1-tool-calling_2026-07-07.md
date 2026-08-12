# Plan · Nora Phase 1 - Unified Sofia + Native Tool-Calling Orchestrator

## Brief

Nora's live demo runs an LLM orchestrator wrapped in roughly 600 lines of deterministic handlers that intercept requests before the model sees them, which is why it broke on off-script prompts at the hackathon booth. Phase 1 proves the replacement pattern end to end: one Sofia persona backed by one dataset, and a single orchestrator that uses native tool-calling for two tools instead of regex-matched JSON extraction.

## Stack

- Node 20 + Express (`nora-mobile/server.js`) - existing orchestrator host
- OpenAI SDK (`openai` npm package) - already present, supports native `tools` parameter
- Anthropic Claude Haiku 4.5 - sole target model for development and verification, key already in `luca/.env` (paid API, every /goal turn bills against it, cost approval applies)
- Python 3.11 + FastAPI (`luca/api.py`) - serves deterministic spending/goal data from CSV
- Sofia CSV dataset (`luca/data/*.csv`) - single source of truth for the unified persona

## Scope

**Functionality**

- One-off date-shift script that moves every timestamp in `luca/data/transactions.csv` and every date field in `goals.csv` forward by a single fixed offset, so the newest transaction lands ~1 day before today and all relative spacing is preserved
- Unified Sofia persona: CSV wins on identity and money (Sofia Mäkinen, Helsinki, DOB 1995-03-14, income derived from transactions, 5 real goals), age computed from DOB at load time rather than hardcoded
- Removal of the conflicting JSON Sofia identity (`U005` Sofia Nieminen, Turku, nurse, €2200/mo, "iPhone + travel fund") as a name collision, either by relabelling that profile as a distinct persona or dropping it from the selectable list
- New orchestrator path in `nora-mobile/server.js` that calls the model with a native `tools` array and dispatches on `message.tool_calls`, with no `extractJson` regex parsing in the loop
- Two tools registered with real JSON Schema parameter definitions: `goal_plan` and `expense_review`
- Both tools return card-shaped data that renders through the existing unchanged React card components
- Model and base URL read from env vars rather than hardcoded, so a later provider swap is a config change, with Claude as the only Phase 1 target

## Out of Scope

- Porting `trip_research`, `price_research`, `investment`, or `banking` to tools - Phase 2
- Deleting any existing deterministic handler, text-surgery function, or the `agent/` directory - Phase 3, and only after the replacing tool is verified
- Any change to React card components, `nora-components.jsx`, or `nora-screens.jsx`
- Showcase mode, `showcase-transcript.json`, and the `showcase_sofia` persona - left dormant and untouched
- Merging JSON transaction rows into the CSV ledger - schemas do not line up, rejected as redundant
- The other four synthetic personas (Emma and the rest) - Phase 1 is Sofia-only
- Prompt and tone tuning for Nora's voice - Phase 1 proves mechanism, not polish

## Constraints

- The existing `/api/nora/chat` demo path must keep working throughout, so the new orchestrator lands behind an env flag or a separate route rather than replacing the old one in place
- No new npm or Python dependencies
- Date-shift script runs exactly once, is committed to the repo, and is idempotent-safe by writing to new files or backing up originals before overwrite
- Sofia's identity facts appear in exactly one place in code, no duplicated literals across JS and Python
- Card JSON contracts stay byte-compatible with what the current React components already accept
- No secrets printed to logs or committed, `.env` stays untracked

## Definition of Done

Running the new orchestrator against the unified Sofia dataset, five specified test prompts each produce a correct native `tool_calls` dispatch with a rendered card and zero `extractJson` fallbacks, and no goal deadline or transaction date in `luca/data/` predates today.

## Acceptance Criteria

- `luca/data/transactions.csv` newest `timestamp` is within 2 days of today, and every `goals.csv` `deadline` for an `active` goal is in the future
- `luca/data/profile.csv` and any JS-side profile constant agree on name, city, and DOB for Sofia, verified by a check that reads both and compares
- Sofia's displayed age is computed from DOB at request time, not stored as an integer literal
- No selectable profile in the UI presents a second, different Sofia identity
- The orchestrator sends a `tools` array and reads `response.choices[0].message.tool_calls`, confirmed by the absence of any `extractJson` call in the new code path
- Prompt "find room in my spending" produces a `tool_calls` entry naming `expense_review` and a rendered `expense_review` card
- Prompt "help me save for a trip to Tokyo" produces a `tool_calls` entry naming `goal_plan` and a rendered `goal_plan` card
- Three off-script rephrasings of the two prompts above each still dispatch to the correct tool, proving routing is model-driven rather than regex-matched
- Model id and base URL are read from env vars, with no provider name hardcoded in the orchestrator call
- The pre-existing `/api/nora/chat` route still returns a valid response after all changes

## Verification

0. Pre-flight: confirm the Anthropic key loads from `luca/.env` and that a one-line `node -e` tool-calling smoke test against Claude returns `finish_reason: tool_calls`
1. Run the date-shift script, then re-run the two inspection commands used during the audit to print transaction date range and goal deadlines, confirming both are current
2. Start the stack with `.\start-demo.ps1`, confirm ports 3001 and 8000 respond on `/api/health` and `/health`
3. Send each of the five test prompts to the new orchestrator route, capturing for each: the raw `tool_calls` array, the tool name dispatched, and the resulting card `type`
4. Grep the new orchestrator code path for `extractJson` and confirm zero matches
5. Log the token count of one full request (system prompt + tool schemas + context blocks + history) to establish the Phase 2 context budget baseline
6. Send one request to the original `/api/nora/chat` route and confirm a non-error response

## Turn Budget

Stop after 45 turns, or sooner once the DoD condition holds.

## References

- `luca/data/profile.csv`, `goals.csv`, `transactions.csv` - Sofia ground truth, 623 transactions, 5 goals
- `nora-mobile/server.js:1270` - current `/api/nora/chat` orchestrator entry point
- `nora-mobile/server.js:891` - `SUBAGENTS` map, source of the two Phase 1 tool prompts
- `luca/api.py:145` - `/spending-summary` endpoint backing `expense_review`

## Risks / Open Questions

- All development now runs on the paid Anthropic API since the free Featherless testbed expired on 2026-07-07. Every /goal turn bills, so the 45-turn ceiling is a cost ceiling as well as a scope one
- The Aalto Gemma gateway is the only remaining free option, but whether it supports native `tools` at all is untested. If it does not, that retroactively explains why the current architecture used JSON-blob extraction, and it rules Gemma out as a fallback for this pattern rather than just making it slower
- The date-shift changes committed data files, so the original CSVs should be backed up or the shift committed as a reviewable diff before anything depends on the new values
- Whether the JSON Sofia profile is relabelled or removed is a judgment call left open, either satisfies the criteria
