// Explores every reachable state and checks the rules. Exhaustive for the declared states
// and the tested values. It never runs `call`: it runs `onSuccess` with every result that
// `run.result` allows, and `onError`.

import { combinations, type Data, sampled } from "./fields.ts";
import {
  type Definition,
  type Snapshot,
  deadlinesIn,
  expire,
  fail,
  initial,
  nodeOf,
  readResult,
  send,
  succeed,
  toError,
} from "./step.ts";

export interface CheckOptions {
  /** Stop after this many states. Default: 200,000. */
  maxStates?: number;
}

export interface Failure {
  /** The name of the rule, or "no errors" if a handler throws. */
  rule: string;
  reason: string;
  /** The shortest steps from the start to the problem. */
  trace: string[];
  /** After `trace`, these steps can repeat forever. There can be a shorter loop. Empty if the machine just rests. */
  repeats: string[];
}

export type CheckResult =
  | { status: "pass"; states: number; notes: string[] }
  /** One failure for each broken rule. `complete` is false if there was no room for all states. */
  | { status: "fail"; states: number; complete: boolean; failures: Failure[] }
  | { status: "incomplete"; states: number };

interface Edge {
  to: number;
  label: string;
  /** True if the step entered a state, so any `call` that was running is over. */
  entered: boolean;
}

/** A step that enters a state in a loop, and the states where the loop leaves each deadline. */
interface Entry {
  from: number;
  edge: Edge;
  stops: readonly number[];
}

interface Found {
  snap: Snapshot;
  /** How many steps the shortest way from the start has. `found` is in this order. */
  depth: number;
  edges: Edge[];
  /** The first step that reached this state. */
  via: { from: number; label: string } | undefined;
}

interface Step {
  /** The handler that this step runs. */
  handler: string;
  label: string;
  take: () => Snapshot | undefined;
}

export function check(
  machine: { readonly definition: Definition },
  options: CheckOptions = {},
): CheckResult {
  const def = machine.definition;
  const maxStates = options.maxStates ?? 200_000;

  if (!(maxStates >= 1)) throw new RangeError(`maxStates must be 1 or more, not ${maxStates}`);

  const notes = new Set<string>();
  const failures: Failure[] = [];
  const found: Found[] = [];
  const ids = new Map<string, number>();

  /** Returns undefined if the state is new and there is no room for it. */
  const add = (snap: Snapshot, via: Found["via"]): number | undefined => {
    const key = JSON.stringify([snap.running, Object.entries(snap.view)]);
    const known = ids.get(key);

    if (known !== undefined) return known;

    if (found.length >= maxStates) return undefined;

    ids.set(key, found.length);

    const depth = via ? at(found, via.from).depth + 1 : 0;

    return found.push({ snap, depth, edges: [], via }) - 1;
  };

  const unbroken = new Map(Object.entries(def.always ?? {}));
  const broken = new Set<string>();

  let complete = true;

  const explore = (id: number) => {
    const { snap, edges } = at(found, id);

    for (const [rule, holds] of unbroken) {
      const reason = violation(() => holds(snap.view));

      if (!reason) continue;

      failures.push({ rule, reason, trace: pathTo(found, id), repeats: [] });
      unbroken.delete(rule);
    }

    // There is no room for what comes next.
    if (!complete) return;

    for (const { handler, label, take } of stepsFrom(def, snap)) {
      let next: Snapshot | undefined;

      try {
        next = take();
      } catch (error) {
        // One error for each handler: the other values often show the same bug.
        if (!broken.has(handler)) {
          const { message } = toError(error);
          const trace = [...pathTo(found, id), label];
          failures.push({ rule: "no errors", reason: message, trace, repeats: [] });
          broken.add(handler);
        }

        continue;
      }

      if (!next) continue;

      const full = `${label} → ${next.view.state}`;
      const to = add(next, { from: id, label: full });

      if (to === undefined) {
        complete = false;

        return;
      }

      edges.push({ to, label: full, entered: next.entered });
    }
  };

  add(initial(def), undefined);

  // `found` grows during the loop. Without room, only the rules are checked in the rest of it.
  for (let id = 0; id < found.length; id++) explore(id);

  // Without all states, the loops would be a random part of them.
  for (const [rule, [from, goals]] of complete ? Object.entries(def.leadsTo ?? {}) : []) {
    const stall = findStall(def, found, from, new Set(goals));

    if (stall) {
      const reason = `"${from}" may never reach ${goals.map((goal) => `"${goal}"`).join(" or ")}`;

      failures.push({ rule, reason, ...stall });
    }
  }

  const states = found.length;

  if (failures.length > 0) return { status: "fail", states, complete, failures };

  if (!complete) return { status: "incomplete", states };

  const reached = new Set(found.map(({ snap }) => snap.view.state));

  for (const [state, { on, run }] of Object.entries(def.states)) {
    if (!reached.has(state)) {
      notes.add(`"${state}" is never reached`);
      continue;
    }

    for (const [type, handler] of Object.entries(on ?? {})) {
      if (handler !== undefined) addAll(notes, sampled(def.events[type] ?? {}, type));
    }

    if (run) {
      addAll(notes, sampled(run.result ?? {}, `${state}.result`));

      if (run.timeout === undefined && deadlinesIn(def, state).length === 0) {
        notes.add(
          `${state}: assumes that call and its cleanup always end, because it has no timeout`,
        );
      }
    }
  }

  return { status: "pass", states, notes: [...notes] };
}

function addAll<T>(set: Set<T>, values: readonly T[]) {
  for (const value of values) set.add(value);
}

function violation(holds: () => boolean): string | undefined {
  try {
    const result = holds();

    // An `async` rule gives a promise, which would always count as true.
    if (result !== true && result !== false) return "the rule must return true or false";

    return result ? undefined : "the rule is false";
  } catch (error) {
    return `the rule threw: ${toError(error).message}`;
  }
}

function* stepsFrom(def: Definition, snap: Snapshot): Generator<Step> {
  const { state } = snap.view;
  const { on, run } = nodeOf(def, state);

  for (const [type, handler] of Object.entries(on ?? {})) {
    if (handler === undefined) continue;

    for (const payload of combinations(def.events[type] ?? {}, type)) {
      yield {
        handler: JSON.stringify(["on", state, type]),
        label: type + show(payload),
        take: () => send(def, snap, type, payload),
      };
    }
  }

  // The checker has no clock: the time can be over at any moment.
  for (const [name, deadline] of deadlinesIn(def, state)) {
    yield {
      handler: JSON.stringify(["deadline", name]),
      label: `deadline "${name}"`,
      take: () => expire(def, snap, name, deadline),
    };
  }

  if (!snap.running || !run) return;

  for (const result of combinations(run.result ?? {}, `${state}.result`)) {
    const given = show(result);

    yield {
      handler: JSON.stringify(["onSuccess", state]),
      label: given ? `call returns ${given}` : "call succeeds",
      take: () => succeed(def, snap, readResult(def, state, result)),
    };
  }

  const handler = JSON.stringify(["onError", state]);

  yield { handler, label: "call fails", take: () => fail(def, snap, "error") };

  if (run.timeout !== undefined) {
    yield { handler, label: "call times out", take: () => fail(def, snap, "timeout") };
  }
}

function show(data: Readonly<Data>): string {
  const entries = Object.entries(data).map(([key, value]) => `${key}: ${JSON.stringify(value)}`);

  return entries.length > 0 ? `(${entries.join(", ")})` : "";
}

function at(found: readonly Found[], id: number): Found {
  const entry = found[id];

  if (!entry) throw new Error(`No state ${id}`);

  return entry;
}

function pathTo(found: readonly Found[], id: number): string[] {
  const path: string[] = [];

  for (let via = at(found, id).via; via; via = at(found, via.from).via) path.push(via.label);

  return path.reverse();
}

/**
 * Finds a run that visits `from` and then avoids every goal forever. Two things can do that:
 * the machine rests in a state with no `call` running, or it repeats a loop. A loop counts only
 * if it enters a state: otherwise one `call` would run forever, and we assume that it ends.
 * Nothing can stay in the states of a deadline forever, so there it cannot rest, and a loop
 * must leave them.
 */
function findStall(
  def: Definition,
  found: readonly Found[],
  from: string,
  goals: ReadonlySet<string>,
) {
  const stateOf = (id: number) => at(found, id).snap.view.state;
  const avoids = (id: number) => !goals.has(stateOf(id));

  /**
   * Breadth-first search that avoids the goals. Maps each state to the step that reached it, in
   * the order of the distance from the initial state. So each start waits for its own depth.
   */
  const explore = (starts: readonly number[]) => {
    const via = new Map<number, { from: number; label: string } | undefined>();
    let started = 0;
    let level: number[] = [];

    for (let depth = 0; level.length > 0 || started < starts.length; depth++) {
      for (let id = starts[started]; id !== undefined; id = starts[++started]) {
        if (at(found, id).depth > depth) break;

        if (via.has(id)) continue;

        via.set(id, undefined);
        level.push(id);
      }

      const next: number[] = [];

      for (const id of level) {
        for (const { to, label } of at(found, id).edges) {
          if (via.has(to) || !avoids(to)) continue;

          via.set(to, { from: id, label });
          next.push(to);
        }
      }

      level = next;
    }

    return via;
  };

  const path = (via: ReturnType<typeof explore>, id: number) => {
    const labels: string[] = [];
    let start = id;

    for (let step = via.get(id); step; step = via.get(start)) {
      labels.push(step.label);
      start = step.from;
    }

    return { start, labels: labels.reverse() };
  };

  const sources = [...found.keys()].filter((id) => stateOf(id) === from && avoids(id));

  const region = explore(sources);

  const traceTo = (id: number) => {
    const { start, labels } = path(region, id);

    return [...pathTo(found, start), ...labels];
  };

  const component = components(found, region);
  const members = new Map<number, number[]>();

  for (const [id, root] of component) {
    const known = members.get(root);

    if (known) known.push(id);
    else members.set(root, [id]);
  }

  /** For each deadline, a state outside it. Undefined if a deadline covers all of `ids`. */
  const exits = (ids: readonly number[]) => {
    const outside = Object.values(def.deadlines ?? {}).map(({ states }) =>
      ids.find((id) => !states.includes(stateOf(id))),
    );

    return outside.every((id) => id !== undefined) ? outside : undefined;
  };

  /** For each loop of states that can go on forever: a step in it that enters a state. */
  const entries = new Map<number, Entry>();

  for (const [root, ids] of members) {
    const stops = exits(ids);

    if (!stops) continue;

    for (const from of ids) {
      const edge = at(found, from).edges.find((e) => e.entered && component.get(e.to) === root);

      if (!edge) continue;

      entries.set(root, { from, edge, stops });
      break;
    }
  }

  /** A loop from `id` that enters a state and leaves each deadline. */
  const loopFrom = (id: number, { from, edge, stops }: Entry) => {
    const labels = [...path(explore([id]), from).labels, edge.label];
    let last = edge.to;

    for (const stop of [...stops, id]) {
      // Not `push(...)`: a long loop has more steps than a function can have arguments.
      for (const label of path(explore([last]), stop).labels) labels.push(label);

      last = stop;
    }

    return labels;
  };

  // The nearest problem comes first.
  for (const id of region.keys()) {
    if (!at(found, id).snap.running && deadlinesIn(def, stateOf(id)).length === 0) {
      return { trace: traceTo(id), repeats: [] };
    }

    const entry = entries.get(component.get(id) ?? -1);

    if (entry) return { trace: traceTo(id), repeats: loopFrom(id, entry) };
  }

  return undefined;
}

/** Strongly connected components of `region` (Kosaraju), without recursion. */
function components(
  found: readonly Found[],
  region: ReadonlyMap<number, unknown>,
): Map<number, number> {
  const inside = (id: number) => at(found, id).edges.filter(({ to }) => region.has(to));
  const order: number[] = [];
  const seen = new Set<number>();
  const back = new Map<number, number[]>();

  for (const root of region.keys()) {
    if (seen.has(root)) continue;

    seen.add(root);
    const stack = [{ id: root, edges: inside(root).values() }];

    for (let top = stack.at(-1); top; top = stack.at(-1)) {
      const { id, edges } = top;
      const { value: edge } = edges.next();

      if (!edge) {
        order.push(id);
        stack.pop();
        continue;
      }

      const into = back.get(edge.to);

      if (into) into.push(id);
      else back.set(edge.to, [id]);

      if (!seen.has(edge.to)) {
        seen.add(edge.to);
        stack.push({ id: edge.to, edges: inside(edge.to).values() });
      }
    }
  }

  const component = new Map<number, number>();

  for (const root of order.reverse()) {
    if (component.has(root)) continue;

    const stack = [root];
    component.set(root, root);

    for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
      for (const previous of back.get(id) ?? []) {
        if (component.has(previous)) continue;

        component.set(previous, root);
        stack.push(previous);
      }
    }
  }

  return component;
}
