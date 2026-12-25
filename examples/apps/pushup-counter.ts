// Counts push-ups from camera poses. The original is a hand-written reducer.
import { bool, int, machine, oneOf } from "../../src/index.ts";

const LAST = 3;

const reps = { count: int(0, LAST), reachedBottom: bool() };

const phase = oneOf("top", "descending", "bottom", "ascending", "lost");

export const pushupCounter = machine({
  events: {
    /** Where the body is, compared to the plank at the start. */
    POSE: { height: oneOf("top", "middle", "bottom") },
    /** No usable pose for this long. */
    LOST: { time: oneOf("short", "long", "tooLong") },
    PLANK_FOUND: {},
  },
  initial: { state: "seekingPlank", count: 0 },
  states: {
    seekingPlank: {
      data: { count: int(0, LAST) },
      on: { PLANK_FOUND: (_, __, to) => to.moving({ phase: "top", reachedBottom: false }) },
    },
    moving: {
      data: { ...reps, phase },
      on: {
        POSE: (data, { height }, to) => {
          if (height === "bottom") {
            data.phase = "bottom";
            data.reachedBottom = true;

            return;
          }

          if (height === "middle") {
            const wasLow =
              data.phase === "lost"
                ? data.reachedBottom
                : data.phase === "bottom" || data.phase === "ascending";

            data.phase = wasLow ? "ascending" : "descending";

            return;
          }

          const counts = data.reachedBottom && data.phase !== "top" && data.phase !== "descending";

          data.phase = "top";
          data.reachedBottom = false;

          if (!counts) return;

          data.count += 1;

          if (data.count === LAST) return to.done();
        },
        LOST: (data, { time }, to) => {
          if (time === "tooLong") return to.seekingPlank();

          if (time === "long") data.phase = "lost";
        },
      },
    },
    done: { data: { count: int(0, LAST) } },
  },
  always: {
    bottomIsRemembered: (s) => s.state !== "moving" || s.phase !== "bottom" || s.reachedBottom,
    // Otherwise a real push-up would not count.
    noRepIsLost: (s) =>
      s.state !== "moving" || !s.reachedBottom || (s.phase !== "top" && s.phase !== "descending"),
  },
});
