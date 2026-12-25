// Deletes an account in steps. The original is a hook with a long async function.
import { bool, int, machine } from "../../src/index.ts";

const progress = { data: bool(), auth: bool() };

const steps = ["signOut", "legacy", "storage", "purchases", "analytics"] as const;

const work = { ...progress, step: int(0, steps.length), warning: bool() };

export interface DeletionPorts {
  deleteData(): Promise<{ ok: boolean }>;
  deleteAuth(): Promise<{ ok: boolean }>;
  cleanUp(step: (typeof steps)[number]): Promise<{ ok: boolean }>;
}

export const accountDeletion = (ports: DeletionPorts) =>
  machine({
    events: { DELETE: {} },
    initial: { state: "settings", data: false, auth: false },
    states: {
      settings: { data: progress, on: { DELETE: "deletingData" } },
      deletingData: {
        data: progress,
        run: {
          result: { ok: bool() },
          call: () => ports.deleteData(),
          onSuccess: (progress, { ok }, to) => {
            if (!ok) return to.settings();

            progress.data = true;

            return to.deletingAuth();
          },
          onError: "settings",
        },
      },
      deletingAuth: {
        data: progress,
        run: {
          result: { ok: bool() },
          call: () => ports.deleteAuth(),
          onSuccess: (progress, { ok }, to) => {
            if (!ok) return to.settings();

            progress.auth = true;

            return to.cleaningUp({ step: 0, warning: false });
          },
          onError: "settings",
        },
      },
      // The account is gone. A step that fails or hangs must not stop the others.
      cleaningUp: {
        data: work,
        run: {
          result: { ok: bool() },
          timeout: 15_000,
          call: ({ step }) => ports.cleanUp(steps[step] ?? "analytics"),
          onSuccess: (work, { ok }, to) => {
            work.warning ||= !ok;
            work.step += 1;

            return work.step === steps.length ? to.deleted() : to.cleaningUp();
          },
          onError: (work, _, to) => {
            work.warning = true;
            work.step += 1;

            return work.step === steps.length ? to.deleted() : to.cleaningUp();
          },
        },
      },
      deleted: { data: work },
    },
    always: {
      deletedMeansAll: (s) => s.state !== "deleted" || (s.data && s.auth && s.step === 5),
      accountGoesLast: (s) => !s.auth || s.data,
    },
    leadsTo: { deletionEnds: ["deletingData", ["settings", "deleted"]] },
  });
