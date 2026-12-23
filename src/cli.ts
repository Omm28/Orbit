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
import { logToStderr, logger, progress, setOutputMode } from "./utils/logger";
import { PROVIDERS, missingKey } from "./llm/models";
import { CliOptions, USAGE, UsageError, exitCode, parseCli } from "./cliArgs";
import { runGuard } from "./guard/command";
import { readLine } from "./utils/hitl";
import { checkSettings, envFlag } from "./utils/env";
import { loadPolicy } from "./agent/Policy";
import { Secrets } from "./agent/secrets";
import { VoicePanel } from "./voice/VoicePanel";
import { Telemetry, startTelemetry } from "./telemetry/setup";
import { Transcriber, geminiTranscriber } from "./voice/speech";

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
  const backup = process.env.LLM_BACKUP_PROVIDER?.trim().toLowerCase();
  if (backup) {
    if (!(PROVIDERS as readonly string[]).includes(backup)) {
      throw new UsageError(`LLM_BACKUP_PROVIDER must be one of ${PROVIDERS.join(", ")}, got "${backup}".`);
    }
    const missingBackup = missingKey(backup);
    if (missingBackup) throw new UsageError(`For the backup model (LLM_BACKUP_PROVIDER=${backup}): ${missingBackup}`);
  }

  const outputSchema = opts.schema ? readSchema(opts.schema) : undefined;
  // Every numeric setting and the policy file, read now so a bad one is a
  // usage error before the prompt, not a failure halfway through a run.
  try {
    checkSettings();
    loadPolicy(opts.policy);
  } catch (err: any) {
    throw new UsageError(err.message ?? String(err));
  }

  let transcribe: Transcriber | undefined;
  if (opts.voice) {
    if (opts.nonInteractive) throw new UsageError("--voice needs someone to answer, so it can't be used with --non-interactive.");
    try {
      transcribe = geminiTranscriber();
    } catch (err: any) {
      throw new UsageError(err.message);
    }
  }
  let telemetry: Telemetry | undefined;
  try {
    telemetry = startTelemetry({ enabled: opts.otel || undefined });
  } catch (err: any) {
    // It throws only for a bad setting (a collector URL that isn't one).
    throw new UsageError(err.message ?? String(err));
  }
  try {
    const voice = transcribe ? await VoicePanel.open({ transcribe }) : undefined;
    try {
      return await runTask(opts, provider, outputSchema, voice, telemetry);
    } finally {
      await voice?.close();
    }
  } finally {
    // Sends the last spans; says so once if the collector could not be reached.
    await telemetry?.shutdown();
  }
}

async function runTask(opts: CliOptions, provider: string, outputSchema: object | undefined, voice?: VoicePanel, telemetry?: Telemetry): Promise<number> {
  // Ask for the task only when someone is there to answer: at the keyboard, or in the voice window.
  const ask = !opts.nonInteractive && process.stdin.isTTY;
  let task = opts.task;
  if (!task && voice) {
    try {
      task = (await voice.askTask()).trim();
    } catch (err: any) {
      throw new UsageError(`No task given: ${err.message}`);
    }
  }
  if (!task && ask) task = (await readLine("\nEnter your browser task: ")).trim();
  if (!task) throw new UsageError('No task given. Usage: orbit "<task>"');
  try {
    Secrets.fromTask(task);
  } catch (err: any) {
    throw new UsageError(err.message);
  }

  const agent = new Agent({
    headless:    opts.headless || envFlag("HEADLESS", false),
    maxSteps:    opts.maxSteps,
    provider,
    policy:      opts.policy,
    allowDomains: opts.allow,
    trace:       opts.trace || undefined,
    traceDir:    opts.traceDir,
    recordVideo: opts.record || undefined,
    nonInteractive: opts.nonInteractive || undefined,
    approve:     voice ? (question) => voice.approve(question) : undefined,
  });
  const result = await agent.run(task, { outputSchema });
  const traceLine = result.traceId && await telemetry?.traceLine(result.traceId);
  if (traceLine) {
    progress.print(traceLine);
    logger.info(`OpenTelemetry trace: ${traceLine}`);
  }
  if (voice) {
    await voice.done(result.success ? `Done. ${result.answer ?? ""}`.trim()
      : result.violation ? "Stopped before a risky action." : `Stopped: ${result.error ?? "the task failed"}.`);
    await voice.waitForClose(15_000);
  }

  if (opts.json) {
    const summary = { ...summarizeResult(result), tracePath: result.tracePath, traceId: result.traceId, metrics: result.metrics };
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
  // "orbit guard my cart" is a task that happens to start with that word.
  if (process.argv[2] === "guard" && (process.argv[3] === undefined || process.argv[3].startsWith("-"))) {
    try {
      await runGuard(process.argv.slice(3));
    } catch (err: any) {
      console.error(err instanceof UsageError ? `orbit: ${err.message}\nRun 'orbit guard --help' for usage.` : `orbit guard: ${err.message ?? err}`);
      process.exit(err instanceof UsageError ? 2 : 1);
    }
    return;
  }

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
