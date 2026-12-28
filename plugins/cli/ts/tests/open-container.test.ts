import { afterAll, describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { dispatch } from "../src/browse/commands/all.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import { commandHelp } from "../src/browse/help.ts";
import { State } from "../src/browse/state/state.ts";
import { FakeBrowser } from "./m3/core-helpers.ts";

type Op = Record<string, unknown>;

const servers: net.Server[] = [];
const dirs: string[] = [];

afterAll(() => {
  for (const server of servers) server.close();
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

const CONTAINERS: Readonly<Record<string, readonly string[]>> = { "p-home": ["Shopping"], "p-work": ["Staging"] };

async function startApp(): Promise<{ dir: string; opens: Op[]; methods: string[] }> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-cont-")));
  dirs.push(dir);
  const opens: Op[] = [];
  const methods: string[] = [];
  const answer = (method: string, params: Record<string, unknown> | undefined): unknown => {
    methods.push(method);
    if (method === "profiles.list") return [{ id: "p-home", name: "Home" }, { id: "p-work", name: "Work" }];
    if (method === "windows") {
      return [{ id: "w-1", tabs: opens.map((_, at) => ({ id: `tab-${at + 1}`, targetId: `T-${at + 1}`, url: "about:blank", title: "", active: false, pageGeneration: 1 })) }];
    }
    if (method !== "apply") return {};
    const op = (params?.["ops"] as Op[])[0] ?? {};
    if (op["op"] !== "open") return { ok: true, applied: 1, results: [] };
    const profile = String(op["profile"] ?? "p-home");
    const container = op["container"];
    if (typeof container === "string" && !(CONTAINERS[profile] ?? []).some((name) => name.toLowerCase() === container.toLowerCase())) {
      const message = `Operation 0 (open): Profile ${profile} has no container ${container}; profiles.containers lists its containers.`;
      return { ok: false, applied: 0, results: [], error: { index: 0, code: "no_window", message } };
    }
    opens.push(op);
    return { ok: true, applied: 1, results: [{ op: "open", tabs: [`tab-${opens.length}`] }] };
  };
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (let at = buf.indexOf("\n"); at >= 0; at = buf.indexOf("\n")) {
        const msg = JSON.parse(buf.slice(0, at)) as { id: number; method: string; params?: Record<string, unknown> };
        buf = buf.slice(at + 1);
        const result = msg.method === "hello" ? { app: "Ardia", version: "0.2.53", protocol: 4 } : answer(msg.method, msg.params);
        socket.write(`${JSON.stringify({ id: msg.id, result })}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(path.join(dir, "ArdiaControl.sock"), resolve));
  servers.push(server);
  return { dir, opens, methods };
}

function session(dir: string, opens: Op[]): { state: State; browser: FakeBrowser } {
  const browser = new FakeBrowser((method, params) => {
    if (method === "Target.getTargets") {
      return { targetInfos: opens.map((_, at) => ({ targetId: `T-${at + 1}`, type: "page", url: "about:blank", title: "" })) };
    }
    if (method === "Page.navigate") return { frameId: "FRAME-MAIN", loaderId: "LOADER-1" };
    if (method === "Runtime.callFunctionOn" && String(params["functionDeclaration"] ?? "").includes("readyState")) {
      return { result: { type: "string", value: "complete" } };
    }
    return undefined;
  });
  const endpoint = {
    ws: "ws://127.0.0.1:9222/devtools/browser/tok",
    source: path.join(dir, "ArdiaControl.json"),
    control: path.join(dir, "ArdiaControl.sock"),
    explicit: false,
    active: null,
    instance: "inst-container",
  };
  const state = new State(
    { session: "s-container", key: "k-container", owner: "k-container", browseFd: null, dataDir: dir, dataRoot: null, noAutoDialog: false, pinTab: false },
    async () => endpoint,
  );
  state.browser = browser as unknown as State["browser"];
  state.endpoint = endpoint;
  state.instance = endpoint.instance;
  return { state, browser };
}

const run = (state: State, command: string, argv: string[]) => dispatch(new Ctx(state, { no_changes: true }, "/", {}, null, command), command, argv);

describe("--container opens the tab in one of Ardia's containers", () => {
  test("tab new takes it beside --profile, and Ardia gets the profile's id and the container as typed", async () => {
    const { dir, opens } = await startApp();
    const { state } = session(dir, opens);
    const opened = await run(state, "tab", ["new", "--profile", "work", "--container", "staging"]);
    expect(opened.data).toMatchObject({ profile: "work", container: "staging", targetId: "T-1" });
    expect(opens).toEqual([{ op: "open", urls: ["about:blank"], profile: "p-work", container: "staging", activate: false }]);
  });

  test("open takes it alone, names no profile, and opens a new tab even when the session has one", async () => {
    const { dir, opens, methods } = await startApp();
    const { state } = session(dir, opens);
    await run(state, "open", ["https://one.example/", "--container", "Shopping"]);
    await run(state, "open", ["https://two.example/", "--container", "Shopping"]);
    expect(opens).toEqual(Array.from({ length: 2 }, () => ({ op: "open", urls: ["about:blank"], container: "Shopping", activate: false })));
    expect(methods).not.toContain("profiles.list");
    expect(state.current).toBe("T-2");
  });

  test("a container the profile doesn't have fails with Ardia's reason and never falls back to an ordinary tab", async () => {
    const { dir, opens } = await startApp();
    const { state, browser } = session(dir, opens);
    const failure = await run(state, "open", ["https://one.example/", "--profile", "Home", "--container", "Staging"]).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "not_found" });
    expect((failure as Error).message).toContain("Profile p-home has no container Staging");
    expect(browser.sent.map((sent) => sent.method)).not.toContain("Target.createTarget");
    expect(state.opened.size).toBe(0);
  });

  test("a lost container tab isn't replaced by one outside the container", async () => {
    const { dir, opens } = await startApp();
    const { state } = session(dir, opens);
    await run(state, "tab", ["new", "--container", "Shopping"]);
    expect(state.reopenLost).toBeNull();
  });

  test("it needs a name, and only goes where a new tab is opened", async () => {
    const { dir, opens } = await startApp();
    const { state } = session(dir, opens);
    await expect(run(state, "tab", ["new", "--container", ""])).rejects.toThrow("--container needs the name or id of an Ardia container");
    await expect(run(state, "open", ["https://one.example/", "--container", ""])).rejects.toThrow("--container needs the name or id of an Ardia container");
    await expect(run(state, "tab", ["list", "--container", "Shopping"])).rejects.toThrow("tab --container only applies to `tab new`");
    await expect(run(state, "open", ["https://one.example/", "--here", "--container", "Shopping"])).rejects.toThrow("can't take --container");
    expect(opens).toEqual([]);
  });

  test("the help for open and tab lists it", () => {
    expect(commandHelp("open")).toContain("[--profile name] [--container name]");
    expect(commandHelp("tab")).toContain("new [--label name] [--profile name] [--container name]");
  });
});
