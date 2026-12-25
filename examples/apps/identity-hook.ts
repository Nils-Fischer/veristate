// An identity hook: anonymous user, billing identity, purchases.
// The original is three effects and three pieces of React state, not a machine.
import { int, machine } from "../../src/index.ts";

/** Users by number. 0 means none, and each new sign-in gets the next one. */
const user = int(0, 2);

export interface IdentityPorts {
  signIn(): Promise<{ user: number }>;
  /** Gives the billing identity of the user who is signed in. */
  ensureBilling(): Promise<void>;
}

/** `resets`: forget the billing identity when the user signs out, and offer a retry. */
export const identityHook = (ports: IdentityPorts, resets: boolean) =>
  machine({
    events: { SESSION: { user: int(0, 1) }, RETRY: {}, DELETE_ALL_DATA: {} },
    initial: { state: "sessionPending", user: 0, billing: 0 },
    states: {
      sessionPending: {
        data: { user, billing: user },
        on: {
          SESSION: (data, event, to) => {
            data.user = event.user;

            return data.user === 0 ? to.signingIn() : to.ensuring();
          },
        },
      },
      signingIn: {
        data: { user, billing: user },
        run: {
          result: { user: int(1, 2) },
          call: () => ports.signIn(),
          onSuccess: (data, result, to) => {
            data.user = result.user;

            // The second effect does nothing if there is a billing identity already.
            return data.billing === 0 ? to.ensuring() : to.ready();
          },
          onError: "signInFailed",
        },
      },
      signInFailed: {
        data: { user, billing: user },
        // A new sign-in would replace a user who is there already.
        on: { RETRY: (data, _, to) => (data.user === 0 ? to.signingIn() : to.ensuring()) },
      },
      ensuring: {
        data: { user, billing: user },
        run: {
          call: () => ports.ensureBilling(),
          onSuccess: (data, _, to) => {
            data.billing = data.user;

            return to.ready();
          },
          onError: (_, __, to) => (resets ? to.signInFailed() : to.spinner()),
        },
      },
      // The hook only logs the error. No effect runs again, so the screen keeps loading.
      spinner: { data: {} },
      ready: {
        data: { user, billing: user },
        on: {
          DELETE_ALL_DATA: (data, _, to) => {
            data.user = 0;

            if (resets) data.billing = 0;

            return to.signingIn();
          },
        },
      },
    },
    always: {
      keepsUser: (s) => s.state !== "signingIn" || s.user === 0,
      purchasesBelongToUser: (s) => s.state !== "ready" || s.billing === s.user,
    },
    leadsTo: { startEnds: ["ensuring", ["ready", "signInFailed"]] },
  });
