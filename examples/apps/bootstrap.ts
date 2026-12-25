// Sign-in, billing identity and purchases at app start.
// The auth client may report the same session more than once.
import { bool, machine, oneOf, text } from "../../src/index.ts";

const session = oneOf("pending", "missing", "established", "error");

const seen = { seen: session };

const identity = text({ check: ["user"] });

export interface BootstrapPorts {
  signIn(): Promise<void>;
  ensureIdentity(): Promise<{ identity: string }>;
  configurePurchases(identity: string): Promise<{ ok: boolean }>;
}

/** `fixed`: a retry keeps the session that is there, and a lost session starts again. */
export const bootstrap = (ports: BootstrapPorts, fixed: boolean) =>
  machine({
    events: { SESSION: { session }, RETRY: {} },
    initial: { state: "idle", seen: "pending" },
    states: {
      idle: {
        data: seen,
        on: {
          SESSION: (data, { session }, to) => {
            data.seen = session;

            if (session === "missing") return to.signingIn({ again: false });

            if (session === "established") return to.ensuringIdentity();

            if (session === "error") return to.failed({ failure: "auth" });
          },
        },
      },
      signingIn: {
        // `again`: there was a session already. The server rejects a second anonymous sign-in.
        data: { ...seen, again: bool() },
        run: {
          call: () => ports.signIn(),
          // The original waits for one more report, and its auth client does repeat it.
          onSuccess: (data, _, to) => {
            if (fixed && data.seen === "established") return to.ensuringIdentity();

            if (fixed && data.seen === "error") return to.failed({ failure: "auth" });

            return to.awaitingSession();
          },
          onError: (_, __, to) => to.failed({ failure: "auth" }),
        },
        on: {
          SESSION: (data, { session }) => {
            data.seen = session;
          },
        },
      },
      awaitingSession: {
        data: seen,
        on: {
          SESSION: (data, { session }, to) => {
            data.seen = session;

            if (session === "missing") return to.signingIn({ again: false });

            if (session === "established") return to.ensuringIdentity();

            if (session === "error") return to.failed({ failure: "auth" });
          },
        },
      },
      ensuringIdentity: {
        data: seen,
        run: {
          result: { identity },
          call: () => ports.ensureIdentity(),
          onSuccess: (_, { identity }, to) => to.configuringPurchases({ identity }),
          onError: (_, __, to) => to.failed({ failure: "identity" }),
        },
        on: {
          SESSION: (data, { session }, to) => {
            data.seen = session;

            // The original goes on without a session.
            if (fixed && session === "missing") return to.signingIn({ again: false });
          },
        },
      },
      configuringPurchases: {
        data: { ...seen, identity },
        run: {
          result: { ok: bool() },
          call: ({ identity }) => ports.configurePurchases(identity),
          onSuccess: (_, { ok }, to) => (ok ? to.ready() : to.failed({ failure: "purchases" })),
          onError: (_, __, to) => to.failed({ failure: "purchases" }),
        },
        on: {
          SESSION: (data, { session }, to) => {
            data.seen = session;

            // The original goes on without a session.
            if (fixed && session === "missing") return to.signingIn({ again: false });
          },
        },
      },
      ready: {
        data: { ...seen, identity },
        on: {
          SESSION: (data, { session }, to) => {
            data.seen = session;

            if (session === "missing") return to.idle();
          },
        },
      },
      failed: {
        data: { ...seen, failure: oneOf("auth", "identity", "purchases") },
        on: {
          RETRY: (data, _, to) => {
            const again = data.seen === "established";

            // An old error must not count against the new sign-in.
            return again && fixed
              ? to.ensuringIdentity()
              : to.signingIn({ again, seen: "pending" });
          },
          SESSION: (data, { session }, to) => {
            data.seen = session;

            if (session === "established") return to.ensuringIdentity();
          },
        },
      },
    },
    // An error does not stop the set-up: the client can fail to refresh a session that is still good.
    always: {
      readyHasSession: (s) => s.state !== "ready" || s.seen !== "missing",
      setUpHasSession: (s) => s.state !== "configuringPurchases" || s.seen !== "missing",
      waitsForNews: (s) =>
        s.state !== "awaitingSession" || (s.seen !== "established" && s.seen !== "error"),
      retryCanWork: (s) => s.state !== "signingIn" || !s.again,
    },
  });
