// Over-the-air updates: check, download, and reload only when nothing is at risk.
import { bool, type DataOf, int, machine } from "../../src/index.ts";

const work = {
  active: bool(),
  safe: bool(),
  pending: bool(),
  busy: bool(),
  requested: bool(),
  /** The last check is less than a minute old. */
  cooling: bool(),
  /** Two are enough to find a mix-up. The original keeps a set without a limit. */
  blockers: int(0, 2),
};

type Work = DataOf<typeof work>;

/** What every state does with outside facts. */
const facts = {
  ACTIVITY: (data: Work, { active }: { active: boolean }) => {
    data.requested ||= active && !data.active;
    data.active = active;
  },
  NATIVE: (data: Work, event: { busy: boolean; pending: boolean; recent: boolean }) => {
    data.busy = event.busy;
    data.pending ||= event.pending;
    data.cooling ||= event.recent;
  },
  SAFETY: (data: Work, { safe }: { safe: boolean }) => {
    data.safe = safe;
  },
  COOLED: (data: Work) => {
    data.cooling = false;
  },
  BLOCK: (data: Work) => {
    if (data.blockers < 2) data.blockers += 1;
  },
  RELEASE: (data: Work) => {
    if (data.blockers > 0) data.blockers -= 1;
  },
};

/** Starts a check if one is due. `idle` must do this on entry and after every fact. */
const next = <X, Y>(data: Work, to: { checking(): X }, otherwise: () => Y) => {
  if (!data.requested || !data.active || data.busy) return otherwise();

  data.requested = false;

  if (data.pending || data.cooling) return otherwise();

  data.cooling = true;

  return to.checking();
};

const stay = () => {};

const canApply = (data: Work) =>
  data.active && data.safe && data.pending && !data.busy && data.blockers === 0;

export interface UpdatePorts {
  check(): Promise<{ isAvailable: boolean; isRollBackToEmbedded: boolean }>;
  download(): Promise<{ isNew: boolean; isRollBackToEmbedded: boolean }>;
  reload(): Promise<void>;
}

export const updates = (ports: UpdatePorts) =>
  machine({
    events: {
      ACTIVITY: { active: bool() },
      NATIVE: { busy: bool(), pending: bool(), recent: bool() },
      SAFETY: { safe: bool() },
      COOLED: {},
      BLOCK: {},
      RELEASE: {},
      APPLY: {},
    },
    initial: {
      state: "idle",
      active: false,
      safe: false,
      pending: false,
      busy: true,
      requested: true,
      cooling: false,
      blockers: 0,
    },
    states: {
      idle: {
        data: work,
        on: {
          ACTIVITY: (data, event, to) => {
            const returns = event.active && !data.active;
            facts.ACTIVITY(data, event);

            return returns && canApply(data) ? to.reloading() : next(data, to, stay);
          },
          NATIVE: (data, event, to) => {
            facts.NATIVE(data, event);

            return next(data, to, stay);
          },
          SAFETY: (data, event, to) => {
            facts.SAFETY(data, event);

            return next(data, to, stay);
          },
          COOLED: facts.COOLED,
          BLOCK: (data, _, to) => {
            facts.BLOCK(data);

            return next(data, to, stay);
          },
          RELEASE: (data, _, to) => {
            facts.RELEASE(data);

            return next(data, to, stay);
          },
          APPLY: (data, _, to) => (canApply(data) ? to.reloading() : undefined),
        },
      },
      checking: {
        data: work,
        run: {
          result: { isAvailable: bool(), isRollBackToEmbedded: bool() },
          call: () => ports.check(),
          onSuccess: (data, { isAvailable, isRollBackToEmbedded }, to) => {
            if (isAvailable || isRollBackToEmbedded) return to.downloading();

            data.cooling = true;

            return next(data, to, to.idle);
          },
          onError: (data, _, to) => {
            data.cooling = true;

            return next(data, to, to.idle);
          },
        },
        on: facts,
      },
      downloading: {
        data: work,
        run: {
          result: { isNew: bool(), isRollBackToEmbedded: bool() },
          call: () => ports.download(),
          onSuccess: (data, { isNew, isRollBackToEmbedded }, to) => {
            data.cooling = true;
            data.pending ||= isNew || isRollBackToEmbedded;

            return next(data, to, to.idle);
          },
          onError: (data, _, to) => {
            data.cooling = true;

            return next(data, to, to.idle);
          },
        },
        on: facts,
      },
      reloading: {
        data: work,
        run: {
          call: () => ports.reload(),
          onSuccess: "reloaded",
          onError: (data, _, to) => next(data, to, to.idle),
        },
        on: { ...facts, BLOCK: undefined },
      },
      reloaded: { data: {} },
    },
    always: {
      // Not `safe`: it can change after the reload has begun, and then nothing can stop the reload.
      reloadLosesNoWork: (s) => s.state !== "reloading" || (s.pending && s.blockers === 0),
    },
    leadsTo: {
      checkEnds: ["checking", ["downloading", "idle"]],
      reloadEnds: ["reloading", ["reloaded", "idle"]],
    },
  });
