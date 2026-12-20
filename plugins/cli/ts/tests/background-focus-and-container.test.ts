import { afterAll, describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { dispatch } from "../src/browse/commands/all.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import { showTab } from "../src/browse/commands/core.ts";
import { Gated, OutcomeUnknown } from "../src/browse/daemon-errors.ts";
import { State } from "../src/browse/state/state.ts";
import { COMMAND_FLAGS } from "../src/browse/tables.ts";
import { FakeBrowser } from "./m3/core-helpers.ts";

const servers: net.Server[] = [];
const dirs: string[] = [];

afterAll(() => {
  for (const server of servers) server.close();
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

async function startControlServer(handler: (method: string, params: Record<string, unknown> | undefined) => unknown): Promise<{ dir: string }> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-container-")));
  dirs.push(dir);
  const socketPath = path.join(dir, "ArdiaControl.sock");
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (let at = buf.indexOf("\n"); at >= 0; at = buf.indexOf("\n")) {
        const line = buf.slice(0, at);
        buf = buf.slice(at + 1);
        const msg = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
        if (msg.method === "hello") {
          socket.write(`${JSON.stringify({ id: msg.id, result: { app: "Ardia", version: "0.2.52", protocol: 4 } })}\n`);
        } else {
          const result = handler(msg.method, msg.params);
          socket.write(`${JSON.stringify({ id: msg.id, result })}\n`);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  servers.push(server);
  return { dir };
}

function ardiaState(browser: FakeBrowser, dataDir: string | null = null): State {
  const endpoint = {
    ws: "ws://127.0.0.1:9222/devtools/browser/tok",
    source: dataDir ? path.join(dataDir, "ArdiaControl.json") : "Ardia",
    control: dataDir ? path.join(dataDir, "ArdiaControl.sock") : null,
    explicit: false,
    active: null,
    instance: "inst-ardia",
  };
  const state = new State(
    { session: "s-focus", key: "k-focus", owner: "k-focus", browseFd: null, dataDir, dataRoot: null, noAutoDialog: false, pinTab: false },
    async () => endpoint,
  );
  state.browser = browser as unknown as State["browser"];
  state.endpoint = endpoint;
  state.instance = endpoint.instance;
  return state;
}

describe("focus emulation on Ardia's own endpoint", () => {
  test("enables focus emulation for session-owned tabs, re-asserts after main-frame navigation, and releases on showTab", async () => {
    let focusEmulated = false;
    const focusCalls: boolean[] = [];
    const browser = new FakeBrowser((method, params) => {
      if (method === "Emulation.setFocusEmulationEnabled") {
        focusEmulated = Boolean(params["enabled"]);
        focusCalls.push(focusEmulated);
        return {};
      }
      if (method === "Runtime.callFunctionOn" && String(params["functionDeclaration"] ?? "").includes("visibilityState")) {
        return { result: { type: "boolean", value: !focusEmulated } };
      }
      if (method === "Target.getTargets") {
        return { targetInfos: [{ targetId: "T-OWNED", type: "page", url: "https://app.example/", title: "App" }] };
      }
      return undefined;
    });

    const state = ardiaState(browser);
    state.opened.add("T-OWNED");
    state.targetInfos.set("T-OWNED", { targetId: "T-OWNED", type: "page", url: "https://app.example/", title: "App" });

    const page = await state.page("T-OWNED");
    expect(page.awake).toBe(true);
    expect(focusCalls).toEqual([true]);
    expect(await page.takesInput()).toBe(true);

    focusEmulated = false;
    page.onEvent("Page.frameNavigated", {
      frame: { id: "FRAME-MAIN", loaderId: "LOADER-2", url: "https://app.example/next" },
    });
    await Bun.sleep(10);
    expect(focusCalls).toEqual([true, true]);
    expect(focusEmulated).toBe(true);

    focusEmulated = false;
    expect(await page.takesInput()).toBe(true);
    expect(focusCalls).toEqual([true, true, true]);

    await showTab(new Ctx(state, {}, "/", {}, null, "tab"), page);
    expect(page.awake).toBe(false);
    expect(focusCalls).toEqual([true, true, true, false]);
  });

  test("never enables focus emulation on borrowed user tabs over Ardia's own endpoint", async () => {
    const focusCalls: boolean[] = [];
    const browser = new FakeBrowser((method, params) => {
      if (method === "Emulation.setFocusEmulationEnabled") {
        focusCalls.push(Boolean(params["enabled"]));
        return {};
      }
      return undefined;
    });

    const state = ardiaState(browser);
    state.attached = "T-USER";
    state.targetInfos.set("T-USER", { targetId: "T-USER", type: "page", url: "https://user.example/", title: "User" });

    const page = await state.page("T-USER");
    await page.keepAwake();
    expect(page.awake).toBe(false);
    expect(focusCalls).toEqual([]);
  });

  test("ignores policy refusal when an older Ardia blocks Emulation.setFocusEmulationEnabled", async () => {
    const browser = new FakeBrowser((method) => {
      if (method === "Emulation.setFocusEmulationEnabled") {
        return new Gated("Emulation.setFocusEmulationEnabled", "not allowed");
      }
      return undefined;
    });

    const state = ardiaState(browser);
    state.opened.add("T-OLD");
    state.targetInfos.set("T-OLD", { targetId: "T-OLD", type: "page", url: "https://old.example/", title: "Old" });

    const page = await state.page("T-OLD");
    expect(page.awake).toBe(false);
  });

  test("marks awake on unknown enable outcome so showTab still disables focus emulation", async () => {
    const focusCalls: boolean[] = [];
    const browser = new FakeBrowser((method, params) => {
      if (method === "Emulation.setFocusEmulationEnabled") {
        const enabled = Boolean(params["enabled"]);
        focusCalls.push(enabled);
        if (enabled) return new OutcomeUnknown("`Emulation.setFocusEmulationEnabled`", "timed out");
        return {};
      }
      if (method === "Runtime.callFunctionOn" && String(params["functionDeclaration"] ?? "").includes("visibilityState")) {
        return { result: { type: "boolean", value: false } };
      }
      if (method === "Target.getTargets") {
        return { targetInfos: [{ targetId: "T-TIMEOUT", type: "page", url: "https://slow.example/", title: "Slow" }] };
      }
      return undefined;
    });

    const state = ardiaState(browser);
    state.opened.add("T-TIMEOUT");
    state.targetInfos.set("T-TIMEOUT", { targetId: "T-TIMEOUT", type: "page", url: "https://slow.example/", title: "Slow" });

    const page = await state.page("T-TIMEOUT");
    expect(page.awake).toBe(true);
    expect(focusCalls).toEqual([true]);

    await showTab(new Ctx(state, {}, "/", {}, null, "tab"), page);
    expect(page.awake).toBe(false);
    expect(focusCalls).toEqual([true, false]);
  });

  test("cancels queued navigation focus re-assertion if releaseAwake runs before dispatch", async () => {
    const focusCalls: boolean[] = [];
    let releaseBusy!: () => void;
    let delayBusy = false;
    const browser = new FakeBrowser((method, params) => {
      if (method === "Emulation.setFocusEmulationEnabled") {
        focusCalls.push(Boolean(params["enabled"]));
        return {};
      }
      if (method === "Runtime.evaluate" && delayBusy) {
        delayBusy = false;
        return new Promise((resolve) => {
          releaseBusy = () => resolve({ result: { type: "number", value: 1 } });
        });
      }
      return undefined;
    });

    const state = ardiaState(browser);
    state.opened.add("T-RACE");
    state.targetInfos.set("T-RACE", { targetId: "T-RACE", type: "page", url: "https://race.example/", title: "Race" });

    const page = await state.page("T-RACE");
    expect(page.awake).toBe(true);
    expect(focusCalls).toEqual([true]);

    page.unansweredAt = performance.now() / 1000;
    delayBusy = true;
    page.onEvent("Page.frameNavigated", {
      frame: { id: "FRAME-MAIN", loaderId: "LOADER-2", url: "https://race.example/next" },
    });
    await Bun.sleep(10);
    await page.releaseAwake();
    releaseBusy();
    await Bun.sleep(10);

    expect(page.awake).toBe(false);
    expect(focusCalls).toEqual([true, false]);
  });
});

describe("browse open --container and tab new --container", () => {
  test("passes container (with and without --profile) through apply open and validates usage", async () => {
    expect(COMMAND_FLAGS["open"]).toContain("--container");
    expect(COMMAND_FLAGS["tab"]).toContain("--container");

    const openOps: Record<string, unknown>[] = [];
    const { dir } = await startControlServer((method, params) => {
      if (method === "apply") {
        const ops = (params?.["ops"] as Record<string, unknown>[]) ?? [];
        const op = ops[0] ?? {};
        if (op["op"] === "open") {
          openOps.push(op);
          return { ok: true, results: [{ op: "open", tabs: [`tab-c-${openOps.length}`] }] };
        }
        if (op["op"] === "tab.wake") return { ok: true, results: [{ op: "tab.wake", outcomes: {} }] };
        return { ok: true, results: [] };
      }
      if (method === "windows") {
        return [
          {
            id: "w-1",
            tabs: [
              { id: "tab-c-1", targetId: "T-C-1", url: "about:blank", title: "", active: false, pageGeneration: 1 },
              { id: "tab-c-2", targetId: "T-C-2", url: "about:blank", title: "", active: false, pageGeneration: 1 },
            ],
          },
        ];
      }
      return {};
    });

    const browser = new FakeBrowser((method, params) => {
      if (method === "Target.getTargets") {
        return {
          targetInfos: [
            { targetId: "T-C-1", type: "page", url: "about:blank", title: "" },
            { targetId: "T-C-2", type: "page", url: "about:blank", title: "" },
          ],
        };
      }
      if (method === "Page.navigate") return { frameId: "FRAME-MAIN", loaderId: "LOADER-1" };
      if (method === "Runtime.callFunctionOn" && String(params["functionDeclaration"] ?? "").includes("readyState")) {
        return { result: { type: "string", value: "complete" } };
      }
      return undefined;
    });

    const state = ardiaState(browser, dir);

    const tabNew = await dispatch(new Ctx(state, {}, "/", {}, null, "tab"), "tab", ["new", "--profile", "Work", "--container", "Staging"]);
    expect(tabNew.data).toMatchObject({ profile: "Work", container: "Staging", targetId: "T-C-1" });
    expect(openOps[0]).toEqual({ op: "open", urls: ["about:blank"], activate: false, profile: "Work", container: "Staging" });

    const opened = await dispatch(new Ctx(state, { no_changes: true }, "/", {}, null, "open"), "open", ["https://staging.example/", "--container", "Staging"]);
    expect(opened.data).toMatchObject({ container: "Staging" });
    expect(openOps[1]).toEqual({ op: "open", urls: ["about:blank"], activate: false, container: "Staging" });

    await expect(dispatch(new Ctx(state, {}, "/", {}, null, "tab"), "tab", ["list", "--container", "Staging"])).rejects.toThrow("tab --container only applies to `tab new`");
    await expect(dispatch(new Ctx(state, {}, "/", {}, null, "tab"), "tab", ["new", "--container", ""])).rejects.toThrow("--container needs the name or id of an Ardia container");
    await expect(dispatch(new Ctx(state, {}, "/", {}, null, "open"), "open", ["https://staging.example/", "--here", "--container", "Staging"])).rejects.toThrow("can't take --container");
  });
});
