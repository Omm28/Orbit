#!/usr/bin/env node
// ──────────────────────────────────────────────────
//  Orbit – Command-line interface
//    orbit "find the price of …" --headless --trace
//  See `orbit --help`.
// ──────────────────────────────────────────────────

import "dotenv/config";
import fs from "fs";
import path from "path";
import readline from "readline";
import { Agent } from "./agent/Agent";
import { logger, logToStderr } from "./utils/logger";
import { CliOptions, USAGE, UsageError, exitCode, parseCli } from "./cliArgs";

function askForTask(output: NodeJS.WritableStream): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output });
  return new Promise((resolve) => {
    rl.question("\nEnter your browser task: ", (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function readSchema(file: string): object {
  const resolved = path.resolve(file);
  if (!fs.existsSync(resolved)) throw new UsageError(`Schema file not found: ${resolved}`);
  try {
    return JSON.parse(fs.readFileSync(resolved, "utf8"));
  } catch (err: any) {
    throw new UsageError(`Could not parse schema ${resolved}: ${err.message}`);
  }
}

function banner(provider: string): void {
  logger.info("Orbit · AI browser agent · model provider: " + provider);
}

async function run(opts: CliOptions): Promise<number> {
  if (opts.json) logToStderr();
  if (opts.nonInteractive) process.env.NON_INTERACTIVE = "true";

  const provider = opts.provider ?? process.env.LLM_PROVIDER ?? "gemini";
  banner(provider);

  const outputSchema = opts.schema ? readSchema(opts.schema) : undefined;
  if (opts.policy && !fs.existsSync(opts.policy)) throw new UsageError(`Policy file not found: ${path.resolve(opts.policy)}`);

  const task = opts.task || (opts.nonInteractive ? "" : await askForTask(opts.json ? process.stderr : process.stdout));
  if (!task) throw new UsageError("No task given.");

  const agent = new Agent({
    headless:    opts.headless || process.env.HEADLESS === "true",
    maxSteps:    opts.maxSteps,
    provider,
    policy:      opts.policy,
    trace:       opts.trace || undefined,
    traceDir:    opts.traceDir,
    recordVideo: opts.record || undefined,
  });
  const result = await agent.run(task, { outputSchema });

  if (opts.json) {
    process.stdout.write(JSON.stringify({
      success:     result.success,
      answer:      result.answer,
      data:        result.data,
      error:       result.error,
      blocked:     result.violation ? { stage: result.violation.stage, message: result.violation.message } : undefined,
      steps:       result.stepCount,
      visitedUrls: result.visitedUrls,
      tracePath:   result.tracePath,
      metrics:     result.metrics,
    }, null, 2) + "\n");
  } else if (result.data !== undefined) {
    logger.success(`Data:\n${JSON.stringify(result.data, null, 2)}`);
  }
  return exitCode(result);
}

async function main(): Promise<void> {
  let command;
  try {
    command = parseCli(process.argv.slice(2));
  } catch (err: any) {
    console.error(`${err.message}\n\n${USAGE}`);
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
      console.error(`${err.message}\n\n${USAGE}`);
      process.exitCode = 2;
    } else {
      logger.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  }
}

main();
