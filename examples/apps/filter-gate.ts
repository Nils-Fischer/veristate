// What to show after start: a saved search filter, a draft, a paywall.
import { bool, type DataOf, machine, oneOf } from "../../src/index.ts";

const kind = oneOf("entitled", "unentitled", "unavailable");

/** `filter`: a filter exists. `onboarded`: the onboarding ran in this session. */
const context = { kind, filter: bool(), onboarded: bool() };

const facts = {
  ok: bool(),
  timedOut: bool(),
  kind,
  trialEligible: bool(),
  filter: bool(),
  draft: bool(),
};

const variant = oneOf("introductory", "resubscribe");

export interface FilterGatePorts {
  /** Also reads if there is a finished draft, because handlers cannot read storage. */
  facts(refresh: boolean): Promise<DataOf<typeof facts>>;
  saveDraft(): Promise<{ status: "saved" | "inactive" | "failed" }>;
  promptState(): Promise<{ asked: boolean; enabled: boolean }>;
  requestNotifications(): Promise<{ ok: boolean; enabled: boolean }>;
}

const bought = <X, Y>(data: DataOf<typeof context>, to: { mainIdle(): X; permissions(): Y }) => {
  const returns = !data.onboarded && data.filter;
  data.kind = "entitled";
  data.filter = true;

  if (!returns) return to.permissions();

  data.onboarded = false;

  return to.mainIdle();
};

export const filterGate = (ports: FilterGatePorts) =>
  machine({
    events: {
      ONBOARDED: {},
      RETRY: {},
      FOREGROUND: {},
      PURCHASED: {},
      RESTORED: {},
      INACTIVE: {},
      ACTIVATED: {},
      CONTINUE: {},
    },
    initial: { state: "access", kind: "unavailable", filter: false, onboarded: false },
    states: {
      access: {
        data: context,
        run: {
          result: facts,
          call: () => ports.facts(false),
          onSuccess: (data, facts, to) => {
            if (facts.timedOut) return to.timedOut();

            if (!facts.ok || facts.kind === "unavailable") return to.unavailable();

            data.kind = facts.kind;
            data.filter = facts.filter;

            const variant =
              facts.kind === "unentitled" && facts.trialEligible ? "introductory" : "resubscribe";

            if (facts.kind === "entitled" && facts.filter) {
              data.onboarded = false;

              return to.mainIdle({ variant });
            }

            if (facts.kind === "entitled" && facts.draft) {
              data.filter = true;
              data.onboarded = true;

              return to.savingDraft({ variant });
            }

            return facts.filter ? to.subscription({ variant }) : to.onboarding({ variant });
          },
          onError: "unavailable",
        },
      },
      timedOut: { data: context, on: { RETRY: "access" } },
      unavailable: { data: context, on: { RETRY: "access" } },
      onboarding: {
        data: { ...context, variant },
        on: {
          ONBOARDED: (data, _, to) => {
            data.filter = true;
            data.onboarded = true;

            return data.kind === "entitled" ? to.savingDraft() : to.subscription();
          },
        },
      },
      savingDraft: {
        data: { ...context, variant },
        run: {
          result: { status: oneOf("saved", "inactive", "failed") },
          call: () => ports.saveDraft(),
          onSuccess: (data, { status }, to) => {
            if (status === "saved") return to.permissions();

            if (status === "failed") return to.saveFailed();

            data.kind = "unentitled";

            return to.subscription();
          },
          onError: "saveFailed",
        },
      },
      saveFailed: { data: { ...context, variant }, on: { RETRY: "savingDraft" } },
      subscription: {
        data: { ...context, variant },
        on: {
          PURCHASED: (data, _, to) => bought(data, to),
          RESTORED: (data, _, to) => bought(data, to),
        },
      },
      permissions: {
        data: { ...context, variant },
        run: {
          result: { asked: bool(), enabled: bool() },
          call: () => ports.promptState(),
          onSuccess: (_, { asked, enabled }, to) =>
            asked ? to.celebration({ enabled }) : to.invitation({ failed: false }),
          onError: (_, __, to) => to.invitation({ failed: false }),
        },
      },
      invitation: {
        data: { ...context, variant, failed: bool() },
        on: { CONTINUE: "requestingNotifications" },
      },
      requestingNotifications: {
        data: { ...context, variant },
        run: {
          result: { ok: bool(), enabled: bool() },
          call: () => ports.requestNotifications(),
          onSuccess: (_, { ok, enabled }, to) =>
            ok ? to.celebration({ enabled }) : to.invitation({ failed: true }),
          onError: (_, __, to) => to.invitation({ failed: true }),
        },
      },
      celebration: {
        data: { ...context, variant, enabled: bool() },
        on: {
          ACTIVATED: (data, _, to) => {
            data.onboarded = false;

            return to.mainIdle();
          },
        },
      },
      mainIdle: {
        data: { ...context, variant },
        on: {
          FOREGROUND: "mainRefreshing",
          INACTIVE: (data, _, to) => {
            data.kind = "unentitled";

            return to.subscription();
          },
        },
      },
      mainRefreshing: {
        data: { ...context, variant },
        run: {
          result: facts,
          call: () => ports.facts(true),
          onSuccess: (data, facts, to) => {
            if (facts.timedOut || !facts.ok || facts.kind !== "unentitled") return to.mainIdle();

            data.kind = facts.kind;
            data.filter = facts.filter;
            data.variant = facts.trialEligible ? "introductory" : "resubscribe";

            return to.subscription();
          },
          onError: "mainIdle",
        },
        on: {
          INACTIVE: (data, _, to) => {
            data.kind = "unentitled";

            return to.subscription();
          },
        },
      },
    },
    always: {
      appNeedsFilterAndAccess: (s) =>
        (s.state !== "mainIdle" && s.state !== "mainRefreshing") ||
        (s.filter && s.kind === "entitled"),
      savesOnlyAFilter: (s) => s.state !== "savingDraft" || s.filter,
      noPaywallWithAccess: (s) => s.state !== "subscription" || s.kind === "unentitled",
    },
    leadsTo: {
      startEnds: [
        "access",
        ["mainIdle", "savingDraft", "subscription", "onboarding", "unavailable", "timedOut"],
      ],
    },
  });
