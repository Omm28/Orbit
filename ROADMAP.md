# Roadmap

What is next for Orbit, roughly in order. The v2 work that got it here
(safety, robustness, evals, traces, MCP) is in [docs/v2-plan.md](docs/v2-plan.md).

## Next

- **Approve once from the trace.** When a run stops at a guardrail, the trace
  should show the exact command that re-runs it with that one action allowed.
- **Eval results for the three longer tasks** (`paginated-cheapest`,
  `validation-retry`, `cart-total-no-order`). Early runs failed: the model
  finished without an answer, and did not fix a field after a validation
  error. Measure them, then work on the planner prompt.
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
- Entering payment details or passwords on the user's behalf.
