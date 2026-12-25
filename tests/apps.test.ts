import { expect, test } from "vite-plus/test";
import { accountDeletion } from "../examples/apps/account-deletion.ts";
import { alarmGate } from "../examples/apps/alarm-gate.ts";
import { bootstrap } from "../examples/apps/bootstrap.ts";
import { boundedBootstrap } from "../examples/apps/bounded-bootstrap.ts";
import { extraction } from "../examples/apps/extraction.ts";
import { filterEditor } from "../examples/apps/filter-editor.ts";
import { filterGate } from "../examples/apps/filter-gate.ts";
import { gate } from "../examples/apps/gate.ts";
import { identityHook } from "../examples/apps/identity-hook.ts";
import { lightOnboarding } from "../examples/apps/light-onboarding.ts";
import {
  alarmOnboarding,
  filterOnboarding,
  permissionOnboarding,
} from "../examples/apps/onboardings.ts";
import { purchase } from "../examples/apps/purchase.ts";
import { pushupCounter } from "../examples/apps/pushup-counter.ts";
import { serverProcess } from "../examples/apps/server-process.ts";
import { shareSheet } from "../examples/apps/share-sheet.ts";
import { updates } from "../examples/apps/updates.ts";
import { check } from "../src/index.ts";

// SAFETY: the checker never runs a call, so no example uses its ports here.
const ports = undefined as never;

test.each([
  ["account deletion", accountDeletion(ports)],
  ["alarm gate", alarmGate(ports)],
  ["bootstrap", bootstrap(ports, true)],
  ["bounded bootstrap", boundedBootstrap(ports)],
  ["extraction", extraction],
  ["filter editor", filterEditor(ports, true)],
  ["filter gate", filterGate(ports)],
  ["gate", gate(ports, "unavailable")],
  ["identity hook", identityHook(ports, true)],
  ["light onboarding", lightOnboarding(ports)],
  ["alarm onboarding", alarmOnboarding],
  ["filter onboarding", filterOnboarding],
  ["permission onboarding", permissionOnboarding],
  ["purchase", purchase(ports)],
  ["push-up counter", pushupCounter],
  ["server process", serverProcess(ports, true)],
  ["share sheet", shareSheet(ports, false)],
  ["share sheet without preview", shareSheet(ports, true)],
  ["updates", updates(ports)],
])("%s keeps its rules", (_, app) => {
  expect(check(app)).toMatchObject({ status: "pass" });
});

test.each([
  ["a retry signs in twice", bootstrap(ports, false), "retryCanWork"],
  ["a buyer sees the paywall", gate(ports, "subscription"), "paywallOnlyAfterClearNo"],
  ["an old identity stays", identityHook(ports, false), "purchasesBelongToUser"],
  ["an edit is lost", filterEditor(ports, false), "leavesNothingUnsaved"],
  ["a retry waits for a dead server", serverProcess(ports, false), "startingMeansAlive"],
])("finds a bug of the original: %s", (_, app, rule) => {
  expect(check(app)).toMatchObject({
    status: "fail",
    failures: expect.arrayContaining([expect.objectContaining({ rule })]),
  });
});
