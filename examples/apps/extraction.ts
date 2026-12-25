// The life of a shared link on the server. Old runs can answer late.
import { bool, type DataOf, int, machine, oneOf } from "../../src/index.ts";

const LAST = 3;

const run = int(1, LAST);

/** `places`: which run gave the places that people see now. 0 means none. */
const link = { run, places: int(0, LAST) };

type Link = DataOf<typeof link>;

const share = <X>(data: Link, to: { extracting(): X }) => {
  if (data.run === LAST) return; // Three runs are enough to find a mix-up.

  data.run += 1;

  return to.extracting();
};

export const extraction = machine({
  events: {
    SHARE: {},
    FINISH: { run, outcome: oneOf("extracted", "empty", "unavailable", "failed") },
    CRON_30_MIN: {},
    MARK_STALE: {},
  },
  initial: { state: "extracting", run: 1, places: 0 },
  states: {
    extracting: {
      data: link,
      on: {
        FINISH: (data, event, to) => {
          if (event.run !== data.run) return;

          if (event.outcome === "extracted") data.places = data.run;

          if (event.outcome === "empty") data.places = 0;

          return to.settled({
            by: event.run,
            outcome: event.outcome,
            stale: event.outcome === "failed",
          });
        },
        CRON_30_MIN: (data, _, to) => to.settled({ by: data.run, outcome: "failed", stale: true }),
      },
    },
    settled: {
      data: {
        ...link,
        by: run,
        outcome: oneOf("extracted", "empty", "unavailable", "failed"),
        stale: bool(),
      },
      on: {
        SHARE: (data, _, to) => (data.stale ? share(data, to) : undefined),
        MARK_STALE: (data) => {
          data.stale = true;
        },
      },
    },
  },
  always: {
    onlyTheNewestRunCounts: (s) => s.state !== "settled" || s.by === s.run,
    extractedHasPlaces: (s) => s.state !== "settled" || s.outcome !== "extracted" || s.places > 0,
    failedCanBeSharedAgain: (s) => s.state !== "settled" || s.outcome !== "failed" || s.stale,
  },
});
