// Starts a local server as a child process and waits until it answers.
import { bool, machine, oneOf } from "../../src/index.ts";

/** What the window shows, and if the child process lives. */
const shown = { shown: oneOf("starting", "failed"), alive: bool() };

export interface ServerPorts {
  /** Starts the child and polls it for up to 90 s. */
  launch(): Promise<{ ok: boolean }>;
}

/** `restarts`: a retry stops the old wait and launches again. */
export const serverProcess = (ports: ServerPorts, restarts: boolean) =>
  machine({
    events: { EXIT: {}, RETRY: {} },
    initial: { state: "waiting", shown: "starting", alive: true },
    states: {
      waiting: {
        data: shown,
        run: {
          result: { ok: bool() },
          call: () => ports.launch(),
          onSuccess: (data, { ok }, to) => (ok && data.alive ? to.ready() : to.failed()),
          onError: "failed",
        },
        on: {
          EXIT: (data) => {
            data.alive = false;
            data.shown = "failed";
          },
          // The window offers "retry" only if it shows a failure.
          RETRY: (data, _, to) => {
            if (data.shown !== "failed") return;

            data.shown = "starting";

            // The original joins the wait that is still going on, for a child that is dead.
            if (!restarts) return;

            data.alive = true;

            return to.waiting();
          },
        },
      },
      ready: { data: {}, on: { EXIT: "failed" } },
      failed: {
        data: {},
        on: { RETRY: (_, __, to) => to.waiting({ shown: "starting", alive: true }) },
      },
    },
    always: {
      startingMeansAlive: (s) => s.state !== "waiting" || s.shown !== "starting" || s.alive,
    },
  });
