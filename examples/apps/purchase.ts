// Buy or restore a subscription, then tell the server, then save.
import { bool, machine, oneOf, text } from "../../src/index.ts";

const context = { source: oneOf("purchase", "restore"), charged: bool() };

const message = oneOf("none", "cancelled", "purchaseFailed", "restoreFailed", "nothingToRestore");

export interface PurchasePorts {
  purchase(option: string): Promise<{ status: "purchased" | "cancelled" | "failed" }>;
  restore(): Promise<{ status: "purchased" | "cancelled" | "failed" }>;
  reconcile(): Promise<{ status: "ok" | "inactive" | "failed" }>;
  save(): Promise<{ status: "ok" | "inactive" | "failed" }>;
}

const store = { status: oneOf("purchased", "cancelled", "failed") };

const server = { status: oneOf("ok", "inactive", "failed") };

export const purchase = (ports: PurchasePorts) =>
  machine({
    events: { PURCHASE: { option: text({ check: ["monthly"] }) }, RESTORE: {}, RETRY: {} },
    initial: { state: "idle", source: "purchase", charged: false, message: "none" },
    states: {
      idle: {
        data: { ...context, message },
        on: {
          PURCHASE: (data, { option }, to) => {
            data.source = "purchase";

            return to.purchasing({ option });
          },
          RESTORE: (data, _, to) => {
            data.source = "restore";

            return to.restoring();
          },
        },
      },
      purchasing: {
        data: { ...context, option: text({ check: ["monthly"] }) },
        run: {
          result: store,
          call: ({ option }) => ports.purchase(option),
          onSuccess: (data, { status }, to) => {
            if (status === "cancelled") return to.idle({ message: "cancelled" });

            if (status === "failed") return to.idle({ message: "purchaseFailed" });

            data.charged = true;

            return to.reconciling();
          },
          onError: (_, __, to) => to.idle({ message: "purchaseFailed" }),
        },
      },
      restoring: {
        data: context,
        run: {
          result: store,
          call: () => ports.restore(),
          onSuccess: (data, { status }, to) => {
            if (status === "purchased") return to.reconciling();

            return data.charged ? to.syncFailed() : to.idle({ message: "restoreFailed" });
          },
          onError: (data, _, to) =>
            data.charged ? to.syncFailed() : to.idle({ message: "restoreFailed" }),
        },
      },
      reconciling: {
        data: context,
        run: {
          result: server,
          call: () => ports.reconcile(),
          onSuccess: (data, { status }, to) => {
            if (status === "ok") return to.saving();

            if (status === "inactive" && !data.charged && data.source === "restore") {
              return to.idle({ message: "nothingToRestore" });
            }

            return to.syncFailed();
          },
          onError: "syncFailed",
        },
      },
      syncFailed: {
        data: context,
        on: {
          RETRY: "reconciling",
          RESTORE: (data, _, to) => {
            data.source = "restore";

            return to.restoring();
          },
        },
      },
      saving: {
        data: context,
        run: {
          result: server,
          call: () => ports.save(),
          onSuccess: (_, { status }, to) => {
            if (status === "ok") return to.done();

            return status === "inactive" ? to.syncFailed() : to.saveFailed();
          },
          onError: "saveFailed",
        },
      },
      saveFailed: { data: context, on: { RETRY: "saving" } },
      done: { data: context },
    },
    always: {
      // If the reply is lost, we do not know that we charged. There, the App Store itself refuses to
      // sell an active subscription again.
      noNewPurchaseAfterACharge: (s) =>
        (s.state !== "purchasing" && s.state !== "idle") || !s.charged,
    },
    leadsTo: {
      purchaseEnds: ["purchasing", ["idle", "done", "syncFailed", "saveFailed"]],
      restoreEnds: ["restoring", ["idle", "done", "syncFailed", "saveFailed"]],
    },
  });
