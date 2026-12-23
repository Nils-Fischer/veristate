import { spawnSync } from "node:child_process";
import { expect, test } from "vite-plus/test";

const run = (...args: string[]) =>
  spawnSync(process.execPath, ["src/cli.ts", ...args], { encoding: "utf8" });

test("prints the result and sets the exit code", () => {
  const pass = run("check", "examples/checkout.ts");
  expect(pass.stdout).toMatch(/^PASS checkout: \d+ states/);
  expect(pass.status).toBe(0);

  const fail = run("check", "examples/checkout.ts", "tests/broken.ts");
  expect(fail.stdout).toContain("FAIL light: neverGreen\n  the rule is false\n  1. NEXT → green");
  expect(fail.status).toBe(1);

  expect(run("check", "src/fields.ts").status).toBe(2);
  expect(run("check").status).toBe(2);
});
