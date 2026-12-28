import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import "./libc-loaded.ts";
import { Cancelled, withSignal } from "../src/browse/cdp/cancel.ts";
import { dispatch } from "../src/browse/commands/all.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import type { State } from "../src/browse/state/state.ts";
import { FakeBrowser, stateWith } from "./m3/core-helpers.ts";
import { PROGRAM } from "./m3/daemon-helpers.ts";
import { browserPath, type Place, Rig } from "./old-calls/rig.ts";

setDefaultTimeout(60_000);

const NEXT = "http://127.0.0.1/next.html";

function ctxOf(state: State, command: string): Ctx {
  return new Ctx(state, {}, "/", {}, null, command);
}

function session(answers: (method: string) => ReturnType<ConstructorParameters<typeof FakeBrowser>[0] & {}>): { state: State; browser: FakeBrowser } {
  let state: State;
  const browser = new FakeBrowser((method, params) => {
    if (method === "Target.closeTarget") {
      setImmediate(() => state.onEvent("Target.targetDestroyed", { targetId: params["targetId"] }, null));
      return { success: true };
    }
    return answers(method);
  });
  state = stateWith(browser);
  state.current = "TARGET";
  state.pinTab = true;
  state.pinnedTarget = "TARGET";
  state.opened.add("TARGET");
  return { state, browser };
}

describe("a tab whose page doesn't load is closed again", () => {
  for (const [command, argv] of [["window", ["new", NEXT]], ["tab", ["new", NEXT]]] as const) {
    test(`${command} new closes it and leaves the session on the tab it was on`, async () => {
      const { state, browser } = session((method) => {
        if (method === "Target.createTarget") return { targetId: "MADE" };
        return method === "Page.navigate" ? { errorText: "net::ERR_CONNECTION_REFUSED" } : undefined;
      });
      await expect(dispatch(ctxOf(state, command), command, [...argv])).rejects.toThrow("ERR_CONNECTION_REFUSED");
      expect(browser.sent.filter((one) => one.method === "Target.closeTarget").map((one) => one.params)).toEqual([{ targetId: "MADE" }]);
      expect([state.current, state.pinnedTarget]).toEqual(["TARGET", "TARGET"]);
      expect(state.opened.has("MADE")).toBe(false);
      expect(state.mustClose.size).toBe(0);
    });
  }

  for (const [command, argv] of [["window", ["new"]], ["a11y", [NEXT]], ["diff", ["url", NEXT, NEXT]]] as const) {
    test(`${command} queues a tab the browser makes after an interruption`, async () => {
      let answer: ((value: Record<string, unknown>) => void) | null = null;
      const { state } = session((method) =>
        method === "Target.createTarget" ? () => new Promise<Record<string, unknown>>((resolve) => (answer = resolve)) : undefined,
      );
      state.current = null;
      const stop = new AbortController();
      const running = withSignal(stop.signal, () => dispatch(ctxOf(state, command), command, [...argv]));
      while (answer === null) await new Promise((resolve) => setImmediate(resolve));
      stop.abort();
      await expect(running).rejects.toBeInstanceOf(Cancelled);
      (answer as (value: Record<string, unknown>) => void)({ targetId: "LATE" });
      await new Promise((resolve) => setImmediate(resolve));
      expect(state.mustClose.has("LATE")).toBe(true);
      state.mustCloseTask?.stop.abort();
    });
  }
});

test("only the shared helper and the commands that keep their tab open one", () => {
  const root = path.join(import.meta.dirname, "..", "src", "browse");
  const bare: string[] = [];
  for (const file of fs.readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".ts"))) {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    for (const found of source.matchAll(/^.*\bawait newTab\(/gmu)) {
      const before = source.slice(Math.max(0, found.index - 160), found.index);
      if (!before.includes("openingTab(")) bare.push(`${file}: ${found[0].trim()}`);
    }
  }
  expect(bare.sort()).toEqual([
    "commands/core.ts: const page = await newTab(",
    "commands/core.ts: fresh = await newTab(",
    "commands/core.ts: page = await newTab(",
    "commands/shared.ts: const page = await newTab(",
  ]);
});

const chrome = browserPath();

describe.skipIf(chrome === undefined)("against a real browser", () => {
  let rig: Rig;
  let place: Place;
  let site: ReturnType<typeof Bun.serve>;
  let asked: (() => void) | null = null;
  const at = (page: string) => `http://127.0.0.1:${site.port}${page}`;
  const argv = (...rest: string[]) => ["browse", "--port", String(place.port), "--session", "leaks", ...rest];

  beforeAll(async () => {
    rig = await Rig.open(chrome as string);
    place = await rig.place("leaks", "plain");
    site = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      fetch(request) {
        if (new URL(request.url).pathname === "/hangs") {
          asked?.();
          return new Promise<Response>(() => {});
        }
        return new Response("<!doctype html><title>Start</title><a id=hangs href=/hangs>slow</a> <a id=refused href=http://127.0.0.1:1/>gone</a>", { headers: { "content-type": "text/html" } });
      },
    });
  });

  afterAll(async () => {
    await rig?.run(PROGRAM, argv("close"), place).catch(() => undefined);
    await place?.done();
    site?.stop(true);
    rig?.close();
  });

  beforeEach(async () => {
    const opened = await rig.run(PROGRAM, argv("open", at("/")), place);
    expect({ exit: opened.exit, err: opened.err }).toEqual({ exit: 0, err: "" });
  });

  async function pages(): Promise<string[]> {
    const listed = (await (await fetch(`http://127.0.0.1:${place.port}/json/list`)).json()) as { type: string; url: string }[];
    return listed.filter((one) => one.type === "page").map((one) => one.url).sort();
  }

  async function backTo(before: string[]): Promise<void> {
    const deadline = performance.now() + 10_000;
    while (performance.now() < deadline && (await pages()).length !== before.length) await Bun.sleep(50);
    expect(await pages()).toEqual(before);
    const url = await rig.run(PROGRAM, argv("get", "url"), place);
    expect(url.out.trim()).toBe(at("/"));
  }

  const opening = (to: "hangs" | "refused"): Record<string, [string[], string?]> => {
    const url = to === "hangs" ? at("/hangs") : "http://127.0.0.1:1/";
    return {
      "tab new": [["tab", "new", url]],
      "window new": [["window", "new", url]],
      "click --new-tab": [["click", `#${to}`, "--new-tab"]],
      withTab: [["script"], `return await withTab('${url}', (p) => p.title())`],
    };
  };

  for (const name of ["tab new", "window new", "click --new-tab", "withTab"]) {
    test(`${name} leaves no tab behind when it is interrupted while the page loads`, async () => {
      const before = await pages();
      const [words, stdin] = opening("hangs")[name] as [string[], string?];
      const reached = new Promise<void>((resolve) => (asked = resolve));
      const child = spawn(PROGRAM, argv(...words), { cwd: place.cwd, env: place.env, stdio: ["pipe", "ignore", "ignore"] });
      const ended = new Promise((resolve) => child.on("close", resolve));
      child.stdin.end(stdin ?? "");
      await reached;
      expect((await pages()).length).toBe(before.length + 1);
      child.kill("SIGINT");
      await ended;
      await backTo(before);
    });

    test(`${name} leaves no tab behind when the page can't be reached`, async () => {
      const before = await pages();
      const [words, stdin] = opening("refused")[name] as [string[], string?];
      const answer = await rig.run(PROGRAM, argv(...words), place, stdin);
      expect(answer.exit).toBe(1);
      expect(answer.out + answer.err).toContain("ERR_");
      await backTo(before);
    });
  }
});
