// An editor for a search filter: "back" saves the filter and leaves the screen.
import { int, machine, oneOf } from "../../src/index.ts";

/** Which version of the filter. */
const version = int(0, 2);

const versions = { filter: version, saved: version };

/** `locked`: the form accepts no changes while it saves. */
export const filterEditor = (
  save: (filter: number) => Promise<{ status: "saved" | "inactive" | "failed" }>,
  locked: boolean,
) =>
  machine({
    events: { EDIT: { filter: version }, BACK: {} },
    initial: { state: "editing", filter: 0, saved: 0 },
    states: {
      editing: {
        data: versions,
        on: {
          EDIT: (data, { filter }) => {
            data.filter = filter;
          },
          BACK: (data, _, to) =>
            data.filter === data.saved ? to.left() : to.saving({ sending: data.filter }),
        },
      },
      saving: {
        data: { ...versions, sending: version },
        run: {
          result: { status: oneOf("saved", "inactive", "failed") },
          call: ({ sending }) => save(sending),
          onSuccess: (data, { status }, to) => {
            if (status === "inactive") return to.paywall();

            if (status === "failed") return to.editing();

            data.saved = data.sending;

            return to.left();
          },
          onError: "editing",
        },
        on: {
          EDIT: (data, { filter }) => {
            if (!locked) data.filter = filter;
          },
        },
      },
      paywall: { data: versions },
      left: { data: versions },
    },
    always: { leavesNothingUnsaved: (s) => s.state !== "left" || s.filter === s.saved },
    leadsTo: { saveEnds: ["saving", ["left", "editing", "paywall"]] },
  });
