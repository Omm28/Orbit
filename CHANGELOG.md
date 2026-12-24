# Changelog

## 2.1.0

Changes from using Orbit the way a new user meets it: the README, the demo, the terminal, the trace and the install. `DEVELOPMENT.md` ("After v2: a review from the user's side") explains the interesting ones.

The request guard is what is new since the `v2.0.0` tag. The sections after it were already in that tag, listed as unreleased.

### The request guard
- Orders, payments, deletions, messages and any change Orbit doesn't recognise are now paused inside the browser before they are sent, whatever the button that caused them says. The question shows what is in the request; a yes sends that very request, once.
- The check also covers what page routing can't see: shared workers, beacons from closing tabs, requests that outlive their tab, and the second hop of a redirect. A server redirect to a blocked site is stopped before it loads.
- `orbit guard`: the same guard under Playwright MCP (or another browser MCP server), for the agent you already use. It asks through your client's own form, or a small window. `orbit-mcp` asks through the client too.
- A page's own `confirm()` is now a question for you. Before, it was cancelled silently and the run could still report success. Under `orbit guard` it is left to the agent that drives the browser.
- New policy fields: `requests` (`ask`, `risky`, `off`) and `allowRequests`. `result.requests` and the trace list what was sent and what was stopped.
- **Changed:** a blocked form is now a `request` stop with its contents in the question (it was a `network` stop with only the address), and approving it sends that form instead of clicking again.
- WebSocket messages that name an order, payment, deletion, message or permission are held too, in the common formats. The record lists the sockets a page opened, and says so when one can't be checked. A message that can't be read at all is not sent.
- **A run can be stopped and always ends:** `signal` and `timeoutMs` in `RunOptions`. A page stuck in a loop, an endless `alert()`, or a model or `approve` that never answers no longer hangs a run. A cancelled MCP call stops its run instead of blocking the next one.
- **Changed:** `approve` must return exactly `true`; before, any value that wasn't empty (the text "no", say) was a yes. If it throws, that is a no, and the block is recorded.
- At a keyboard, an answer typed before the question could be read doesn't count, so a second `y` by accident can't approve the next order.
- A reply with more than 20 actions goes back to the model, and a wait is at most a minute.
- `result.blockedNavigations` lists the pages that were kept from loading, also those a page tried by itself. `result.trace` is the trace as an object, and each entry of `result.requests` has its `url` and `kind`.
- An action you approved is never run again, however many questions one click leads to. The first page of a new tab is held to the allowlist like any other, and so is a page the browser fetched ahead of time.
- An approved request that got no answer says so in the record, and a time limit covers everything after it too. A program that answers Orbit's questions over a pipe no longer waits for ever on Windows.
- `AgentOptions.browser` takes Playwright's launch and context options. The guards, `openGuardedBrowser` and both MCP servers are exported. A policy made in code is checked at the start.
- Playwright is pinned to one exact version, because the guard depends on how it and Chromium work together.
- `npm run demo` is a new shop whose last button lies, with a film of it in the README.

### For users
- `--otel` (or `ORBIT_OTEL=true`) sends each run to Arize Phoenix, or any OpenTelemetry backend, as one trace: run, steps, model calls with their prompts, tokens and cost, actions, and the guardrails that stopped them with who answered. The terminal prints a link to the trace. Secrets are masked in every span; `ORBIT_OTEL_CONTENT=false` leaves prompts out. The library traces into an app's own OpenTelemetry setup, and with `ORBIT_OTEL=true` the MCP server and each eval run trace too. See `docs/observability.md`.
- `--voice`: say the task in a small window, correct it before it runs, and answer the guardrails' questions out loud. Only a clear yes approves; the window and the terminal show what was heard. Speech to text goes through Gemini; Orbit doesn't talk back. The `Agent` takes an `approve` function for the same purpose.
- `npm run demo`: a local store run that needs no API key.
- The terminal shows a step-by-step view: the plan, the model's one-line reason, each action in words (`click [4] "Buy now"`), and a one-line summary. `--verbose` brings back the full log.
- Approving "open this site" no longer asks a second time when the page loads; where it redirects is still checked.
- `--allow <domain>` lets one run visit a site outside the allowlist, and a block says how to use it.
- The trace viewer shows the model's reason per step, screenshots inline, step times and the element list the model saw. Passwords are masked in traces.
- A missing or rejected API key says which variable to set and where to get a key. A missing key is checked before the browser opens: one line, exit 2. Provider errors are one sentence, not a JSON dump.
- Usage errors are one line plus a pointer to `--help`; an unknown flag is named plainly. The README shows the exact `--help` output, and a test keeps them the same.
- The run summary says what stopped it in plain words ("Stopped before a risky action"), and costs read `$0`, `$0.00042` or `$0.19`. `--json` metrics are numbers only.
- Cost is priced per model: list price for the default Gemini and OpenAI models, $0 for Ollama, `ORBIT_COST_*` to override, and no cost shown when the price is unknown. It used to price every model at one flat, too-low rate.
- Setup is checked before the task prompt: the provider and its key, every numeric setting and the policy file. A problem is one line and exit 2, never a failed run or a retried model call.
- The library exports `setOutputMode`, so the debug log can be turned off.
- The trace pictures the moment a guardrail stopped an action, with the element outlined; screenshots are larger and the plan is one line.
- `orbit` and `orbit-mcp` find `.env` next to the package when run from another folder.

### Safety
- `{{secret:NAME}}` in a task: the model only ever sees the placeholder, and Orbit types the value from the environment. Wherever the page shows it again, it is masked before Orbit turns the page into text (the prompt, action labels, the trace), again on the way out (the model, the terminal, the result), inside URLs however they were encoded, and hidden in screenshots. Only secrets the task names can be filled. A password typed into a password field is masked wherever Orbit shows the typing action: the action history in the model's prompt, the terminal, the debug log, and the HTML and OpenTelemetry traces; it used to reach all of them. The model's own words (its plan, reasons and answer) are shown as written in the terminal, the HTML trace and later prompts, so one that repeats the password shows it there; only the OpenTelemetry trace hides it in those too. Use `{{secret:NAME}}` for a password that matters.
- The pre-action check blocks an element it cannot find, instead of letting it through.
- Approving a risky click no longer approves where it leads: the network guard used to be switched off while the click ran.
- An approved form POST is sent from the form, with the values the user approved, instead of failing on Chrome's error page.
- A policy file adds to the default lists instead of replacing them (`"replaceDefaults": true` to replace); `file://` pages are off by default.
- Confirmation phrases only count when the action made them appear, and text in hidden containers is ignored.

### Fixes
- The action history in the prompt names elements by label (`click [0] "Add Notebook to cart"`), not just by number; numbers change every step, and a model kept clicking "0" after it became a different button.
- A result the model puts in `data` when no schema was asked for is kept as the answer instead of lost.
- A second approval question no longer hangs when answers are piped.
- A failed screenshot no longer fails an action that worked.
- A run stops at once when the provider asks to wait hours, instead of retrying.
- A text-only Ollama model no longer fails every run that attaches a screenshot: the image is dropped for that model, and Ollama errors give Ollama's reason.
- The after-action safety check also runs when the action itself failed.
- The MCP server works from the package folder, so the upload folder no longer depends on where the client started it.

### Project
- A hard eval tier (three goal-only tasks with one trap each) and a run on a local `llama3.1:8b`: 7/24. Reports are one file per provider, and a run hit by a provider outage writes no report.
- Eval reports moved to `docs/evals/`; three longer eval tasks added. Re-measured: mock 63/63 (with four goal-only tasks; a later run replaced that report, so only the commit message `7cf8fd9` records it), live 10/10. The report names the commit the runs started from. CI runs evals only by hand.
- `package.json`: MIT (it said ISC), repository links, Node 20+, a `files` list, and `prepare` so a git install builds.
- `ROADMAP.md` is now forward-looking; the v2 plan moved to `docs/v2-plan.md`. CONTRIBUTING rewritten.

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
