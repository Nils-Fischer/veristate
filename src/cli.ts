#!/usr/bin/env node
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { type CheckResult, check, type Failure } from "./check.ts";
import type { Machine } from "./machine.ts";

const USAGE = "Usage: veristate check <file...> [--max-states <n>]";

/** Exit codes: 0 all pass, 1 a rule fails, 2 the check could not finish. */
async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { "max-states": { type: "string" }, help: { type: "boolean", short: "h" } },
  });

  const [command, ...files] = positionals;

  if (values.help) {
    console.log(USAGE);

    return 0;
  }

  const maxStates = Number(values["max-states"] ?? 200_000);

  if (
    command !== "check" ||
    files.length === 0 ||
    !Number.isSafeInteger(maxStates) ||
    maxStates < 1
  ) {
    console.error(USAGE);

    return 2;
  }

  let code = 0;

  for (const file of files) {
    try {
      code = Math.max(code, await checkFile(file, maxStates));
    } catch (error) {
      console.error(`${file}:`, error);
      code = 2;
    }
  }

  return code;
}

async function checkFile(file: string, maxStates: number): Promise<number> {
  const exports: Record<string, Machine> = await import(pathToFileURL(resolve(file)).href);

  const machines = Object.entries(exports).filter(([, value]) => Object(value).definition?.states);

  if (machines.length === 0) throw new Error("exports no machine");

  let code = 0;

  for (const [name, machine] of machines) {
    const result = check(machine, { maxStates });
    console.log(format(name, result));

    if (result.status === "incomplete" || (result.status === "fail" && !result.complete)) code = 2;
    else if (result.status === "fail") code = Math.max(code, 1);
  }

  return code;
}

function format(name: string, result: CheckResult): string {
  switch (result.status) {
    case "pass":
      return [
        `PASS ${name}: ${result.states} states`,
        ...result.notes.map((note) => `  note: ${note}`),
      ].join("\n");
    case "incomplete":
      return `INCOMPLETE ${name}: stopped after ${result.states} states. No error so far. Limit the data, or raise --max-states`;
    case "fail":
      return [
        ...result.failures.map((failure) => formatFailure(name, failure)),
        ...(result.complete
          ? []
          : [`INCOMPLETE ${name}: stopped after ${result.states} states, so there can be more`]),
      ].join("\n");
  }
}

function formatFailure(name: string, { rule, reason, trace, repeats }: Failure): string {
  return [
    `FAIL ${name}: ${rule}`,
    `  ${reason}`,
    ...[...trace, ...repeats].map((label, i) => {
      const loop = i === trace.length ? "  (from here it can repeat forever)" : "";

      return `  ${i + 1}. ${label}${loop}`;
    }),
  ].join("\n");
}

let code = 2;

try {
  code = await main();
} catch (error) {
  console.error(error);
}

// The checked file may have open timers or connections, so exit once the output is written.
process.stderr.write("", () => process.stdout.write("", () => process.exit(code)));
