// A whole app from parts. Each part is a machine that knows nothing about the ones around it.
// The app says where each end of a part leads.

import { bool, machine, nullable, oneOf, text } from "../../src/index.ts";

export interface Services {
  whatIsNext: () => Promise<"onboarding" | "paywall" | "home">;
  saveName: (name: string | null) => Promise<void>;
  buy: () => Promise<"purchased" | "cancelled" | "failed">;
  /** Did the purchase reach our server? */
  isEntitled: () => Promise<boolean>;
  signOut: () => Promise<void>;
}

const answers = { name: nullable(text()) };

const createOnboarding = ({ saveName }: Services) =>
  machine({
    events: { NEXT: {}, BACK: {}, NAME: { name: text() } },
    initial: { state: "intro", name: null },
    states: {
      intro: { data: answers, on: { NEXT: "details" } },
      details: {
        data: answers,
        on: {
          BACK: "intro",
          NAME: (data, { name }) => {
            data.name = name;
          },
          NEXT: "saving",
        },
      },
      saving: {
        data: answers,
        run: {
          timeout: 10_000,
          call: ({ name }) => saveName(name),
          onSuccess: "done",
          onError: "details",
        },
      },
      done: { data: {} },
    },
    leadsTo: { savingEnds: ["saving", ["done", "details"]] },
  });

const createPaywall = ({ buy, isEntitled }: Services) =>
  machine({
    events: { BUY: {}, CLOSE: {}, RETRY: {} },
    initial: { state: "offer", failed: false },
    states: {
      offer: { data: { failed: bool() }, on: { BUY: "buying", CLOSE: "closed" } },
      buying: {
        data: {},
        run: {
          result: { status: oneOf("purchased", "cancelled", "failed") },
          call: async () => ({ status: await buy() }),
          onSuccess: (_, { status }, to) =>
            status === "purchased" ? to.confirming() : to.offer({ failed: status === "failed" }),
          // The person may have paid.
          onError: "confirming",
        },
      },
      confirming: {
        data: {},
        run: {
          result: { entitled: bool() },
          timeout: 10_000,
          call: async () => ({ entitled: await isEntitled() }),
          onSuccess: (_, { entitled }, to) => (entitled ? to.paid() : to.offer({ failed: true })),
          onError: "unknown",
        },
      },
      unknown: { data: {}, on: { RETRY: "confirming" } },
      paid: { data: {} },
      closed: { data: {} },
    },
    leadsTo: { purchaseEnds: ["buying", ["paid", "offer", "unknown"]] },
  });

const createHome = ({ signOut }: Services) =>
  machine({
    events: { OPEN_SETTINGS: {}, BACK: {}, UPGRADE: {}, SIGN_OUT: {} },
    initial: { state: "main" },
    states: {
      main: { data: {}, on: { OPEN_SETTINGS: "settings" } },
      settings: { data: {}, on: { BACK: "main", UPGRADE: "upgrading", SIGN_OUT: "signingOut" } },
      signingOut: {
        data: {},
        run: { timeout: 10_000, call: signOut, onSuccess: "signedOut", onError: "settings" },
      },
      upgrading: { data: {} },
      signedOut: { data: {} },
    },
  });

export const createApp = (services: Services) => {
  const paywall = createPaywall(services);

  return machine({
    machines: {
      onboarding: createOnboarding(services),
      paywall,
      home: createHome(services),
      // The same machine again. It leads somewhere else.
      upgrade: paywall,
    },
    connect: {
      "onboarding.done": "checking",
      "paywall.paid": "home",
      "paywall.closed": "home",
      "home.upgrading": "upgrade",
      "home.signedOut": "onboarding",
      "upgrade.paid": (_, to) => to.home.settings(),
      "upgrade.closed": (_, to) => to.home.settings(),
    },
    events: { RETRY: {} },
    initial: { state: "checking" },
    states: {
      checking: {
        data: {},
        run: {
          result: { next: oneOf("onboarding", "paywall", "home") },
          timeout: 10_000,
          call: async () => ({ next: await services.whatIsNext() }),
          onSuccess: (_, { next }, to) => to[next](),
          onError: "failed",
        },
      },
      failed: { data: {}, on: { RETRY: "checking" } },
    },
    leadsTo: {
      checkEnds: ["checking", ["failed", "onboarding.intro", "paywall.offer", "home.main"]],
      // A rule over two machines.
      paidOpensHome: ["paywall.paid", ["home.main"]],
    },
  });
};
