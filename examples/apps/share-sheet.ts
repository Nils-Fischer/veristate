// A Share extension: read a link, show it, send it.
import { bool, machine, oneOf } from "../../src/index.ts";

const message = {
  text: oneOf("cannotRead", "cannotSend", "shared", "alreadyBeingRead", "openTheApp"),
  openApp: bool(),
};

export interface SharePorts {
  prepare(): Promise<{ ok: boolean; openApp: boolean }>;
  send(): Promise<{ ok: boolean; openApp: boolean; extracting: boolean }>;
}

/** `automatic`: the action extension sends without a preview. */
export const shareSheet = (ports: SharePorts, automatic: boolean) =>
  machine({
    events: { SHARE: {}, OPEN_APP: {}, CLOSE: {} },
    initial: { state: "reading" },
    states: {
      reading: {
        data: {},
        run: {
          result: { ok: bool(), openApp: bool() },
          call: () => ports.prepare(),
          onSuccess: (_, { ok, openApp }, to) => {
            if (!ok) return to.message({ text: "cannotRead", openApp });

            return automatic ? to.sending() : to.preview();
          },
          onError: (_, __, to) => to.message({ text: "cannotRead", openApp: false }),
        },
        on: { CLOSE: "closed" },
      },
      preview: { data: {}, on: { SHARE: "sending", CLOSE: "closed" } },
      sending: {
        data: {},
        run: {
          result: { ok: bool(), openApp: bool(), extracting: bool() },
          call: () => ports.send(),
          onSuccess: (_, { ok, openApp, extracting }, to) => {
            if (!ok) return to.message({ text: "cannotSend", openApp });

            if (automatic) return to.message({ text: "shared", openApp: false });

            return extracting
              ? to.message({ text: "alreadyBeingRead", openApp: false })
              : to.closed();
          },
          onError: (_, __, to) => to.message({ text: "cannotSend", openApp: false }),
        },
        on: { CLOSE: "closed" },
      },
      message: {
        data: message,
        on: {
          CLOSE: "closed",
          OPEN_APP: (data) => {
            if (data.openApp) {
              data.text = "openTheApp";
              data.openApp = false;
            }
          },
        },
      },
      closed: { data: {} },
    },
    leadsTo: { shareEnds: ["sending", ["message", "closed"]] },
  });
