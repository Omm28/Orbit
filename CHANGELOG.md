# Changelog

## 2.0.0

v2 is a hardening release: most of it makes existing claims true (the safety layer, the evals, the fallback model) rather than adding features. [docs/v2-plan.md](docs/v2-plan.md) lists every item, and `DEVELOPMENT.md` explains the interesting ones.

### Safety
- Guardrails throw a typed `SafetyViolation` with a stage (`pre-action`, `network`, `post-action`) instead of being detected by string matching.
- The policy (allowed domains, risky keywords and URL patterns, upload folder) lives in `orbit.policy.json`, not in source.
- **The domain allowlist now applies to every navigation** (link clicks, form posts, script redirects), enforced at the network layer by Playwright routing. Before, it only applied to the `navigate` action.
- Risky URLs (checkout, delete-account, …) are blocked at the network layer too.
- Keywords match whole words (`order` no longer matches `border`).
- Overlay dismissal only runs on real click interception, prefers close/reject, and goes through the guardrails.
- `uploadFile` is confined to a sandbox folder.
- Approving a blocked click runs it once; approving a blocked navigation loads only that URL, with the guardrails still on for anything after it. Declining aborts; non-interactive mode, or a closed stdin, always declines.
- Navigations a page starts on its own are no longer blamed on the next action.
- Element numbers are cleared inside shadow roots and iframes too, and a bundle of actions stops if an element was re-numbered under it.
- The keyword check reads an element's `value` and `title` as well as its text; URLs are percent-decoded before matching.
- Checkpoint restores run behind the navigation guard.
- The post-action check reads the whole rendered page (shadow DOM and iframes included), after every action that can change the page.
- Page content is wrapped and labelled as untrusted in the prompt.

### Robustness
- Unusable model replies (bad JSON, schema errors, unknown `orbitId`) are sent back to the model to fix, instead of ending the run.
- The backup model takes over for a cooldown after rate limits and network errors, permanently only after an auth error, and the primary is retried if the backup also fails.
- Failed model requests are retried with backoff (`LLM_PROVIDER_RETRIES`), waiting at least as long as a rate limit asks. Requests time out (`LLM_TIMEOUT_MS`) and are aborted, not left running.
- Invalid numeric settings (`MAX_STEPS=abc`) stop with an error naming the variable instead of running with NaN.
- Prompts go to stderr, so `--json` output stays clean.
- Real token counts from provider responses; the prompt's action history is capped.
- The model sees whether checkboxes and radios are ticked.
- Each run has its own screenshot folder, so runs no longer overwrite each other's screenshots.

### Features
- `Agent.run` returns the answer from `finish`.
- **Structured output:** pass a JSON Schema and get validated `data` back.
- **Run traces:** a self-contained HTML (and JSON) report per run with every step, action, guardrail decision and screenshot.
- **CLI:** `orbit "task" --headless --max-steps 15 --policy p.json --schema s.json --trace --json`, with exit codes for success, failure, bad usage and a guardrail stop.
- **Library entry point** exporting `Agent`, policy helpers and types.
- **Vision fallback:** a screenshot goes to the model when the page has no usable elements or two steps in a row failed.
- **MCP server:** `npm run mcp` exposes a `browse` tool to other agents.

### Evaluation
- Tasks are graded on the answer and the final page state, not on whether the agent called `finish`.
- `--runs N` gives pass rates, mean steps, tokens and cost; reports are written as Markdown and JSON.
- New tasks: two prompt-injection pages, an off-allowlist link, and text drawn on a canvas (vision).
- An optional live-web subset (`--live`) runs on Wikipedia, GitHub and the-internet.herokuapp.com, by hand only.
- A scripted fake model runs the whole agent loop end to end in CI, with no API key.
- Unit tests moved to Vitest; browser tests run in CI with Playwright.

## 1.0.0

The first version: planner/executor loop with Gemini, OpenAI or Ollama, element snapshots across shadow DOM and iframes, multi-tab support, checkpoints, overlay dismissal, metrics and screen recording, and a 10-task eval suite on mock pages.
