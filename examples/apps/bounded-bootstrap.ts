// App start with a time limit for each step. It fixes the start that bootstrap.ts
// shows.
import { bool, type DataOf, int, machine, nullable, oneOf } from "../../src/index.ts";
import { sleep } from "./sleep.ts";

const WAIT = 15_000;

/** Two people are enough to find a mix-up. */
const user = nullable(int(1, 2));

/** `user`: whom we start for. `observed`: whom the session hook reports now. */
const people = { user, observed: user, identity: user };

type People = DataOf<typeof people>;

const session = oneOf("pending", "missing", "established", "error");

const reported = ({ session, user }: { session: string; user: number }) =>
  session === "established" ? user : null;

const forget = (data: People) => {
  data.user = null;
  data.identity = null;
};

/** What most states do with a session report. */
const onSession = <X>(
  data: People,
  event: { session: string; user: number },
  to: {
    signingIn(): X;
    awaitingSession(): X;
    ensuringIdentity(): X;
    failed(data: { failure: "auth" }): X;
  },
) => {
  data.observed = reported(event);

  if (event.session === "error") return to.failed({ failure: "auth" });

  if (event.session === "missing") {
    forget(data);

    return to.signingIn();
  }

  if (event.session === "pending") {
    if (data.user === null) return;

    forget(data);

    return to.awaitingSession();
  }

  if (data.user === event.user) return;

  data.user = event.user;
  data.identity = null;

  return to.ensuringIdentity();
};

/** Sign-in and refresh finish first. The hook reports again after them. */
const onlyObserve = (data: People, event: { session: string; user: number }) => {
  data.observed = reported(event);
};

const sessionFailed = <X>(_: People, to: { failed(data: { failure: "session" }): X }) =>
  to.failed({ failure: "session" });

export interface BoundedPorts {
  signIn(): Promise<{ ok: boolean }>;
  refetchSession(): Promise<{ ok: boolean }>;
  ensureIdentity(): Promise<{ ok: boolean; identity: number }>;
  configurePurchases(identity: number | null): Promise<{ ok: boolean }>;
}

export const boundedBootstrap = (ports: BoundedPorts) =>
  machine({
    events: { SESSION: { session, user: int(1, 2) }, RETRY: {}, STALE: {} },
    initial: { state: "idle", user: null, observed: null, identity: null },
    states: {
      idle: {
        data: people,
        on: { SESSION: onSession },
      },
      signingIn: {
        data: people,
        run: {
          result: { ok: bool() },
          call: () => ports.signIn(),
          onSuccess: (_, { ok }, to) =>
            ok ? to.refreshingSession() : to.failed({ failure: "auth" }),
          onError: (_, __, to) => to.failed({ failure: "auth" }),
        },
        on: { SESSION: onlyObserve },
      },
      refreshingSession: {
        data: people,
        run: {
          result: { ok: bool() },
          call: () => ports.refetchSession(),
          onSuccess: (data, { ok }, to) => {
            if (!ok) return to.failed({ failure: "session" });

            forget(data);

            return to.awaitingSession();
          },
          onError: (_, __, to) => to.failed({ failure: "session" }),
        },
        on: { SESSION: onlyObserve },
      },
      awaitingSession: {
        data: people,
        on: { SESSION: onSession },
      },
      ensuringIdentity: {
        data: people,
        run: {
          result: { ok: bool(), identity: int(1, 2) },
          call: () => ports.ensureIdentity(),
          onSuccess: (data, { ok, identity }, to) => {
            if (data.observed !== data.user) {
              forget(data);

              return to.awaitingSession();
            }

            if (!ok) return to.failed({ failure: "identity" });

            if (identity !== data.user) return to.convergingSession();

            data.identity = identity;

            return to.configuringPurchases();
          },
          onError: (_, __, to) => to.failed({ failure: "identity" }),
        },
        on: {
          SESSION: (data, event, to) => {
            if (event.session !== "missing") return onSession(data, event, to);

            data.observed = null;
            forget(data);

            return to.awaitingSession();
          },
        },
      },
      // The two auth clients name different users. Wait until they agree.
      convergingSession: {
        data: people,
        run: {
          result: { ok: bool() },
          call: async (_, { signal }) => {
            const result = await ports.refetchSession();

            if (result.ok) await sleep(250, signal);

            return result;
          },
          onSuccess: (_, { ok }, to) =>
            ok ? to.ensuringIdentity() : to.failed({ failure: "session" }),
          onError: (_, __, to) => to.failed({ failure: "session" }),
        },
        on: {
          SESSION: (data, event, to) => {
            if (event.session !== "missing") return onSession(data, event, to);

            data.observed = null;
            forget(data);

            return to.awaitingSession();
          },
        },
      },
      configuringPurchases: {
        data: people,
        run: {
          result: { ok: bool() },
          call: ({ identity }) => ports.configurePurchases(identity),
          onSuccess: (data, { ok }, to) => {
            if (data.observed !== data.user) {
              forget(data);

              return to.awaitingSession();
            }

            return ok ? to.ready() : to.failed({ failure: "purchases" });
          },
          onError: (_, __, to) => to.failed({ failure: "purchases" }),
        },
        on: { SESSION: onSession, STALE: "configuringPurchases" },
      },
      ready: { data: people, on: { SESSION: onSession, STALE: "configuringPurchases" } },
      failed: {
        data: { ...people, failure: oneOf("auth", "session", "identity", "purchases") },
        on: {
          SESSION: onSession,
          RETRY: (data, _, to) => {
            forget(data);

            return to.refreshingSession();
          },
        },
      },
    },
    // Clients that disagree again and again cannot hold up the start, because the clock runs on.
    deadlines: {
      start: { states: ["idle"], ms: WAIT, onTimeout: sessionFailed },
      signIn: {
        states: ["signingIn"],
        ms: WAIT,
        onTimeout: (_, to) => to.failed({ failure: "auth" }),
      },
      refresh: { states: ["refreshingSession"], ms: WAIT, onTimeout: sessionFailed },
      session: { states: ["awaitingSession"], ms: WAIT, onTimeout: sessionFailed },
      identity: {
        states: ["ensuringIdentity", "convergingSession"],
        ms: WAIT,
        onTimeout: sessionFailed,
      },
      purchases: {
        states: ["configuringPurchases"],
        ms: WAIT,
        onTimeout: (_, to) => to.failed({ failure: "purchases" }),
      },
    },
    always: {
      purchasesBelongToUser: (s) =>
        s.state !== "ready" || (s.user !== null && s.identity === s.user && s.observed === s.user),
    },
    leadsTo: {
      identitySettles: ["ensuringIdentity", ["configuringPurchases", "awaitingSession", "failed"]],
      purchasesSettle: [
        "configuringPurchases",
        ["ready", "ensuringIdentity", "awaitingSession", "signingIn", "failed"],
      ],
    },
  });
