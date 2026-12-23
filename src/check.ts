// Explores every reachable state and checks the rules. Exhaustive for the declared states
// and the tested values. It never runs `call`: it tries every result that `call` may give.

import { type Fields, sampling, type Value, valuesOf } from "./fields.ts";
import {
  type Data,
  type Definition,
  type Snapshot,
  exitTo,
  fail,
  initial,
  missing,
  nodeOf,
  send,
  settle,
  toError,
} from "./step.ts";

export interface CheckOptions {
  /** Stop after this many states. Default: 200,000. */
  maxStates?: number;
}

export type CheckResult =
  | { status: "pass"; states: number; notes: string[] }
  /** `trace` lists the steps from the start. A trace that loops ends with `repeats`. */
  | { status: "fail"; rule: string; reason: string; trace: string[]; repeats: string[] }
  | { status: "incomplete"; states: number };

interface Edge {
  to: number;
  label: string;
  /** True if the step entered a state, so any `call` that was running is over. */
  entered: boolean;
}

interface Found {
  snap: Snapshot;
  edges: Edge[];
  /** The first step that reached this state. */
  via: { from: number; label: string } | undefined;
}

interface Step {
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
  const found: Found[] = [];
  const ids = new Map<string, number>();

  /** Returns undefined if the state is new and there is no room for it. */
  const add = (snap: Snapshot, via: Found["via"]): number | undefined => {
    const key = JSON.stringify([snap.running, Object.entries(snap.view)]);
    const known = ids.get(key);

    if (known !== undefined) return known;

    if (found.length >= maxStates) return undefined;

    ids.set(key, found.length);

    return found.push({ snap, edges: [], via }) - 1;
  };

  add(initial(def), undefined);

  // `found` grows during the loop.
  for (let id = 0; id < found.length; id++) {
    const { snap, edges } = at(found, id);
    const trace = () => pathTo(found, id);

    for (const [rule, holds] of Object.entries(def.always ?? {})) {
      const reason = violation(() => holds(snap.view));

      if (reason) return { status: "fail", rule, reason, trace: trace(), repeats: [] };
    }

    for (const { label, take } of stepsFrom(def, snap, notes)) {
      let next: Snapshot | undefined;

      try {
        next = take();
      } catch (error) {
        return {
          status: "fail",
          rule: "no errors",
          reason: toError(error).message,
          trace: [...trace(), label],
          repeats: [],
        };
      }

      if (!next) continue;

      const full = `${label} → ${next.view.state}`;
      const to = add(next, { from: id, label: full });

      if (to === undefined) return { status: "incomplete", states: found.length };

      edges.push({ to, label: full, entered: next.entered });
    }
  }

  for (const [rule, [from, goals]] of Object.entries(def.leadsTo ?? {})) {
    const lasso = findStall(found, from, new Set(goals));

    if (lasso) {
      const reason = `"${from}" may never reach ${goals.map((goal) => `"${goal}"`).join(" or ")}`;

      return { status: "fail", rule, reason, ...lasso };
    }
  }

  const reached = new Set(found.map(({ snap }) => snap.view.state));

  for (const [state, node] of Object.entries(def.states)) {
    if (!reached.has(state)) notes.add(`"${state}" is never reached`);
    else if (node.run && node.run.timeout === undefined) {
      notes.add(
        `${state}: assumes that call and its cleanup always end, because it has no timeout`,
      );
    }
  }

  return { status: "pass", states: found.length, notes: [...notes] };
}

function violation(holds: () => boolean): string | undefined {
  try {
    return holds() ? undefined : "the rule is false";
  } catch (error) {
    return `the rule threw: ${toError(error).message}`;
  }
}

function* stepsFrom(def: Definition, snap: Snapshot, notes: Set<string>): Generator<Step> {
  const { state } = snap.view;
  const node = nodeOf(def, state);

  for (const [type, handler] of Object.entries(node.on ?? {})) {
    if (handler === undefined) continue;

    for (const payload of combinations(def.events[type] ?? {}, type, notes)) {
      yield { label: type + show(payload), take: () => send(def, snap, type, payload) };
    }
  }

  if (!snap.running || !node.run) return;

  for (const target of new Set(node.run.to)) {
    const fields = Object.fromEntries(missing(def, state, target));

    for (const data of combinations(fields, target, notes)) {
      yield {
        label: `call returns ${target}${show(data)}`,
        take: () => settle(def, snap, exitTo(target, data)),
      };
    }
  }

  yield { label: "call fails", take: () => fail(def, snap) };
}

/** Every payload that the field types allow, from the tested values. */
function combinations(fields: Fields, owner: string, notes: Set<string>): Generator<Data> {
  const choices = Object.entries(fields).map(([key, field]): Choice => {
    const where = `${owner}.${key}`;
    const sample = sampling(field);

    if (sample) notes.add(`${where}: tested with ${sample}`);

    return [key, valuesOf(field, where)];
  });

  return combine(choices, {});
}

type Choice = [key: string, values: readonly Value[]];

/** One at a time: all of them together may not fit in memory. */
function* combine([first, ...rest]: readonly Choice[], data: Data): Generator<Data> {
  if (!first) return yield data;

  const [key, values] = first;

  for (const value of values) yield* combine(rest, { ...data, [key]: value });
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
 */
function findStall(found: readonly Found[], from: string, goals: ReadonlySet<string>) {
  const avoids = (id: number) => !goals.has(at(found, id).snap.view.state);

  /** Breadth-first search that avoids the goals. Maps each state to the step that reached it. */
  const explore = (starts: readonly number[]) => {
    const via = new Map<number, { from: number; label: string } | undefined>();

    for (const start of starts) via.set(start, undefined);

    // A Map also visits the entries that are added during the loop.
    for (const id of via.keys()) {
      for (const { to, label } of at(found, id).edges) {
        if (!via.has(to) && avoids(to)) via.set(to, { from: id, label });
      }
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

  const sources = [...found.keys()].filter(
    (id) => at(found, id).snap.view.state === from && avoids(id),
  );

  const region = explore(sources);

  const traceTo = (id: number) => {
    const { start, labels } = path(region, id);

    return [...pathTo(found, start), ...labels];
  };

  for (const id of region.keys()) {
    if (!at(found, id).snap.running) return { trace: traceTo(id), repeats: [] };
  }

  const component = components(found, region);

  for (const id of region.keys()) {
    for (const { to, label, entered } of at(found, id).edges) {
      if (entered && component.has(to) && component.get(to) === component.get(id)) {
        return { trace: traceTo(id), repeats: [label, ...path(explore([to]), id).labels] };
      }
    }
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
