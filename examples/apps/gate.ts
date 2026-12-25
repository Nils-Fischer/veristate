// What to show after start: onboarding, paywall or app.
import { bool, machine, oneOf } from "../../src/index.ts";

const access = { kind: oneOf("entitled", "unentitled", "unavailable"), trialEligible: bool() };

const variant = oneOf("introductory", "resubscribe");

type Access = { kind: "entitled" | "unentitled" | "unavailable"; trialEligible: boolean };

export interface GatePorts {
  resolveAccess(): Promise<Access>;
  notificationPrompt(): Promise<{ asked: boolean }>;
}

/** `offline`: where a buyer lands if the server cannot be reached after the purchase. */
export const gate = (
  ports: GatePorts,
  offline: "subscription" | "unavailable",
  onboarded = false,
) =>
  machine({
    events: {
      ONBOARDED: {},
      RETRY: {},
      PURCHASED: {},
      RESTORED: {},
      ACTIVATED: {},
      ANSWERED: {},
    },
    initial: { state: onboarded ? "access" : "onboarding" },
    states: {
      onboarding: { data: {}, on: { ONBOARDED: "access" } },
      access: {
        data: {},
        run: {
          result: access,
          call: () => ports.resolveAccess(),
          onSuccess: (_, { kind, trialEligible }, to) => {
            if (kind === "entitled") return to.permissions();

            if (kind === "unavailable") return to.unavailable();

            return to.subscription({
              variant: trialEligible ? "introductory" : "resubscribe",
              reason: kind,
            });
          },
          onError: "unavailable",
        },
      },
      unavailable: { data: {}, on: { RETRY: "access" } },
      // `reason` is only for the rule below: what the last access check said.
      subscription: {
        data: { variant, reason: access.kind },
        on: { PURCHASED: "reconciling", RESTORED: "reconciling" },
      },
      reconciling: {
        data: { variant },
        run: {
          result: access,
          call: () => ports.resolveAccess(),
          onSuccess: (_, { kind }, to) => {
            if (kind === "entitled") return to.celebration();

            if (kind === "unavailable" && offline === "unavailable") return to.unavailable();

            return to.subscription({ reason: kind });
          },
          onError: "unavailable",
        },
      },
      celebration: { data: {}, on: { ACTIVATED: "permissions" } },
      permissions: {
        data: {},
        run: {
          result: { asked: bool() },
          call: () => ports.notificationPrompt(),
          onSuccess: (_, { asked }, to) => (asked ? to.main() : to.invitation()),
          onError: "main",
        },
      },
      invitation: { data: {}, on: { ANSWERED: "main" } },
      main: { data: {} },
    },
    always: {
      paywallOnlyAfterClearNo: (s) => s.state !== "subscription" || s.reason === "unentitled",
    },
  });
