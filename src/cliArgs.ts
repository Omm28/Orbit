// ──────────────────────────────────────────────────
//  Orbit – CLI argument parsing (pure, so it can be unit-tested)
// ──────────────────────────────────────────────────

import { PROVIDERS } from "./llm/models";
import { parseArgs } from "util";

export const USAGE = `Usage: orbit [run] "<task>" [options]
       orbit guard [options]     Guard Playwright MCP (see orbit guard --help)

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
3 stopped by a guardrail.`;

export interface CliOptions {
  task:           string;
  headless:       boolean;
  maxSteps?:      number;
  provider?:      string;
  allow:          string[];
  policy?:        string;
  schema?:        string;
  trace:          boolean;
  traceDir?:      string;
  record:         boolean;
  otel:           boolean;
  nonInteractive: boolean;
  voice:          boolean;
  json:           boolean;
  verbose:        boolean;
}

export type CliCommand =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "run"; options: CliOptions };

export class UsageError extends Error {}


export function parseCli(argv: string[]): CliCommand {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        headless:          { type: "boolean" },
        "max-steps":       { type: "string" },
        provider:          { type: "string" },
        allow:             { type: "string", multiple: true },
        policy:            { type: "string" },
        schema:            { type: "string" },
        trace:             { type: "boolean" },
        "trace-dir":       { type: "string" },
        record:            { type: "boolean" },
        otel:              { type: "boolean" },
        "non-interactive": { type: "boolean" },
        voice:             { type: "boolean" },
        json:              { type: "boolean" },
        verbose:           { type: "boolean" },
        help:              { type: "boolean", short: "h" },
        version:           { type: "boolean", short: "v" },
      },
    });
  } catch (err: any) {
    // Node's own message for this one suggests "--" quoting, which is never what was meant.
    const unknown = err.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" && /'([^']+)'/.exec(err.message)?.[1];
    throw new UsageError(unknown ? `Unknown option ${unknown}.` : err.message ?? String(err));
  }
  const { values, positionals } = parsed;
  if (values.help) return { kind: "help" };
  if (values.version) return { kind: "version" };

  const words = positionals[0] === "run" ? positionals.slice(1) : positionals;

  let maxSteps: number | undefined;
  if (values["max-steps"] !== undefined) {
    maxSteps = Number(values["max-steps"]);
    if (!Number.isInteger(maxSteps) || maxSteps < 1) {
      throw new UsageError(`--max-steps must be a positive integer, got "${values["max-steps"]}".`);
    }
  }
  if (values.provider !== undefined && !(PROVIDERS as readonly string[]).includes(values.provider.toLowerCase())) {
    throw new UsageError(`--provider must be one of ${PROVIDERS.join(", ")}, got "${values.provider}"`);
  }

  return {
    kind: "run",
    options: {
      task:           words.join(" ").trim(),
      headless:       values.headless ?? false,
      maxSteps,
      provider:       values.provider?.toLowerCase(),
      allow:          (values.allow ?? []).map(domainOf),
      policy:         values.policy,
      schema:         values.schema,
      trace:          values.trace ?? false,
      traceDir:       values["trace-dir"],
      record:         values.record ?? false,
      otel:           values.otel ?? false,
      nonInteractive: values["non-interactive"] ?? false,
      voice:          values.voice ?? false,
      json:           values.json ?? false,
      verbose:        values.verbose ?? false,
    },
  };
}

/** "https://Shop.example.com/x" and "shop.example.com" both give "shop.example.com". */
export function domainOf(value: string): string {
  const raw = value.trim();
  let host: string;
  try {
    host = new URL(raw.includes("://") ? raw : `https://${raw}`).hostname;
  } catch {
    throw new UsageError(`--allow needs a domain such as example.com, got "${value}"`);
  }
  if (!host.includes(".") && host !== "localhost") {
    throw new UsageError(`--allow needs a domain such as example.com, got "${value}"`);
  }
  return host.toLowerCase();
}

/** Exit code for a finished run. */
export function exitCode(result: { success: boolean; violation?: unknown }): number {
  if (result.success) return 0;
  return result.violation ? 3 : 1;
}
