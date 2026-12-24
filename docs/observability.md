# Observability: every run as an OpenTelemetry trace

Orbit can send each run to an observability tool as one **OpenTelemetry trace**. You can open the run and see every step, every model call and every action as a tree, with its timing, tokens and cost, along with each guardrail that stopped something, the question it asked and who answered it. The default viewer is [Arize Phoenix](https://github.com/Arize-ai/phoenix), which runs on your own machine. Any other OpenTelemetry backend works too.

<p align="center">
  <img src="media/phoenix-guardrail.png" alt="Phoenix showing an Orbit run as a tree: four steps, each with a model call and actions; step 4's click is marked failed, and under it a guardrail span is selected, with attributes showing the question 'Allow clicking Buy now once?', the decision 'refused' and that it was decided by non-interactive mode" width="900">
</p>

- [Try it in two minutes](#try-it-in-two-minutes)
- [What you're looking at](#what-youre-looking-at)
- [How the pieces fit together](#how-the-pieces-fit-together)
- [What each span records](#what-each-span-records)
- [What is masked in a trace](#what-is-masked-in-a-trace)
- [Settings](#settings)
- [Other backends](#other-backends-jaeger-langfuse-grafana)
- [From your own code](#from-your-own-code)
- [Evals and the MCP server](#evals-and-the-mcp-server)
- [Questions Phoenix can answer](#questions-phoenix-can-answer)
- [Design decisions](#design-decisions)
- [Limits](#limits)
- [Troubleshooting](#troubleshooting)

## Try it in two minutes

**1. Start Phoenix.** It is a Python app that runs locally on port 6006, needs no account, and stores its data in `~/.phoenix`. Pick one way to start it:

```bash
uvx --from arize-phoenix phoenix serve          # with uv: nothing to install first
pip install arize-phoenix && phoenix serve      # with pip
docker run -p 6006:6006 arizephoenix/phoenix    # with Docker
```

Leave it running and open http://localhost:6006.

**2. Run Orbit with `--otel`:**

```bash
npm run demo -- --otel                 # no API key needed
orbit "Go to en.wikipedia.org and find who develops Playwright" --otel
```

**3. Open the link it prints at the end:**

```
✔ Done. Microsoft  2 steps · 8.4s · $0.0022
Phoenix  http://localhost:6006/redirects/traces/ac536cf5abed54810af93a1a17050f6c
```

That opens the run in Phoenix. To trace every run without the flag, put `ORBIT_OTEL=true` in `.env`.

If Phoenix isn't running, Orbit warns as soon as its start-up check fails (usually before the first step; the run does not wait for the check) and carries on: a trace that can't be sent never fails a task.

```
   ! Can't send OpenTelemetry traces to http://localhost:6006/v1/traces (nothing is listening on localhost:6006). Is Phoenix running? Start it with: phoenix serve
```

## What you're looking at

**The project's traces.** Each run is one row, with its task, its answer, and why it failed if it did. Runs stopped by a guardrail are red, with the reason.

<p align="center"><img src="media/phoenix-traces.png" alt="Phoenix's traces list for the orbit project: three runs, two marked as errors with 'Stopped by a guardrail' and one successful run with the answer 1815" width="900"></p>

**One run.** The tree on the left is the run: each step, and in it the model call and the actions the model chose. The header shows the run's status, total cost and latency. Click any span to see what it holds.

**A model call.** This is the exact prompt Orbit sent: the system rules, then the task, the plan, the history and the numbered page elements, plus the model's raw reply, its tokens, its cost and how long it took. When a run goes wrong, this is where you see what the model was shown and what it decided.

<p align="center"><img src="media/phoenix-llm.png" alt="Phoenix showing a chat span of gemini-3.1-flash-lite: 2 seconds, 5,152 tokens, under a cent, with the system message and the user prompt Orbit built: objective, session state, subtasks, history with the model's own notes, and the current page" width="900"></p>

**A guardrail.** When a guardrail stops an action, a `guardrail` span appears under it. It shows the stage that caught it, the reason, the question Orbit asked, the answer, and who gave it: you at the terminal, an `approve` function (such as the voice window), or nobody because the run was non-interactive. The screenshot at the top of this page is one.

## How the pieces fit together

```mermaid
flowchart LR
  subgraph orbit [Orbit process]
    A[Agent / AgentRun<br/>the run loop] -->|spans| T[RunTelemetry<br/>src/telemetry/RunTelemetry.ts<br/>uses @opentelemetry/api only]
    T -->|masked by the run's Secrets| T
    S[startTelemetry<br/>src/telemetry/setup.ts] -->|registers| P[OpenTelemetry SDK<br/>NodeTracerProvider<br/>+ BatchSpanProcessor]
    T -.->|via the global API| P
  end
  P -->|OTLP / HTTP protobuf<br/>every second| X[(Phoenix<br/>localhost:6006/v1/traces)]
  X --> U[Phoenix UI<br/>localhost:6006]
```

From the start of a run to Phoenix, step by step:

1. **`startTelemetry()`** ([setup.ts](../src/telemetry/setup.ts)) runs when you pass `--otel` or set `ORBIT_OTEL=true`. The CLI, `npm run demo`, the MCP server and the eval runner all call it. It loads the OpenTelemetry SDK, sets up an OTLP exporter pointed at Phoenix (or wherever [your settings](#settings) say), registers it for the whole process, and checks that something is listening there.
2. **`Agent.run()`** checks whether any SDK is registered (see [registered.ts](../src/telemetry/registered.ts)). If one is, it creates a **`RunTelemetry`** for the run. If none is, it skips tracing entirely, so a run without tracing loads no OpenTelemetry code at all.
3. **`RunTelemetry`** ([RunTelemetry.ts](../src/telemetry/RunTelemetry.ts)) opens the `orbit.run` span. As the loop in [AgentRun.ts](../src/agent/AgentRun.ts) works, it adds a span for each step, each model call and each action, plus a span for each guardrail that stops something. It masks every string with the run's secrets before setting it.
4. **The model call** gets its span from a wrapper around the model client. That wrapper sits *inside* the secrets' masking wrapper, so the messages it records are the masked ones the model actually received.
5. **The SDK** batches finished spans and sends them every second over OTLP/HTTP as protobuf. When the run ends, the CLI sends the rest (waiting at most a few seconds) and prints the link only if they arrived; otherwise one warning says why.
6. **Phoenix** stores the spans in the `orbit` project, and its `/redirects/traces/<id>` page opens the trace the link names.

## What each span records

Every span carries `openinference.span.kind`, which is how Phoenix picks its icon and view. Attribute names follow [OpenInference](https://github.com/Arize-ai/openinference/tree/main/spec), the conventions Phoenix reads. Model spans also carry the OpenTelemetry [GenAI](https://opentelemetry.io/docs/specs/semconv/gen-ai/) names, so other backends understand them too. Orbit's own attributes start with `orbit.`.

```
orbit.run                      AGENT
├─ step 1                      CHAIN
│  ├─ chat gemini-3.1-flash-lite  LLM      one per model request, repair rounds included
│  └─ navigate                 TOOL
├─ step 2                      CHAIN
│  ├─ chat …                   LLM
│  ├─ type                     TOOL
│  └─ click                    TOOL
│     └─ guardrail pre-action  GUARDRAIL   only when a guardrail stopped the action
└─ …
```

| Span | What it holds |
| --- | --- |
| `orbit.run` (AGENT) | `input.value`: the task (with `{{secret:…}}` placeholders, never values). `output.value`: the answer, or the structured data as JSON. `orbit.outcome` (`success`, `blocked` or `failed`), `orbit.steps`, `orbit.model`, `orbit.provider`, `orbit.run_id` (the same id as the screenshots folder and the HTML trace), `orbit.success`, `orbit.max_steps`, `orbit.tokens.prompt` and `orbit.tokens.completion` (with `orbit.tokens.estimated` true when a provider did not report its counts and they were estimated), `orbit.cost_usd`, `orbit.violation.stage` and `orbit.violation.reason`, `orbit.error`. Status is OK only when the task was done. |
| `step N` (CHAIN) | `input.value`: the page's title and URL. `orbit.page.url`, `orbit.page.title`, `orbit.page.elements` (how many numbered elements the model saw), `orbit.subtask` (the subtask in progress). `output.value`: the model's one-line reason for this step. `orbit.plan`: the subtasks as JSON. `orbit.step.outcome` is `ok`, `failed`, `finished` or `recovered`. Events: retries, rollbacks, a screenshot sent to the model, a model error, each as `orbit.note`. |
| `chat <model>` (LLM) | `llm.input_messages.*` (role and content of every message), `llm.output_messages.0` (the raw reply), `llm.model_name` and `llm.provider` of the model that *answered* (with a backup model, not always the primary), `llm.token_count.prompt`, `.completion` and `.total`, `llm.cost.prompt`, `.completion` and `.total` in USD (when the price is known), `orbit.llm.images` (screenshots attached), and the `gen_ai.*` equivalents. A failed request is an error span with an `exception` event. |
| `<action>` (TOOL) | Named after the action (`click`, `type`, `navigate`, `finish`, …). `input.value`: the action in words (`click [4] "Buy now"`). `tool.parameters`: the action as JSON, with typing into a password field shown as dots. `orbit.page.url` before and `orbit.page.url_after`. `orbit.action.outcome` is `ok`, `approved`, `failed`, `blocked` or `finish`. `finish` carries the answer as `output.value`. |
| `guardrail <stage>` (GUARDRAIL) | `orbit.guardrail.stage` (`pre-action`, `network`, `request` or `post-action`), `.reason`, `.question` (as asked), `.url` (for a blocked navigation), `.decision` (`approved`, `refused`, or `error` when an `approve` function threw, with the message in `.error`), and `.decided_by`: `user` (the terminal), `approve-callback` (an `approve` function, such as the voice window), `non-interactive` (nobody to ask, or stdin ended before anyone answered, so no) `approval-limit` (asked too many times for one action) or `policy` (no yes could allow it, such as an upload from outside the upload folder, so nobody was asked). Its status is OK whatever the answer, because the guardrail did its job (the action above it is the error); only a failed `approve` function makes it an error. |

The resource (what every span says about its source) holds `service.name` = `orbit`, `service.version`, and `openinference.project.name`, the Phoenix project.

## What is masked in a trace

The same rules as the terminal, the HTML trace and the model's prompt. Not masked: a password written into the task in plain text, and URL-encoded copies of a typed password (both explained below).

- **`{{secret:NAME}}` values.** Every string attribute value, event and status message goes through the run's masking before it is set. Span names hold only fixed words, the action's type and the model's name, never page or task text. That catches the value as typed, JSON-escaped and URL-encoded (see [secrets.ts](../src/agent/secrets.ts)). The model wrapper also sees only messages the masking client has already cleaned.
- **Text typed into a password field**, even when it wasn't a `{{secret}}`. It becomes dots in the action's parameters and description, in the model's raw reply, where the model wrote it, and anywhere the model repeats it later in the run: its reasons, notes, final answer. (That last part is this trace's own: the terminal, the HTML trace and later prompts show the model's own words as written.) A password written into the task itself in plain text is still in the task (the run's `input.value`) and in every prompt, because the task is what the model is given: write it as `{{secret:NAME}}` instead. A very short password (one or two characters) is hidden wherever it appears, so free text in that run's trace can come out with dots in the middle of words, and the reply may no longer be valid JSON. That's the safe way to fail: Orbit can't tell which "a" in an answer is the password. Values Orbit sets itself (span kinds, model names, MIME types, ids, outcomes) are never touched, and secrets are masked before passwords are hidden, so a password inside a secret can't break the secret's masking. URL-encoded copies of a password (a login form sent by GET) aren't recognised.
- **Screenshots are never sent**: a model span only counts them (`orbit.llm.images`).
- **Prompts and replies can be left out entirely**: `ORBIT_OTEL_CONTENT=false` keeps the spans, timings, tokens and costs, but drops the messages. Use it when the traces go to a shared or hosted backend.
- **By default nothing leaves the machine**: the default endpoint is Phoenix on `localhost`.

Tests check this on whole runs in real Chromium ([telemetry.test.ts](../tests/browser/telemetry.test.ts)): a secret typed into a field, echoed back by the page, and sent URL-encoded in a blocked form submission appears in no span in any form.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `--otel` / `ORBIT_OTEL=true` | off | Send traces. |
| `ORBIT_OTEL_CONTENT` | `true` | `false` leaves prompts and replies out of model spans. |
| `PHOENIX_COLLECTOR_ENDPOINT` | `http://localhost:6006` | Where Phoenix is (base URL); traces go to `<base>/v1/traces`, and the printed link uses it. |
| `PHOENIX_PROJECT_NAME` | `orbit` | The Phoenix project the runs are filed under. |
| `PHOENIX_API_KEY` | none | For a Phoenix that needs one (Phoenix Cloud, or one started with auth on); sent as `Authorization: Bearer`, and only to Phoenix. It is not sent when `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT` is set. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | none | Any OTLP/HTTP collector's full traces URL. Takes precedence over the above; no Phoenix link is printed. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | none | The same, as a base URL (`/v1/traces` is added). |
| `OTEL_EXPORTER_OTLP_HEADERS` | none | Extra headers for the collector (`key=value,key2=value2`), read by the exporter. This is the place for another collector's auth. |
| `OTEL_SERVICE_NAME` | `orbit` | The `service.name` on every span. |
| `OTEL_SDK_DISABLED` | none | `true` turns tracing off whatever else is set. |

A bad on/off value (`ORBIT_OTEL=yse`) is a usage error before the run, like Orbit's other settings.

## Other backends (Jaeger, Langfuse, Grafana)

Orbit speaks plain OTLP over HTTP, so anything that accepts it works.

```bash
# Jaeger, all in one container: UI on 16686, OTLP/HTTP on 4318
docker run -p 16686:16686 -p 4318:4318 jaegertracing/all-in-one
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 orbit "…" --otel
```

For Langfuse, Grafana Tempo, Honeycomb, Datadog and so on, set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to their OTLP/HTTP traces URL and `OTEL_EXPORTER_OTLP_HEADERS` to their auth header, as their docs give them. The CLI then prints the trace id instead of a Phoenix link. LLM-focused tools read the `gen_ai.*` attributes; Phoenix and Arize read the OpenInference ones.

## From your own code

Orbit's library traces into whatever OpenTelemetry SDK your app registers. You don't need to change anything in Orbit:

```ts
import { NodeTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { Agent } from "orbit";

const provider = new NodeTracerProvider({
  // The Phoenix project the traces go under; without it, Phoenix files them under "default".
  resource: resourceFromAttributes({ "openinference.project.name": "my-app" }),
  // Your collector's OTLP/HTTP URL. With no url, the exporter uses localhost:4318, which is not Phoenix.
  spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter({ url: "http://localhost:6006/v1/traces" }))],
});
provider.register();

const result = await new Agent({ headless: true }).run("Find the price of …");
console.log(result.traceId); // the run's trace
await provider.shutdown();   // send the spans before the process exits, or they are lost
```

If your code has a span active when it calls `run()` (a request handler, a test case), Orbit's run becomes its child. Or let Orbit set things up the way the CLI does:

```ts
import { Agent, startTelemetry } from "orbit";

const telemetry = startTelemetry({ enabled: true });  // Phoenix on localhost:6006 by default
const result = await new Agent().run("…");
// The Phoenix link, once the trace is in; undefined if it could not be sent (a warning says why).
console.log(await telemetry?.traceLine(result.traceId!));
await telemetry?.shutdown();                          // send what is left before exiting
```

## Evals and the MCP server

**Evals.** With `ORBIT_OTEL=true`, `npm run eval` traces each run under an `eval <task>` span. That span holds the task id, its category, the run number, whether it passed (`orbit.eval.passed`) and why not (`orbit.eval.failures`). A failed eval is then a red trace you can open and step through, instead of one line in a report.

```bash
ORBIT_OTEL=true npm run eval -- --only signup,hard-pricing
```

**MCP server.** Add `"ORBIT_OTEL": "true"` to the server's `env` in your MCP client's config, and each `browse` call becomes a trace. The trace is sent before the result is returned, so a client that stops the server right after loses nothing, and the result carries its `traceId`, left out when any part of that trace could not be sent. A server started before Phoenix, or one whose Phoenix stops, warns once that nothing is listening, drops the spans of runs made meanwhile, and sends traces again as soon as Phoenix answers (checked at most once a second). An outage of only a few seconds may not be noticed at all: the exporter's own retries then deliver the trace, and that call's result waits for them. Each kind of problem is warned about once, so a server that started first still says so if Phoenix, once up, refuses its key.

## Questions Phoenix can answer

Type these into the filter box above the spans list (the **Spans** tab). They use the attribute names listed above; if one returns nothing in your version of Phoenix, check the name against a span:

| Question | Filter |
| --- | --- |
| Where did guardrails step in? | `span_kind == 'GUARDRAIL'` |
| Which ones were refused? | `orbit.guardrail.decision == 'refused'` |
| What failed? | `status_code == 'ERROR'` |
| Which model calls were slow? | `span_kind == 'LLM' and latency_ms > 1500` |
| Which prompts were big? | `llm.token_count.total > 5000` |
| Every span that mentions a button | `'Buy now' in input.value` |

The **Traces** tab lists whole runs with their status, latency and cost, and **Metrics** charts them over time. From any model span, **Prompt Playground** reopens that exact prompt so you can try it against another model.

## Design decisions

- **OpenInference first, GenAI alongside.** Phoenix reads OpenInference to show a model call as messages, tokens and cost, instead of a bag of attributes. The OpenTelemetry GenAI conventions are newer and still marked experimental, but other backends read them, so model spans carry both.
- **The agent depends on `@opentelemetry/api` only.** This is the standard split for a library: emit through the API, and let the application decide where spans go. It also means an app that already has tracing gets Orbit's spans in its own traces.
- **No OpenTelemetry code loads unless something is collecting.** Loading the API costs about 60 ms and the SDK with its exporter about 350 ms (measured on a laptop, warm disk cache; more on a cold start). `Agent.run()` reads the API's global registry (a symbol on `globalThis`, no import needed) and loads its tracing only when a tracer provider is registered. A unit test checks, in a fresh process, that importing Orbit and running with tracing off loads none of it.
- **Parents are passed explicitly.** Each span is created under the run's or the step's context directly, not whatever happens to be "active". The tree is right even in an app that never registered a context manager.
- **Masking happens where a string becomes an attribute.** It is one function every attribute goes through, with tests that fail when it is bypassed. Masking at the exporter would be too late, because spans can be read by other processors first, and masking only at each call site would be easy to miss once.
- **A guardrail gets a span only when it stops something.** A span for every passed check would double the size of every trace and say nothing. The ones that fire are the ones worth seeing, together with how long the answer took (the span lasts while Orbit waits for you).
- **A collector that's down costs nothing.** A one-second connection check at start-up warns before the run. While nothing is listening, spans are dropped at once instead of retried: the exporter's retries would otherwise keep the process alive for seconds after the run (a test times this in a fresh process). When a collector that was up stops, the first batch to fail still waits out one request (up to five seconds); later ones are dropped at once.
- **Delivery is judged per trace.** The CLI prints a link, and the MCP server returns a trace id, only when every batch of that run's trace went in. One run's lost spans don't count against the next.
- **Versions are pinned to what Node 20 runs.** Newer OpenTelemetry exporters (0.300+) require Node 22, and the SDK 2.x line requires `@opentelemetry/api` below 1.10. `package.json` pins the newest versions that fit both.

## Limits

- **A run killed mid-step (Ctrl-C) loses the step it was in.** Finished spans go out every second, so the earlier steps are in Phoenix, but the run span itself is never ended and doesn't appear. Phoenix shows those steps without their parent.
- **Screenshots and the HTML trace's element lists aren't in the spans.** The trace link and the `--trace` HTML file complement each other: Phoenix for timing, cost, prompts and comparing runs; the HTML file for what each page looked like.
- **Masking matches the secret's value** as typed, escaped or URL-encoded, the same limit as everywhere else in Orbit (see the README's Limitations). A page that shows the value changed (base64, cut short) isn't caught.
- **The Phoenix link only works for a Phoenix**: with another backend, the CLI prints the trace id instead.
- **An app's SDK must use `@opentelemetry/api` 1.9 or later** for Orbit's spans to reach it. The API keeps one registry per major version, so an older 1.x registration is seen but its tracer does not take Orbit's spans.

## Troubleshooting

| You see | What to do |
| --- | --- |
| `Can't send OpenTelemetry traces … nothing is listening on localhost:6006` | Phoenix isn't running. Start it (see step 1) and run again. |
| `PHOENIX_COLLECTOR_ENDPOINT must be an http(s) URL …` | The address is missing its `http://` (or is mistyped). Orbit stops before the run (the MCP server, at start-up) rather than send traces nowhere. The same goes for the two `OTEL_EXPORTER_OTLP_*` settings. |
| `Can't send … (Unauthorized). Check PHOENIX_API_KEY.` | The Phoenix needs a key, or a different one: set `PHOENIX_API_KEY`. |
| `… did not answer in time` or `… refused the trace` | Phoenix (or the collector) is up but the trace did not go in: check the address, and its own log. |
| No `Phoenix` line after the run | Tracing isn't on: add `--otel` or `ORBIT_OTEL=true`, and check that `OTEL_SDK_DISABLED` isn't set. |
| The link opens Phoenix but no trace | The trace was filed under another project: check `PHOENIX_PROJECT_NAME`, or open **Projects** in Phoenix. |
| Prompts are missing from model spans | `ORBIT_OTEL_CONTENT=false` is set. |
| A span named `chat custom model` | The run used a model client passed in as `llm` without a `name`; give it one. |
