// What to show after start, with an alarm permission.
import { bool, machine, oneOf } from "../../src/index.ts";

const access = { kind: oneOf("entitled", "unentitled", "unavailable"), trialEligible: bool() };

const variant = oneOf("introductory", "resubscribe");

export interface AlarmGatePorts {
  resolveAccess(): Promise<{
    kind: "entitled" | "unentitled" | "unavailable";
    trialEligible: boolean;
  }>;
  alarmPermission(): Promise<{
    status: "notDetermined" | "authorized" | "denied" | "deferred";
  }>;
  notificationPrompt(): Promise<{ asked: boolean }>;
}

export const alarmGate = (ports: AlarmGatePorts, onboarded = false) =>
  machine({
    events: {
      ONBOARDED: {},
      RETRY: {},
      PURCHASED: {},
      RESTORED: {},
      CONTINUE: {},
      ALARM_AUTHORIZED: {},
      ALARM_DENIED: {},
      ALARM_SKIPPED: {},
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
      subscription: {
        data: { variant, reason: access.kind },
        on: { PURCHASED: "reconciling", RESTORED: "reconciling" },
      },
      reconciling: {
        data: {},
        run: {
          result: access,
          call: () => ports.resolveAccess(),
          onSuccess: (_, { kind }, to) =>
            kind === "entitled" ? to.celebration() : to.unavailable(),
          onError: "unavailable",
        },
      },
      celebration: { data: {}, on: { CONTINUE: "permissions" } },
      permissions: {
        data: {},
        run: {
          result: { status: oneOf("notDetermined", "authorized", "denied", "deferred") },
          call: () => ports.alarmPermission(),
          onSuccess: (_, { status }, to) => {
            if (status === "notDetermined") return to.alarmRequest();

            return status === "denied" ? to.alarmSettings() : to.notifications();
          },
          onError: "main",
        },
      },
      alarmRequest: {
        data: {},
        on: {
          ALARM_AUTHORIZED: "notifications",
          ALARM_DENIED: "alarmSettings",
          ALARM_SKIPPED: "notifications",
        },
      },
      alarmSettings: {
        data: {},
        on: { ALARM_AUTHORIZED: "notifications", ALARM_SKIPPED: "notifications" },
      },
      notifications: {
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
