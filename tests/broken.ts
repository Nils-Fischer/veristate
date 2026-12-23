// A machine with a planted bug, for the CLI test.
import { machine } from "../src/index.ts";

export const light = machine({
  events: { NEXT: {} },
  initial: { state: "red" },
  states: { red: { data: {}, on: { NEXT: "green" } }, green: { data: {} } },
  always: { neverGreen: (s) => s.state !== "green" },
});
