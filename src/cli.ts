#!/usr/bin/env node
// ──────────────────────────────────────────────────
//  Orbit – Command-line interface
//    orbit "find the price of …" --headless --trace
//  See `orbit --help`.
// ──────────────────────────────────────────────────

import "./loadEnv";
import fs from "fs";
import path from "path";
import { Agent, summarizeResult } from "./agent/Agent";
import { logToStderr, progress, setOutputMode } from "./utils/logger";
import { PROVIDERS, missingKey } from "./llm/models";
import { CliOptions, USAGE, UsageError, exitCode, parseCli } from "./cliArgs";
import { readLine } from "./utils/hitl";

function readSchema(file: string): object {
  const resolved = path.resolve(file);
  if (!fs.existsSync(resolved)) throw new UsageError(`Schema file not found: ${resolved}`);
  try {
    return JSON.parse(fs.readFileSync(resolved, "utf8"));
  } catch (err: any) {
    throw new UsageError(`Could not parse schema ${resolved}: ${err.message}`);
  }
}

async function run(opts: CliOptions): Promise<number> {
  if (opts.json) logToStderr();
  setOutputMode(opts.verbose ? "verbose" : "progress");

  const provider = (opts.provider ?? process.env.LLM_PROVIDER ?? "gemini").toLowerCase();
  // Setup problems are checked before the task prompt and before the browser
  // opens: they are usage errors (exit 2), not failed runs.
  if (!(PROVIDERS as readonly string[]).includes(provider)) {
    throw new UsageError(`LLM_PROVIDER must be one of ${PROVIDERS.join(", ")}, got "${provider}".`);
  }
  const missing = missingKey(provider);
  if (missing) throw new UsageError(missing);

  const outputSchema = opts.schema ? readSchema(opts.schema) : undefined;
  if (opts.policy && !fs.existsSync(opts.policy)) throw new UsageError(`Policy file not found: ${path.resolve(opts.policy)}`);

  // Ask for the task only when someone is at the keyboard to answer.
  const ask = !opts.nonInteractive && process.stdin.isTTY;
  const task = opts.task || (ask ? (await readLine("\nEnter your browser task: ")).trim() : "");
  if (!task) throw new UsageError('No task given. Usage: orbit "<task>"');

  // The constructor reads the numeric settings (MAX_STEPS and the like) and
  // throws only when one is invalid.
  let agent: Agent;
  try {
    agent = new Agent({
      headless:    opts.headless || process.env.HEADLESS === "true",
      maxSteps:    opts.maxSteps,
      provider,
      policy:      opts.policy,
      allowDomains: opts.allow,
      trace:       opts.trace || undefined,
      traceDir:    opts.traceDir,
      recordVideo: opts.record || undefined,
      nonInteractive: opts.nonInteractive || undefined,
    });
  } catch (err: any) {
    throw new UsageError(err.message ?? String(err));
  }
  const result = await agent.run(task, { outputSchema });

  if (opts.json) {
    const summary = { ...summarizeResult(result), tracePath: result.tracePath, metrics: result.metrics };
    process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
  } else if (result.data !== undefined) {
    // The result itself goes to stdout in every output mode.
    console.log(JSON.stringify(result.data, null, 2));
  }
  return exitCode(result);
}

function usageError(message: string): string {
  return `orbit: ${message}\nRun 'orbit --help' for usage.`;
}

async function main(): Promise<void> {
  let command;
  try {
    command = parseCli(process.argv.slice(2));
  } catch (err: any) {
    console.error(usageError(err.message));
    process.exit(2);
  }

  if (command.kind === "help") {
    console.log(USAGE);
    return;
  }
  if (command.kind === "version") {
    console.log(require("../package.json").version);
    return;
  }

  try {
    process.exitCode = await run(command.options);
  } catch (err: any) {
    if (err instanceof UsageError) {
      console.error(usageError(err.message));
      process.exitCode = 2;
    } else {
      console.error(`orbit: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  }
}

main();
