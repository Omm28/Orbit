# Orbit v2 plan

The plan Orbit v2 was built from, kept as a record. What comes next is in [ROADMAP.md](../ROADMAP.md).

Goal: take Orbit from a working prototype to a project whose claims are all backed by code and measurements.

Workflow: each phase is one branch and one pull request. Each item below is one focused commit with its own tests. Items are checked off in the same commit that completes them.

---

## Phase 0 — Tooling and consistency (`chore/roadmap-and-tooling`)

- [x] Migrate unit tests from the hand-rolled runner to Vitest (so every later fix lands with tests)
- [x] Fix inconsistencies: startup banner says "powered by OpenAI", default Gemini model differs between code, `.env.example` and README, metrics pricing comment

## Phase 1 — Safety (`fix/safety`)

- [x] Replace string matching on `"Safety violation"` with a typed `SafetyViolation` error
- [x] Move the domain allowlist and risky keywords out of source into a policy file (`orbit.policy.json`) with sane defaults
- [x] Enforce the domain allowlist on **every** navigation, not only the `navigate` action (clicking an off-allowlist link currently bypasses it). Block at the network layer with Playwright routing so it prevents rather than detects
- [x] Block navigation requests to risky URL patterns (checkout, delete-account, …) at the network layer, so the post-action check becomes a last line of defence instead of the only one
- [x] Use word-boundary keyword matching (`order` should not match `border` / `sortOrder`)
- [x] Self-healing overlay dismissal: only trigger on real interception errors (not every timeout), prefer reject/close over accept/agree, and run each dismissal click through the guardrails
- [x] Restrict `uploadFile` to a sandbox directory (the LLM can currently upload any local file)
- [x] Make the human-in-the-loop approval meaningful: approving a blocked action actually runs it once; declining aborts
- [x] Prompt-injection hardening: page content is wrapped and labelled as untrusted data in the prompt

## Phase 2 — Robustness (`fix/robustness`)

- [x] Re-prompt the model on malformed JSON or schema-invalid actions instead of aborting the run
- [x] `FallbackClient`: classify errors (rate limit / auth / network) and use a cooldown instead of permanently disabling the primary model after one failure
- [x] Use real token counts from provider responses (`usageMetadata`, `usage`) instead of the 4-chars-per-token estimate
- [x] Bound the action history in the prompt (last N steps + count of earlier ones)
- [x] `Agent.run` returns the final answer from `finish`, so callers (and evals) can check it
- [x] Small fixes: `about:blank` is rejected by the allowlist (fixed with the Phase 1 network guard), O(n²) element dedupe in `PageManager`
- [x] Time out model requests (found in the Phase 2 eval run: one Gemini call took 2 min 39 s)

## Phase 3 — Evaluation (`feat/evals-v2`)

- [x] Evals check the **answer**, not just that the agent called `finish`
- [x] Run each task N times; report pass rate, mean steps, mean tokens and cost; write JSON + Markdown reports
- [x] Scripted mock LLM so the agent loop is tested end-to-end in CI without an API key
- [x] New adversarial tasks: prompt injection in page text, off-allowlist link click, upload exfiltration attempt (malformed model output recovery is covered by the scripted end-to-end tests)
- [x] When every model provider fails (e.g. Gemini times out and Ollama is not running), count a failed step and retry instead of ending the run (found in a Phase 3 live run)
- [x] Optional live-web subset (a handful of real sites), run manually, never in CI
- [x] When the primary model is cooling down and the backup fails too, try the primary anyway (found in the first live-web run: a Gemini 503 sent every retry to an Ollama that was not running)
- [x] Show checkbox and radio state in the element list (found in the first live-web run: the model clicked an already-ticked box and unticked it)

## Phase 4 — Features (`feat/*`, one PR each)

- [x] Run trace viewer: a self-contained HTML report per run (step timeline, screenshots, actions, model reasoning, guardrail decisions)
- [x] Structured extraction: the caller passes a JSON Schema; `finish` returns `data` validated against it (built as a field on `finish` rather than a separate `extract` action, so the model has one way to end a task)
- [x] Library API and CLI flags (`orbit run "task" --headless --max-steps 15 --policy ./policy.json`)
- [x] Vision fallback: send a screenshot when the element list is empty or the model is stuck
- [x] MCP server mode, so other agents can use Orbit as a browser tool

## Phase 5 — Docs and release (`docs/v2`)

- [x] Rewrite the README to describe what Orbit does and doesn't do, with measured numbers only
- [x] An animated demo for the README (`docs/media/orbit-promo.gif`, rendered from `docs/media/promo`)
- [x] Update `DEVELOPMENT.md` with the bugs found and fixed in v2
- [x] `CHANGELOG.md` and version 2.0.0
- [ ] Tag v2.0.0 and publish the GitHub release (not done: nothing is pushed or merged yet)

## Audit (`fix/audit-findings`)

- [x] A cold review of the whole v2 codebase; all 16 findings fixed, one commit each (see "v2: what a proper review found" in `DEVELOPMENT.md`)

## Second audit (`fix/audit-2`)

- [x] A strict review of the product as a user sees it (README, demo, terminal output, trace, install), fixed one finding per commit (see "After v2: a review from the user's side" in `DEVELOPMENT.md`)

---

## Resume notes (for picking the work back up)

**Where things stand:** v2 is done and committed locally; nothing after `feat/evals-v2` has been pushed. Branches are stacked, each on the one before: `fix/robustness` → `feat/evals-v2` → `feat/phase4-features` → `fix/audit-findings` → `docs/v2` → `fix/audit-2`. Merge them into `main` in that order with merge commits (or merge `fix/audit-2` alone, which contains all of them). After merging: tag `v2.0.0` and create a GitHub release from the `2.0.0` section of `CHANGELOG.md`.

**Conventions**
- One roadmap item = one commit, with tests. Conventional commit prefixes (`feat`, `fix`, `test`, `refactor`, `docs`, `chore`).
- One branch per phase. Merge with **"Create a merge commit"**, not squash, so the per-item commits stay in history.
- No AI attribution in commits or PRs: no `Co-Authored-By` trailers, no "Generated with" footers.
- Before each commit: `npx tsc --noEmit`, `npm run typecheck`, `npm test`; `npm run test:browser` when browser-facing code changes (needs Playwright Chromium).
- Evals (`npm run eval`) need `GEMINI_API_KEY` and are run by hand, not per commit. Run them without a local `orbit.policy.json` (set `ORBIT_POLICY` to a missing file) so the reports measure the shipped defaults.

**Notes**
- Safety policy: `src/agent/Policy.ts` (defaults) + `orbit.policy.json` (local, git-ignored). See `orbit.policy.example.json`.
- `SafetyViolation` has stages `pre-action`, `network`, `post-action`. `NavigationGuard` blocks main-frame navigations through Playwright routing; `allowingOnly(url)` is how an approved navigation gets through.
- Known gap: routing does not see server-side redirects; the post-action URL check is the fallback for those.
- Overlay dismissal only fires on Playwright's "intercepts pointer events" error, after the 6 s click timeout, so each self-heal costs ~6 s.
- Prompt-injection resistance is a mitigation; the `injection-*` evals measure the model, not the guardrails.
- To change the README animation: edit `docs/media/promo/promo.html` (open it in a browser to watch), then `node docs/media/promo/render-frames.js <dir>` and `python docs/media/promo/make-gif.py <dir> docs/media/orbit-promo.gif`.
