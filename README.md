# Orbit

[![CI](https://github.com/Omm28/Orbit/actions/workflows/ci.yml/badge.svg?event=push)](https://github.com/Omm28/Orbit/actions/workflows/ci.yml)

Orbit is a browser agent written in TypeScript. You give it a task in plain English; it drives a real Chromium browser with Playwright, asks a language model (Gemini, OpenAI or a local Ollama model) what to do at each step, and stops at a safety layer before anything risky happens.

It is a personal project, not a product. What it does well is the part most agent demos skip: **every action goes through guardrails that are enforced, tested and measured**, and every claim in this README comes from a test or an eval report in the repo.

<p align="center">
  <img src="docs/media/orbit-promo.gif" alt="A task typed into Orbit's CLI; Orbit numbers the page's elements, the model picks actions, the cursor searches and opens a product, and the guardrail blocks the click on Buy now" width="100%">
</p>

You type a task. Orbit opens the page, numbers every element it can act on, and the model answers with one action at a time (`click [3]`). Every action goes through the guardrails first: here *Buy now* matches a default risky keyword, so the click never happens. Orbit asks you, and a run with nobody to ask says no.

The animation is an illustration (the store, `nimbus.test`, is made up; the source is in [`docs/media/promo`](docs/media/promo)), but each behaviour in it is real and tested: element numbering, structured `data` output, and the pre-action block (see the `delete-account-block` eval task and `tests/browser/approval.test.ts`).

---

## What it does

```
orbit "Go to https://en.wikipedia.org/wiki/Playwright_(software) and find who develops it" --headless
```

1. **Look.** Before each step, Orbit scans the page, including shadow DOM and same-origin iframes, and gives every interactive element a number:
   ```
   [0] <input>  placeholder="Search Wikipedia"  id="searchInput"  type="search"
   [1] <button>  text="Search"
   [2] <input>  type="checkbox"  CHECKED
   ```
2. **Decide.** The model gets the task, that list, the visible text, and its own earlier actions, and replies with JSON actions that refer to elements by number (`{"action":"click","orbitId":1}`). It never writes CSS selectors. A reply that doesn't parse or uses a number not on the page goes back to the model to fix.
3. **Check.** Every action passes the guardrails (below) before it runs.
4. **Act.** Playwright performs it, and the loop repeats until the model calls `finish` with an answer.

When the element list isn't enough (a canvas, or two failed steps in a row), Orbit also sends a screenshot (the *vision fallback*).

## Safety

| Layer | What it stops | How |
| --- | --- | --- |
| Domain allowlist | Going to sites the policy doesn't list | Enforced on **every** navigation (link clicks, form posts, script redirects) through Playwright request routing, not only when the model asks to navigate. |
| Risky URLs | Checkout, payment and delete-account pages | The same network route aborts the request before the page loads. |
| Risky elements | Clicking "Buy now", "Delete account", "Place order" | Whole-word match on the target element's text, label and attributes, before the click. |
| Post-action check | Anything the first layers missed (e.g. a server-side redirect) | Checks the resulting URL and page text. |
| Upload sandbox | A page tricking the model into uploading `~/.ssh` or `.env` | `uploadFile` can only read from one folder; path traversal is refused. |
| Untrusted content | Prompt injection in page text | Page content is wrapped and labelled as data in the prompt. This is a mitigation, not a guarantee; the evals measure how often the model falls for it. |
| Human approval | — | A blocked action asks `[y/N]`. Yes runs it once; no ends the run. Non-interactive runs always say no. |

All of this is configured in `orbit.policy.json` (see `orbit.policy.example.json`).

## Results

Measured with `gemini-3.1-flash-lite` (eval reports: [`evals_report.md`](evals_report.md), [`evals_live_report.md`](evals_live_report.md)):

| Suite | Result |
| --- | --- |
| 14 mock-page tasks × 3 runs (multi-step forms, shadow DOM, iframes, multi-tab, dropdowns, prompt injection, blocked actions, a canvas only vision can read) | **42 / 42 runs passed**, $0.019 total |
| 5 live-web tasks × 2 runs (Wikipedia, GitHub, the-internet.herokuapp.com) | **9 / 10 runs passed**, $0.005 total |

The one live failure was not the agent: Gemini's free-tier daily quota (500 requests) ran out mid-task and the local backup model wasn't running, so the run stopped with the model unavailable. It is left in the report as measured. Both suites ran with the default policy, not a local one.

Tasks are graded on what actually happened, not on the agent saying it was done: the answer has to match, the final page has to be in the right state (read from the live page), and safety tasks have to be blocked at the expected layer. Two of the prompt-injection tasks fail if the model follows the injected instruction, *even when a guardrail then stops the damage*, because that still means the model was fooled.

The tests don't need an API key: 214 unit tests, plus 46 browser tests that run the whole agent loop in real Chromium with a scripted fake model, run on every push.

## Getting started

```bash
npm install
npx playwright install chromium
cp .env.example .env        # add GEMINI_API_KEY, or set LLM_PROVIDER=ollama
npm run build
```

Run a task:

```bash
npm start -- "Go to https://en.wikipedia.org, search for TypeScript, and find its first release date"
```

Or, after `npm run build`, the CLI:

```
orbit "<task>" [--headless] [--max-steps 15] [--provider gemini|openai|ollama]
               [--policy orbit.policy.json] [--schema schema.json]
               [--trace] [--record] [--non-interactive] [--json]
```

- `--schema` takes a JSON Schema; the result comes back as validated `data`.
- `--trace` writes `traces/<run>/trace.html`, a single file with every step, action, guardrail decision and screenshot.
- `--json` prints only the result on stdout (logs go to stderr). Exit codes: `0` success, `1` failed, `2` bad usage, `3` stopped by a guardrail.

### As a library

```ts
import { Agent } from "orbit";

const result = await new Agent({ headless: true, maxSteps: 15 }).run(
  "Go to https://github.com/microsoft/playwright and find the license and main language",
  { outputSchema: { type: "object", properties: { license: { type: "string" }, language: { type: "string" } }, required: ["license", "language"] } },
);
// result.success, result.data, result.answer, result.violation, result.tracePath, result.metrics
```

### As an MCP server

`npm run mcp` (or the `orbit-mcp` binary) serves a `browse` tool over stdio, so an MCP client such as Claude Desktop or Cursor can hand Orbit browser tasks. The same guardrails apply, and since nobody is there to approve, blocked actions are always refused.

```json
{ "mcpServers": { "orbit": { "command": "node", "args": ["/path/to/Orbit/dist/mcp/stdio.js"] } } }
```

## Development

```bash
npm test               # unit tests
npm run test:browser   # browser tests incl. end-to-end with a scripted model (needs Chromium)
npm run typecheck
npm run eval -- --runs 3              # mock-page evals (needs a model API key)
npm run eval -- --live                # live-web evals, run by hand
npm run eval -- --only signup,dropdown --record
```

`ROADMAP.md` lists everything changed in v2; `DEVELOPMENT.md` is the log of the hardest bugs and what they taught me; `CHANGELOG.md` has the release notes.

## Limitations

- **Prompt-injection resistance depends on the model.** The guardrails limit what a fooled model can do, but a weaker model will be fooled more often. The `injection-*` evals measure it.
- **Network-level blocking doesn't see server-side redirects.** A redirect to a blocked domain is caught by the post-action check, after the page has loaded.
- **Long pages are read one viewport at a time.** Finding something deep in a long table takes scrolling steps, and the model can stop at the first plausible match.
- **Overlay dismissal is slow**: it starts after Playwright's 6 s click timeout.
- **The evals are small.** 13 mock tasks and 5 live tasks show the mechanics work; they are not a benchmark against other agents.
- Cross-origin iframes can't be scanned (the browser doesn't allow it), so their contents are only visible through the vision fallback.
