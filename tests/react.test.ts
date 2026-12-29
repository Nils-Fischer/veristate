// @vitest-environment happy-dom
/// <reference lib="dom" />
import {
  Activity,
  act,
  createElement,
  type ReactNode,
  StrictMode,
  useEffect,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { beforeAll, expect, onTestFinished, test, vi } from "vite-plus/test";
import { machine, match, text } from "../src/index.ts";
import { useMachine, useSnapshot } from "../src/react.ts";

beforeAll(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

/** Loads a name, then can load it again. */
const createProfile = (load: (signal: AbortSignal) => Promise<string>) =>
  machine({
    events: { RELOAD: {}, RENAME: { name: text() } },
    initial: { state: "loading", name: "" },
    states: {
      loading: {
        data: { name: text() },
        run: {
          result: { name: text() },
          call: async (_, { signal }) => ({ name: await load(signal) }),
          onSuccess: (_, { name }, to) => to.ready({ name }),
          onError: "failed",
        },
        on: {
          RENAME: (data, { name }) => {
            data.name = name;
          },
        },
      },
      ready: { data: { name: text() }, on: { RELOAD: "loading" } },
      failed: { data: {} },
    },
  });

type Profile = ReturnType<typeof createProfile>;

function Screen({ create, sends = [] }: { create: () => Profile; sends?: string[] }) {
  const profile = useMachine(create);
  const snapshot = useSnapshot(profile);

  const content = match(snapshot, {
    loading: ({ name }) => `loading ${name}`,
    ready: ({ name }) => `hello ${name}`,
    failed: () => "failed",
  });

  return createElement(
    "button",
    { onClick: () => profile.send("RELOAD") },
    content,
    createElement(Sender, { sends, send: (name) => profile.send("RENAME", { name }) }),
  );
}

/** Its effect runs before the effects of the screen around it. */
function Sender({ sends, send }: { sends: string[]; send: (name: string) => void }) {
  useEffect(() => {
    for (const name of sends) send(name);
  }, []);

  return null;
}

async function show(node: ReactNode) {
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (next: ReactNode) => act(async () => root.render(next));

  // After `act`, timers have not run yet, and an unmounted machine stops in one.
  const unmount = () =>
    act(async () => {
      root.unmount();
      await new Promise((resolve) => setTimeout(resolve, 5));
    });

  onTestFinished(unmount);
  await render(node);

  return { container, render, unmount };
}

test("runs one machine in StrictMode, renders each change, and stops when it unmounts", async () => {
  const signals: AbortSignal[] = [];
  const replies: ((name: string) => void)[] = [];

  const load = vi.fn<(signal: AbortSignal) => Promise<string>>((signal) => {
    signals.push(signal);

    return new Promise((resolve) => replies.push(resolve));
  });

  const screen = createElement(Screen, { create: () => createProfile(load), sends: ["Bo"] });
  const { container, unmount } = await show(createElement(StrictMode, null, screen));

  // The event of the child came before the machine began, and still counts.
  expect(container.textContent).toBe("loading Bo");
  // StrictMode renders twice and runs effects twice, but the work must happen once.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  expect(load).toHaveBeenCalledOnce();

  await act(async () => replies[0]?.("Ada"));
  expect(container.textContent).toBe("hello Ada");

  await act(async () => container.querySelector("button")?.click());
  expect(container.textContent).toBe("loading Ada");
  expect(load).toHaveBeenCalledTimes(2);
  expect(signals[1]?.aborted).toBe(false);

  await unmount();
  expect(signals[1]?.aborted).toBe(true);
});

test("does no work for a render that never mounts", async () => {
  const load = vi.fn<() => Promise<string>>(async () => "Ada");

  expect(renderToString(createElement(Screen, { create: () => createProfile(load) }))).toContain(
    "loading",
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(load).not.toHaveBeenCalled();
});

test("keeps its state while React hides the component, and settles a call that was cut off", async () => {
  const signals: AbortSignal[] = [];
  const replies: ((name: string) => void)[] = [];

  const load = (signal: AbortSignal) => {
    signals.push(signal);

    return new Promise<string>((resolve) => replies.push(resolve));
  };

  const running = { reload: () => {} };

  /** Outside of the part that React hides. */
  function Badge({ profile }: { profile: ReturnType<Profile["start"]> }) {
    return createElement("i", null, useSnapshot(profile).state);
  }

  function Owner({ onReady }: { onReady: (profile: ReturnType<Profile["start"]>) => void }) {
    const profile = useMachine(() => createProfile(load));
    running.reload = () => profile.send("RELOAD");
    useEffect(() => onReady(profile), [profile]);

    const snapshot = useSnapshot(profile);

    return createElement("b", null, "name" in snapshot ? snapshot.name : "");
  }

  function App({ mode }: { mode: "visible" | "hidden" }) {
    const [profile, setProfile] = useState<ReturnType<Profile["start"]> | null>(null);

    return createElement(
      "div",
      null,
      createElement(Activity, { mode, children: createElement(Owner, { onReady: setProfile }) }),
      profile && createElement(Badge, { profile }),
    );
  }

  const { container, render } = await show(createElement(App, { mode: "visible" }));
  await act(async () => replies[0]?.("Ada"));
  expect(container.textContent).toBe("Adaready");

  await render(createElement(App, { mode: "hidden" }));
  await render(createElement(App, { mode: "visible" }));
  expect(container.textContent).toBe("Adaready");
  expect(signals).toHaveLength(1);

  await act(async () => running.reload());
  await render(createElement(App, { mode: "hidden" }));
  expect(signals[1]?.aborted).toBe(true);
  await render(createElement(App, { mode: "visible" }));
  expect(container.querySelector("i")?.textContent).toBe("failed");
  expect(signals).toHaveLength(2);
});

test("starts no call once the component is gone", async () => {
  const load = vi.fn<() => Promise<string>>(async () => "Ada");

  const { container, unmount } = await show(
    createElement(Screen, { create: () => createProfile(load) }),
  );

  expect(container.textContent).toBe("hello Ada");
  const button = container.querySelector("button");

  await act(async () => {
    button?.click();
    await unmount();
  });

  expect(load).toHaveBeenCalledOnce();
});
