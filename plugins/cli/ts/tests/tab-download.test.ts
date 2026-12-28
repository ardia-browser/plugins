import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import "./libc-loaded.ts";
import { waitDownload } from "../src/browse/commands/act.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import { Gated } from "../src/browse/daemon-errors.ts";
import { State } from "../src/browse/state/state.ts";

const dirs: string[] = [];
const servers: net.Server[] = [];

afterAll(() => {
  for (const server of servers) server.close();
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

type Row = Record<string, unknown>;

async function ardia(options: { interceptors?: boolean; setter?: boolean; deafRestores?: boolean; policy?: Row; loseRestores?: number; downloads?: Row[] } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-tab-dl-")));
  dirs.push(dir);
  const downloads: Row[] = options.downloads ?? [];
  const policies: Row[] = [];
  const asked: unknown[] = [];
  let policy: Row = options.policy ?? { mode: "record" };
  let lose = options.loseRestores ?? 0;
  const server = net.createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const message = JSON.parse(buffer.slice(0, at)) as { id: number; method: string; params?: Row };
        buffer = buffer.slice(at + 1);
        const reply = (body: Row) => socket.write(`${JSON.stringify({ id: message.id, ...body })}\n`);
        if (message.method === "hello") reply({ result: { app: "Ardia", version: "0.2.53", protocol: 4 } });
        else if (message.method === "windows") reply({ result: [{ id: "w-1", tabs: [{ id: "tab-1", targetId: "T1" }, { id: "tab-2", targetId: "T2" }] }] });
        else if (options.interceptors === false) reply({ error: { code: "unknown_method", message: `Unknown method ${message.method}` } });
        else {
          if (message.method === "tabs.setInterceptors") {
            if (options.setter === false) {
              reply({ error: { code: "unknown_method", message: "Unknown method" } });
              continue;
            }
            asked.push(message.params?.["tab"]);
            const next = message.params?.["downloads"] as Row;
            if (next["mode"] === "record" && lose > 0) {
              lose -= 1;
              reply({ error: { code: "timeout", message: "no answer" } });
              continue;
            }
            if (next["directory"] !== undefined && !fs.existsSync(String(next["directory"]))) {
              reply({ error: { code: "failed", message: "directory isn't there" } });
              continue;
            }
            policy = { ...policy, ...next };
            policies.push(next);
            if (options.deafRestores && next["mode"] === "record") {
              reply({ error: { code: "timeout", message: "no answer" } });
              continue;
            }
          }
          reply({ result: { tab: "tab-1", downloads, policy: { downloads: policy } } });
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(path.join(dir, "ArdiaControl.sock"), resolve));
  servers.push(server);

  const endpoint = { ws: "ws://fake", source: "ARDIA_PORT=9222", explicit: true, active: null, instance: "inst" };
  const state = new State({ session: "s", key: "k", owner: "k", browseFd: null, dataDir: dir, dataRoot: null, noAutoDialog: true, pinTab: false }, async () => endpoint);
  state.browser = {
    alive: true,
    send: async (method: string) => {
      throw new Gated(method, "on the browser target");
    },
  } as never;
  state.endpoint = endpoint;
  state.instance = "inst";
  state.current = "T1";
  state.targetInfos.set("T2", { targetId: "T2", type: "page", url: "https://other.test/", title: "Other" });
  state.targetInfos.set("T1", { targetId: "T1", type: "page", url: "https://shop.test/", title: "Shop" });
  state.connect = async () => undefined;
  state.page = async () => ({ targetId: "T1" }) as never;

  const elsewhere = (guid: string, state: string) => downloads.push({ guid, filename: "own.pdf", path: path.join(dir, "Downloads", "own.pdf"), state });
  const start = (guid: string, outcome: string) => {
    const file = path.join(String(policy["directory"]), "report.pdf");
    if (outcome === "complete") fs.writeFileSync(file, guid);
    downloads.push({ guid, filename: "report.pdf", path: file, state: outcome });
  };
  const out = path.join(dir, "out");
  const leave = (owner: number) => {
    const directory = path.join(out, "ardia-browse-download-old");
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, ".ardia-waiting-policy.json"), JSON.stringify({ owner, policy: { mode: "record" } }));
    policy = { mode: "redirect", directory };
  };
  return { ctx: new Ctx(state, {}, dir, {}, null, "download"), out, policies, asked, start, elsewhere, mode: () => policy["mode"], leave, answerRestores: () => (lose = 0) };
}

test("a download the engine won't redirect browser-wide is saved through its own tab", async () => {
  const { ctx, out, policies, start } = await ardia({ downloads: [{ guid: "old", filename: "old.pdf", path: "/gone/old.pdf", state: "complete" }] });
  const target = path.join(out, "mine.pdf");
  expect(await waitDownload(ctx, async () => start("new", "complete"), target, 5)).toBe(target);
  expect(fs.readFileSync(target, "utf8")).toBe("new");
  expect(fs.readdirSync(out)).toEqual(["mine.pdf"]);
  expect(policies.map((policy) => policy["mode"])).toEqual(["redirect", "record"]);
});

test("without a path the file keeps the name the page gave it", async () => {
  const { ctx, start } = await ardia();
  const saved = await waitDownload(ctx, async () => start("g", "complete"), null, 5);
  dirs.push(path.dirname(saved));
  expect(path.basename(saved)).toBe("report.pdf");
  expect(fs.readFileSync(saved, "utf8")).toBe("g");
});

test("downloads one after the other each save, and the tab ends with the policy it had", async () => {
  const { ctx, out, start, mode } = await ardia();
  for (const name of ["one", "two", "three"]) {
    await waitDownload(ctx, async () => start(name, "complete"), path.join(out, name), 5);
    expect(mode()).toBe("record");
  }
  expect(fs.readdirSync(out).sort()).toEqual(["one", "three", "two"]);
});

test("a canceled, a failed and a missing download each say so, and the tab gets its own policy back", async () => {
  for (const [outcome, message] of [["cancelled", "The download was canceled"], ["interrupted", "The download failed"], [null, "No download finished"]] as const) {
    const { ctx, out, policies, start } = await ardia();
    const trigger = async () => {
      if (outcome !== null) start("g", outcome);
    };
    await expect(waitDownload(ctx, trigger, path.join(out, "x.pdf"), 0.3)).rejects.toThrow(message);
    expect(policies.at(-1)).toEqual({ mode: "record" });
    expect(fs.readdirSync(out)).toEqual([]);
  }
});

test("a second wait on the same tab is refused and leaves the first one saving", async () => {
  const { ctx, out, policies, start } = await ardia();
  const target = path.join(out, "one.pdf");
  let refused: unknown;
  await waitDownload(
    ctx,
    async () => {
      refused = await waitDownload(ctx, null, path.join(out, "two.pdf"), 1).catch((error: unknown) => error);
      start("g", "complete");
    },
    target,
    5,
  );
  expect((refused as { code?: string }).code).toBe("download_busy");
  expect(fs.readdirSync(out)).toEqual(["one.pdf"]);
  expect(policies.map((policy) => policy["mode"])).toEqual(["redirect", "record"]);
});

test("an Ardia without per-tab download settings keeps the refusal", async () => {
  const { ctx, out } = await ardia({ interceptors: false });
  await expect(waitDownload(ctx, null, path.join(out, "x.pdf"), 1)).rejects.toThrow("download");
  expect(fs.existsSync(out)).toBe(false);
});

test("a download that was already going to the user's own folder is left there", async () => {
  for (const outcome of ["complete", "in_progress", "cancelled"]) {
    const { ctx, out, start, elsewhere } = await ardia();
    const target = path.join(out, "mine.pdf");
    const trigger = async () => {
      elsewhere("own", outcome);
      start("mine", "complete");
    };
    expect(await waitDownload(ctx, trigger, target, 5)).toBe(target);
    expect(fs.readFileSync(target, "utf8")).toBe("mine");
  }
});

test("a click in another tab redirects that tab, not the current one", async () => {
  const { ctx, out, asked, start } = await ardia();
  await waitDownload(ctx, async () => start("g", "complete"), path.join(out, "a"), 5, { targetId: "T2" } as never);
  expect(asked).toEqual(["tab-2", "tab-2"]);
  await waitDownload(ctx, async () => start("h", "complete"), path.join(out, "b"), 5);
  expect(asked.slice(2)).toEqual(["tab-1", "tab-1"]);
});

test("a restore that got no answer is tried again", async () => {
  const { ctx, out, start, mode } = await ardia({ loseRestores: 1 });
  await waitDownload(ctx, async () => start("g", "complete"), path.join(out, "a"), 5);
  expect(mode()).toBe("record");
  expect(ctx.state.notice).toBe(null);
  expect(fs.readdirSync(out)).toEqual(["a"]);
});

test("a tab that couldn't get its own setting back says so, and the next download puts it back", async () => {
  const { ctx, out, start, mode, answerRestores } = await ardia({ loseRestores: 99 });
  await waitDownload(ctx, async () => start("g", "complete"), path.join(out, "a"), 5);
  expect(fs.readFileSync(path.join(out, "a"), "utf8")).toBe("g");
  expect(mode()).toBe("redirect");
  expect(ctx.state.notice).toContain("Couldn't confirm that this tab saves downloads where it did before");
  await waitDownload(ctx, async () => start("h", "complete"), path.join(out, "b"), 5);
  expect(mode()).toBe("redirect");
  answerRestores();
  await waitDownload(ctx, async () => start("i", "complete"), path.join(out, "c"), 5);
  expect(mode()).toBe("record");
  expect(fs.readFileSync(path.join(out, "c"), "utf8")).toBe("i");
  expect(fs.readdirSync(out).sort()).toEqual(["a", "b", "c"]);
});

test("a wait whose process died doesn't block the tab", async () => {
  const { ctx, out, start, mode, leave } = await ardia();
  const gone = Bun.spawnSync(["true"], { timeout: 5000 }).pid;
  leave(gone);
  await waitDownload(ctx, async () => start("g", "complete"), path.join(out, "a"), 5);
  expect(mode()).toBe("record");
  expect(fs.readdirSync(out)).toEqual(["a"]);
});

test("a restore that landed without an answer counts as restored", async () => {
  const { ctx, out, start } = await ardia({ deafRestores: true });
  await waitDownload(ctx, async () => start("g", "complete"), path.join(out, "a"), 5);
  expect(ctx.state.notice).toBe(null);
  expect(fs.readdirSync(out)).toEqual(["a"]);
});

test("an Ardia that can only read the setting keeps the refusal and leaves no folder", async () => {
  const { ctx, out } = await ardia({ setter: false });
  await expect(waitDownload(ctx, null, path.join(out, "x.pdf"), 1)).rejects.toThrow("download");
  expect(ctx.state.notice).toBe(null);
  expect(fs.readdirSync(out)).toEqual([]);
});

test("a folder the user redirected the tab to is kept, whatever its name", async () => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-browse-download-")));
  dirs.push(directory);
  const { ctx, out, policies, start } = await ardia({ policy: { mode: "redirect", directory } });
  await waitDownload(ctx, async () => start("g", "complete"), path.join(out, "a"), 5);
  expect(policies.at(-1)).toEqual({ mode: "redirect", directory });
  expect(fs.existsSync(directory)).toBe(true);
});

test("a download still running at the time limit keeps its folder", async () => {
  const { ctx, out, start, mode } = await ardia();
  await expect(waitDownload(ctx, async () => start("g", "in_progress"), path.join(out, "a"), 0.2)).rejects.toThrow("report.pdf is still downloading to");
  expect(mode()).toBe("record");
  const [folder] = fs.readdirSync(out);
  expect(fs.readdirSync(path.join(out, String(folder)))).toEqual([]);
});

test("a second file from the same click is kept and named", async () => {
  const { ctx, out, start, policies } = await ardia();
  const trigger = async () => {
    fs.writeFileSync(path.join(String(policies[0]?.["directory"]), "other.pdf"), "other");
    start("g", "complete");
  };
  await waitDownload(ctx, trigger, path.join(out, "a"), 5);
  const folder = fs.readdirSync(out).find((name) => name !== "a");
  expect(fs.readdirSync(path.join(out, String(folder)))).toEqual(["other.pdf"]);
  expect(ctx.state.notice).toContain(String(folder));
});
