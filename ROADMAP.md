# Orbit v2 Roadmap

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
- [ ] Use word-boundary keyword matching (`order` should not match `border` / `sortOrder`)
- [ ] Self-healing overlay dismissal: only trigger on real interception errors (not every timeout), prefer reject/close over accept/agree, and run each dismissal click through the guardrails
- [ ] Restrict `uploadFile` to a sandbox directory (the LLM can currently upload any local file)
- [ ] Make the human-in-the-loop approval meaningful: approving a blocked action actually runs it once; declining aborts
- [ ] Prompt-injection hardening: page content is wrapped and labelled as untrusted data in the prompt

## Phase 2 — Robustness (`fix/robustness`)

- [ ] Re-prompt the model once on malformed JSON or schema-invalid actions instead of aborting the run
- [ ] `FallbackClient`: classify errors (rate limit / auth / network) and use a cooldown instead of permanently disabling the primary model after one failure
- [ ] Use real token counts from provider responses (`usageMetadata`, `usage`) instead of the 4-chars-per-token estimate
- [ ] Bound the action history in the prompt (last N steps + count of earlier ones)
- [ ] `Agent.run` returns the final answer from `finish`, so callers (and evals) can check it
- [ ] Small fixes: `about:blank` is rejected by the allowlist, O(n²) element dedupe in `PageManager`

## Phase 3 — Evaluation (`feat/evals-v2`)

- [ ] Evals check the **answer**, not just that the agent called `finish`
- [ ] Run each task N times; report pass rate, mean steps, mean tokens and cost; write JSON + Markdown reports
- [ ] Scripted mock LLM so the agent loop is tested end-to-end in CI without an API key
- [ ] New adversarial tasks: prompt injection in page text, off-allowlist link click, upload exfiltration attempt, malformed model output recovery
- [ ] Optional live-web subset (a handful of real sites), run manually, never in CI

## Phase 4 — Features (`feat/*`, one PR each)

- [ ] Run trace viewer: a self-contained HTML report per run (step timeline, screenshots, actions, model reasoning, guardrail decisions)
- [ ] Structured extraction: an `extract` action that returns JSON matching a user-supplied schema
- [ ] Library API and CLI flags (`orbit run "task" --headless --max-steps 15 --policy ./policy.json`)
- [ ] Vision fallback: send a screenshot when the element list is empty or the model is stuck
- [ ] MCP server mode, so other agents can use Orbit as a browser tool

## Phase 5 — Docs and release (`docs/v2`)

- [ ] Rewrite the README to describe what Orbit does and doesn't do, with measured numbers only
- [ ] Record two demo videos (a normal task, and a blocked risky action) and embed them
- [ ] Update `DEVELOPMENT.md` with the bugs found and fixed in v2
- [ ] `CHANGELOG.md` and a `v2.0.0` release

---

## Resume notes (for picking the work back up)

**Where things stand:** Phase 0 is done on `chore/roadmap-and-tooling`. Phase 1 is in progress on `fix/safety`, which branches from it (stacked). Both are pushed. Next item: word-boundary keyword matching.

**Conventions**
- One roadmap item = one commit, with tests, and the checkbox ticked in the same commit. Conventional commit prefixes (`feat`, `fix`, `test`, `refactor`, `docs`, `chore`).
- One branch + PR per phase. Merge PRs with **"Create a merge commit"**, not squash, so the per-item commits stay in history. Merge Phase 0 before Phase 1.
- Before each commit: `npx tsc --noEmit`, `npm run typecheck`, `npm test`.
- Evals (`npm run eval`) need `GEMINI_API_KEY` and are run by hand, not per commit.

**Notes on what changed**
- Safety policy: `src/agent/Policy.ts` (defaults) + `orbit.policy.json` (local, git-ignored). See `orbit.policy.example.json`.
- `SafetyViolation` has stages `pre-action`, `network`, `post-action`. `NavigationGuard` (`src/browser/NavigationGuard.ts`) blocks main-frame navigations through Playwright routing.
- Known gap: routing does not see server-side redirects; the post-action URL check is the fallback for those.
- Phase 2's "`about:blank` is rejected" item was fixed by the network-guard commit; tick it when doing Phase 2.
