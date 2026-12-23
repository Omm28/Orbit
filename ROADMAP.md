# Roadmap

What is next for Orbit, roughly in order. The v2 work that got it here
(safety, robustness, evals, traces, MCP) is in [docs/v2-plan.md](docs/v2-plan.md).

## Next

- **Approve once from the trace.** When a run stops at a guardrail, the trace
  should show the exact command that re-runs it with that one action allowed.
- **Show the element numbers in the real browser** in headed mode, drawn in
  a layer the model's screenshot and text extraction never see, so what you
  watch matches the trace.
- **Evals across models**: the hard tier on GPT and a larger Gemini, with
  more runs each, next to Flash-Lite and Llama; tasks that span several sites.
- **Publish `orbit-mcp`** to npm and the MCP registry, with a one-line install
  for Claude Desktop and Cursor.

## Later

- **Plain-English regression tests in CI.** `orbit test flows/*.md` against a
  staging URL, as a GitHub Action, with the trace uploaded when a flow fails.
- **A prompt-injection benchmark.** Grow the `injection-*` tasks into a public
  set of hostile pages, scored per model and per defence.
- **Stable element numbers across steps**, so a model that refers to `[4]`
  one step later still means the same element after the page re-renders.

## Not planned

- Solving CAPTCHAs or other bot checks.
- Entering payment details, or storing and managing your credentials.
