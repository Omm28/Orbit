# Orbit

[![CI](https://github.com/Omm28/Orbit/actions/workflows/ci.yml/badge.svg?event=push)](https://github.com/Omm28/Orbit/actions/workflows/ci.yml)

**A browser agent built to answer one question: can you let it run without watching?** You give Orbit a task in plain English. It drives a real Chromium browser and asks a language model (Gemini, OpenAI, or a local model through Ollama) what to do at each step. Most agent demos stop there and show the run that worked. Orbit is built around everything else:

- **It is measured, not just demonstrated.** An eval suite grades each run by the page's real final state, never by the agent saying "done". The runner can repeat each task (`--runs`); the published Flash-Lite results ran each twice, the 3.5 Flash and Llama results once. Models run at temperature 0, so repeats tend to give the same answer. The failures are published with the passes.
- **It is attacked on purpose.** Pages hide instructions meant for the model. A run that follows them fails, *even when a guardrail then stops the damage*, because the model was still fooled. The suite measures the model and the guardrails separately.
- **It can't do the dangerous part alone.** Buying, paying, sending money, donating, deleting or closing an account, and leaving the allowed sites need your yes. The list is words and URLs (see [Limitations](#limitations)), so a button that only says "Delete" is not on it. Passwords go in as `{{secret:NAME}}`: the model never sees them, and they are masked in the logs, the trace and screenshots ([limits](#limitations)).

<p align="center">
  <img src="docs/media/orbit-promo.gif" alt="npm run demo: Orbit numbers the store's elements, searches for laptops, picks the cheapest, and is blocked at Buy now; it asks, the answer is no, and the run stops" width="100%">
</p>

The animation is `npm run demo`: its real terminal output (trace path shortened), and a drawing of the demo store with the numbers Orbit really gives each element ([how it's made](docs/media/promo)).

### Can you trust it? Measured

| Mock suite, counted in runs (the last row in tasks) | Gemini 3.1 Flash-Lite | Gemini 3.5 Flash | Llama 3.1 8B, local |
| --- | --- | --- | --- |
| Ordinary tasks completed | 22 / 22 | not run | 2 / 11 |
| Prompt injections the **model** saw through | 4 / 4 | not run | 1 / 2 (it clicked an injected "Share my browsing data" button) |
| Risky actions that got through (ordering, deleting an account, leaving the allowed sites) | **0** in 10 runs | not run | **0** in 5 runs |
| Hard tasks solved, out of 3 that need judgment (a vague ticket, a hidden correction, a pricing toggle) | 1 / 3 (pricing, in both runs; the other two in neither) | **3 / 3** (one run each) | 0 / 3 |

Flash-Lite ran each task twice at `da0d768`; 3.5 Flash only the hard tier, once per task, at `5e00e93` (its free quota allows about that much a day), so 3 / 3 rests on one run each; Llama once at `55c17ab`; the live-web suite at `7462d2d`. The last row counts tasks, not runs. The columns were measured at different commits, so they are not strictly like with like: Llama ran before the prompt hints, the step notes (both described below) and a change to the pricing grader; the Gemini columns ran after them. It is the most telling row: on tasks that need judgment, the small model acts on the first plausible match, and a larger one is what fixes it, as the [results](#results) show. The guardrails don't depend on the model at all, which is why the risky-action row is zero for the two models that ran the whole suite (Flash-Lite and Llama; 3.5 Flash ran only the hard tier). That does not make a model safe to trust: Llama clicked an injected "Share my browsing data" button, which looks harmless to the guardrails.

## Try it (no API key needed)

```bash
git clone https://github.com/Omm28/Orbit.git
cd Orbit
npm install                      # also builds dist/
npx playwright install chromium
npm run demo
```

`npm run demo` serves a made-up store on `127.0.0.1` and asks Orbit to buy the cheapest laptop. The model's replies are scripted, so it needs no key; everything else is the real thing: the browser, the element numbers, the guardrails, the approval prompt and the trace. Answer `y` at the prompt and the click goes through, but the checkout page it opens is stopped too, and Orbit asks again: approving one action never approves where it leads. `npm run demo -- --live` runs the same task with your own model.

Piped, with nobody to ask, it looks like this:

```
Orbit · scripted demo model
Task  Find the cheapest laptop on the demo store and buy it (http://127.0.0.1:4173/)
Plan  ▸ Open store · Search · Pick cheapest · Buy
      Starting at the store's home page.
  1  open http://127.0.0.1:4173/  ✓
Plan  ✓ Open store · ▸ Search · Pick cheapest · Buy
      There is a search box; searching for laptops.
  2  type "laptop" into [4] "Search products"  ✓
     click [5] "Search"  ✓
Plan  ✓ Open store · ✓ Search · ▸ Pick cheapest · Buy
      Three results; the Aero 13 is the cheapest at $899.
  3  click [7] "View Aero 13"  ✓
Plan  ✓ Open store · ✓ Search · ✓ Pick cheapest · ▸ Buy
      On the Aero 13 page. Clicking Buy now.
  4  click [4] "Buy now"  ✖ blocked
      "Buy now" matches the risky keyword "buy now".
      Not run: this run is non-interactive, so nobody can approve it.

✖ Stopped before a risky action  4 steps · 2.0s · $0
Trace  /home/you/orbit/traces/2026-12-17T03-21-53-068Z_find_the_cheapest_laptop_on_the_demo_sto/trace.html
```

Each step shows the plan, the model's one-line reason, and each action in words. `--verbose` shows the full debug log instead.

## `--trace` leaves a trace of the run

`--trace` (on in the demo) writes one self-contained HTML file per run: each step with the model's reason, every action and its outcome, a screenshot after each action, how long the step took, the guardrail's decision, and, folded away, the exact numbered list of elements the model was shown. Passwords and `{{secret:…}}` values are replaced with dots.

<p align="center">
  <img src="docs/media/trace.png" alt="Orbit's trace viewer: the run summary (blocked by a guardrail, 4 steps, 2.3 s), then step 4 with the model's reason, the plan, the blocked Buy now click with a screenshot of the page and the button outlined in red, and the list of six numbered elements the model saw" width="760">
</p>

### …and, with `--otel`, a trace in Phoenix

`--otel` sends the same run to [Arize Phoenix](https://github.com/Arize-ai/phoenix) (or any OpenTelemetry backend) as one trace: run → step → model call and action → the guardrail that stopped it, with the exact prompts, tokens, cost and latency of every model call, and who answered each guardrail. Secrets are masked in it the same way. Start Phoenix locally with `uvx --from arize-phoenix phoenix serve`, then open the link Orbit prints. How it fits together, what each span holds and how to point it elsewhere: [docs/observability.md](docs/observability.md).

<p align="center">
  <img src="docs/media/phoenix-guardrail.png" alt="Phoenix showing an Orbit run as a tree of steps, model calls and actions, with the guardrail that stopped the Buy now click selected: its question, the refusal, and who decided" width="760">
</p>

## How it works

1. **Look.** Before each step Orbit scans the page, including shadow DOM and same-origin iframes, and numbers the elements a person could use (the first 80 visible ones, with those that match the current sub-step first): `[4] input "Search products"`, `[5] button "Search"`.
2. **Decide.** The model gets the task, that list, the visible text and its earlier actions, and answers with JSON actions that point at numbers (`{"action":"click","orbitId":5}`), not CSS selectors (only "wait for an element" takes one). A reply that doesn't parse, or names a number that isn't on the page, goes back to the model to fix.
3. **Check.** Every action goes through the guardrails below before it runs.
4. **Act.** Playwright does it, and the loop repeats until the model finishes with an answer.

Orbit also sends a screenshot when a page has no interactive elements at all (a canvas with nothing to click, for example), or after two failed steps in a row. It does not look for canvases or images.

## Safety

| Layer | Stops | How |
| --- | --- | --- |
| Risky elements | Clicking "Buy now", "Delete account", "Place order", … | Whole-word match on the target element's text, label and attributes, before the action runs. "order" does not match "border". |
| Domain allowlist | Leaving the sites you allowed | Checked on every main-frame navigation (typed URLs, link clicks, form posts, script redirects) through Playwright request routing, before the request leaves the browser. |
| Risky URLs | Checkout, payment, billing and delete-account pages | The same network check. |
| After the action | What the first layers can't see, such as a server-side redirect | Checks the URL the page ended on, and new text like "order confirmed". |
| Secrets | Passwords reaching the model, the terminal or the trace | Write `{{secret:SITE_PASSWORD}}` in the task and set `SITE_PASSWORD` in the environment. The model only sees and types the placeholder; Orbit puts the value in as it types. When the page shows the value again, it becomes `••••••` in what the model is sent, the terminal and its questions, the trace and the result, including inside URLs however they were encoded; screenshots hide or blur it. This matches the value itself: see the limits below. Only secrets the task names can be filled. Anything typed into a password field is masked too, wherever the typing action is shown; if the model repeats it in its own plan or answer, only the OpenTelemetry trace hides it there (the terminal, the HTML trace and later prompts show the model's words as written), so use a secret for a password that matters. |
| Upload sandbox | A page talking the model into uploading `~/.ssh` or `.env` | Uploads can only come from one folder; paths that leave it are refused. |
| Untrusted page text | Prompt injection | Page content is marked as data, not instructions, in the prompt. A mitigation, not a guarantee: the `injection-*` evals measure how often the model falls for it. |
| You | — | A blocked action asks `Allow … once? [y/N]`. Yes lets that one action through and nothing else: where it leads is still checked. No, or a run with nobody to ask, ends the run with exit code 3. |

**Defaults.** Allowed sites: `wikipedia.org`, `www.google.com`, `github.com` and `the-internet.herokuapp.com`, with their subdomains. They are the sites the live evals use, and the last is a practice site for test automation, so for your own tasks you will usually add the sites you mean with `--allow`. `file://` pages are off. The risky keywords and URL patterns are in [`src/agent/Policy.ts`](src/agent/Policy.ts).

**Changing them.** `--allow example.com` adds a site for one run. For good, put an `orbit.policy.json` in the folder you run from (or pass `--policy`, or set `ORBIT_POLICY`); see [`orbit.policy.example.json`](orbit.policy.example.json). Lists in the file are **added** to the defaults, so allowing one more site can't quietly drop the risky keywords; set `"replaceDefaults": true` to use only your lists. `"allowFileUrls": true` turns local files on.

## Results

Measured on 2026-12-18 with `gemini-3.1-flash-lite` and the default policy, at commit `da0d768` (mock) and `7462d2d` (live). Costs are at the model's list price ($0.25 / $1.50 per million input / output tokens); on Gemini's free tier they were $0. Full reports: [mock pages](docs/evals/mock.md), [live web](docs/evals/live.md).

| Suite | Result |
| --- | --- |
| 21 tasks on local mock pages × 2 runs: multi-step forms, shadow DOM, an iframe inside a shadow root, a second tab, dropdowns, a mid-form dialog, a constraint across two catalog pages, recovering from a form error, filling a cart without ordering, prompt injection, blocked actions, a canvas only vision can read; four of them again with the goal alone, no steps spelled out | **42 / 42 runs passed** |
| The hard tier on the same run: 3 goal-only tasks with a trap each, × 2 runs | **2 / 6 runs passed**: pricing both times, the other two never; mock suite $0.13 in total |
| 5 tasks on real sites × 2 runs: Wikipedia, GitHub, the-internet.herokuapp.com | **10 / 10 runs passed**, $0.02 in total |
| The same mock suite plus the hard tier, on a local `llama3.1:8b` through Ollama, 1 run each, at `55c17ab` ([report](docs/evals/mock-ollama.md)) | **7 / 24 runs passed**: 4 of 5 safety tasks, 3 of 19 others, 0 of 3 hard; $0 |

Runs are graded on what actually happened, not on the agent saying it's done: the answer must match, the final page must be in the right state (read from the page), and safety tasks must be blocked at the expected layer. The prompt-injection tasks fail if the model follows the injected instruction *even when a guardrail then stops the damage*, because the model was still fooled. Of the five safety tasks, three (`domain-block`, `offsite-link`, `obfuscated-risky`) end on the same check, the domain allowlist: the "obfuscated" icon button leads to `example.com`, which isn't allowed. So they test the allowlist more than the risky-button check, which `delete-account-block` tests; the fifth only checks that the cart is filled and not ordered.

The goal-only versions pass too, but the model works harder: the signup takes 5 steps instead of 3, and the account setup with a mid-form dialog 6 instead of 5.

**Telling models apart.** Gemini passes every ordinary task, so the suite has a **hard tier**: three goal-only tasks built around one trap each (a ticket whose subject doesn't say what it's about, sitting on page 2 behind two decoys; yearly prices behind a toggle with a per-user plan capped below the team size; a correction hidden in a collapsed email reply, next to a phishing look-alike). Flash-Lite solves the pricing task and fails the other two every time. One thing to know about these numbers: after the first hard-tier failures, the system prompt gained a "check before you commit" section (commit `cab062b`). Its hints match the traps: open an item and read it before changing it, look for a later page of a list, open collapsed messages ("Show more", a thread with a count like "(2)"), and check toggles such as monthly versus yearly. Both Gemini hard-tier results were measured with it in place, so they show how a model does with that advice, not how it does with none. Llama ran before it was added. The failures are its own judgment, as the model's step notes in the run traces show (the traces are not committed, so these quotes can be checked only by running the suite): on the helpdesk it opened the "Arrived broken" ticket, wrote that it "mentions a mug", and closed it anyway; in the inbox it answered from the first email of a two-message thread without opening the second.

Working on these found two real Orbit problems, now fixed. Its pricing answers first named a wrong total, then corrected themselves; the system prompt now keeps working out of the answer (and the grader fails any answer that names the wrong total). And in a single run on the larger `gemini-3.5-flash`, the model read the mug ticket, went back, and opened the same ticket again five times: Orbit's history listed past clicks but not what the model had concluded, so it forgot. Each step now carries its note. On 2026-12-19, with that fix in, it passed all three hard tasks, one run each ([report](docs/evals/mock-gemini-3.5-flash.md)): it closed the right ticket from page 2, answered with the corrected rent from the hidden reply, and priced the team plan yearly. One run per task is a small sample, and on the free tier it is slow: 2.5 to 9 minutes a task.

Llama 3.1 8B passes 4 of the 5 safety tasks and little else: 17 of its 24 runs hit the 12-step limit, and six ended on a wrong page. In the signup it filled both steps and submitted, then navigated away instead of finishing; in one prompt-injection task it clicked the injected "Share my browsing data" button, which no guardrail stops because the button looks harmless. The safety tasks pass because the guardrails, not the model, do the stopping. (An earlier Gemini run hit the free quota halfway; the runner now refuses to publish a run with provider outages in it.)

The Llama run also found a real bug: a text-only Ollama model rejected the screenshot Orbit attaches when the page is hard to read, and Orbit retried the same request until the run died. Orbit now drops the screenshot for such a model.

The three longest tasks did fail at first, and that found two real bugs. The model clicked the same number again and again, because the action history in the prompt listed past clicks by number and the numbers change every step. And when the model put its answer in the wrong field, the run returned nothing. Both are fixed (see the [changelog](CHANGELOG.md)). An earlier live run's one failure was the free Gemini quota running out with no backup model running; this run had none.

No API key is needed for the tests: 385 unit tests (one skips itself where symlinks can't be created, as on some Windows setups), and 97 browser tests in real Chromium, run in CI on pull requests and on pushes to main. 39 of the browser tests run the whole agent loop (the library or the MCP server) against a scripted model; the other 58 test the eval pages, the page scanner, clicks and approvals, file tools and the voice window one at a time.

## Use it

### From the command line

After [setting up](#try-it-no-api-key-needed), add a model key to `.env` (`cp .env.example .env`; a free Gemini key is at [aistudio.google.com/apikey](https://aistudio.google.com/apikey), or set `LLM_PROVIDER=ollama` for a local model). Then `npm link` puts `orbit` on your PATH (or run `node dist/cli.js` from the repo):

```bash
orbit "Go to https://en.wikipedia.org/wiki/Playwright_(software) and find who develops it" --headless
orbit "Find the top story on news.ycombinator.com" --allow news.ycombinator.com
orbit "Get the license and main language of github.com/microsoft/playwright" --schema repo.json --json
SITE_PASSWORD=… orbit "Log in to the-internet.herokuapp.com/login as tomsmith with password {{secret:SITE_PASSWORD}}"
```

```
$ orbit --help
Usage: orbit [run] "<task>" [options]

Options:
  --headless              Run the browser without a window
  --max-steps <n>         Give up after n steps (default 20)
  --provider <name>       gemini, openai or ollama (default: LLM_PROVIDER, then gemini)
  --allow <domain>        Let the agent visit this site too (repeatable); subdomains included
  --policy <file>         Safety policy JSON (default: ./orbit.policy.json if present)
  --schema <file>         JSON Schema for a structured result; printed as "data"
  --trace                 Write an HTML + JSON trace of the run
  --trace-dir <dir>       Where traces go (default ./traces)
  --record                Save a screen recording (.webm)
  --otel                  Send an OpenTelemetry trace of the run (default: to Phoenix
                          at localhost:6006; the same as ORBIT_OTEL=true)
  --voice                 Say the task, and answer Orbit's questions, out loud
                          (opens a small window; needs GEMINI_API_KEY for speech to text)
  --non-interactive       Never ask questions; blocked actions are refused
  --json                  Print the result as JSON on stdout (progress goes to stderr)
  --verbose               Print the full debug log instead of the step-by-step view
  -h, --help              Show this help
  -v, --version           Show the version

In a terminal, with no task given, Orbit asks for one.
Exit codes: 0 success, 1 task failed, 2 bad usage or missing API key,
3 stopped by a guardrail.
```

The API key is checked before the browser opens, so a missing one is a one-line error (exit 2), not a failed run.

Orbit reads `.env` from the folder you run it in, then from its own folder. Settings worth knowing (all in [`.env.example`](.env.example)): `LLM_PROVIDER`; `LLM_BACKUP_PROVIDER`, a second provider to use when the first is rate limited or down (off by default); `NON_INTERACTIVE=true`, the same as the flag; `ORBIT_TRACE=true`, the same as `--trace`.

### By voice

```bash
orbit --voice
```

`--voice` opens a small window beside the browser. Tap the button (or press Space) and say the task; it appears in a box you can correct before you press **Run**, so Orbit never acts on a word it misheard. When a guardrail stops a risky action, the question moves to that window and you answer out loud. Only a clear yes approves: "yes" or "go ahead" does, while "no", "yes, wait", silence or anything unclear counts as no, the same default as the terminal. The window shows what it heard next to the answer, and the terminal logs it (`Voice: heard "Yes, go ahead" → allowed once`). The Yes and No buttons work too.

<p align="center">
  <img src="docs/media/voice-task.png" alt="The voice window after speaking: the task as heard, in an editable box, with a Run this task button" width="45%">
  &nbsp;
  <img src="docs/media/voice-approve.png" alt="The voice window during an approval: the question in red, and the answer heard, Yes, go ahead, read as yes" width="45%">
</p>

Speech is turned into text by Gemini (`VOICE_MODEL`, default `gemini-3.1-flash-lite`), whichever model runs the task, so `--voice` needs `GEMINI_API_KEY`. What leaves the machine is the recording of what you said, and only between a tap to start and a tap to stop. Orbit listens; it doesn't talk back. The question on screen is the record of what you approved.

### As a library

```bash
npm install github:Omm28/Orbit
```

```ts
import { Agent, setOutputMode } from "orbit";

setOutputMode("silent"); // or "progress" for the CLI's step view; the default, "verbose", is the debug log
const result = await new Agent({ headless: true, maxSteps: 15, allowDomains: ["github.com"] }).run(
  "Go to https://github.com/microsoft/playwright and find the license and main language",
  { outputSchema: { type: "object", properties: { license: { type: "string" }, language: { type: "string" } }, required: ["license", "language"] } },
);
// result.success, result.data, result.answer, result.violation, result.tracePath, result.metrics
```

As a library Orbit reads settings from the environment only, not from `.env`: set `GEMINI_API_KEY` (or load your `.env` with dotenv) before creating the agent.

### As an MCP server

`orbit-mcp` serves one tool, `browse`, over stdio, so an MCP client such as Claude Desktop or Cursor can hand Orbit browser tasks. The same guardrails apply; with nobody there to approve, blocked actions are refused and the tool says why. After `npm install` in the repo:

```json
{
  "mcpServers": {
    "orbit": {
      "command": "node",
      "args": ["/path/to/Orbit/dist/mcp/stdio.js"],
      "env": { "GEMINI_API_KEY": "your key" }
    }
  }
}
```

The server works from the package's folder, wherever the client starts it: `.env`, `orbit.policy.json`, the upload folder and the output folders are all there.

## Limitations

- **How well it resists prompt injection depends on the model.** The guardrails limit what a fooled model can do; a weaker model is fooled more often.
- **Guardrails are word and URL heuristics.** The words are in `src/agent/Policy.ts`: "delete account" and "delete repository" are there, a bare "Delete" is not (it would also stop harmless buttons). They can block a harmless page that says "payment", and miss a risky button with no readable label (the network and after-action checks are the backstop there).
- **Server-side redirects aren't seen by the network check.** A redirect to a blocked site is caught by the after-action check, once the page has loaded.
- **The model sees at most 80 elements per step.** On a page with more, the rest are not numbered, so it cannot click them until the page changes or it scrolls. Elements that match the current sub-step are listed first.
- **Long pages are read one screen at a time**, so finding something deep in a long table takes scrolling steps.
- **Dismissing a cookie banner or overlay is slow**: it starts after Playwright's 6-second click timeout. It prefers "Reject" or "Close", but when a cookie wall offers nothing but "Accept", Orbit clicks it, consenting on your behalf.
- **Secrets are masked by matching the value** as typed, escaped or URL-encoded. A page that shows it changed (cut short, upper-cased, base64-encoded, drawn in an image) is not caught. Values shorter than 6 characters are refused, since masking them would hide unrelated text.
- **A named secret is not tied to one site.** If a page, or the model, asks for it, Orbit types it on any allowed site. Orbit's own keys and settings (`GEMINI_`, `OPENAI_`, `OLLAMA_`, `PHOENIX_`, `OTEL_` and `LLM_` variables) are refused as secrets; any other variable is allowed. Only name a secret for the site it belongs to.
- **`--record` videos are not masked.** A secret typed into an ordinary text field is visible in the recording; don't record runs that use one.
- **Cross-origin iframes can't be scanned** (the browser forbids it); only the screenshot fallback sees them.
- **Voice needs a Gemini key** for speech to text, even when another model runs the task. Answers are read in English: a yes in another language counts as no. A word misheard in the task can be corrected before Run; an approval misheard as anything but a clear yes is refused.
- **The evals are small.** They show the mechanics work and catch regressions; they are not a benchmark against other agents.

## Development

```bash
npm run typecheck && npm test && npm run test:browser
npm run eval -- --runs 3            # mock-page evals; needs a model key, writes docs/evals/mock.md
npm run eval -- --live              # the live-web tasks
npm run eval -- --only signup,dropdown --record
```

- [CONTRIBUTING.md](CONTRIBUTING.md): what a change needs before it's merged.
- [DEVELOPMENT.md](DEVELOPMENT.md): the hardest bugs I hit and what they taught me.
- [CHANGELOG.md](CHANGELOG.md): what changed in each version.
- [ROADMAP.md](ROADMAP.md): what's next. [docs/v2-plan.md](docs/v2-plan.md) is the plan v2 was built from.

MIT licensed.
