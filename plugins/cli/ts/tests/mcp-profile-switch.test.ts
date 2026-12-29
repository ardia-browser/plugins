import { afterEach, describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import { type Runner, takeRunner, whenReady } from "../src/browse/script/host.ts";
import { McpServer } from "../src/mcp/server.ts";
import type { Daemon, DaemonAnswer, DaemonRequest } from "../src/mcp/tools.ts";

type Tab = { tabId: string; targetId: string; url: string; profile: string; openedBySession: boolean; container?: string };

const PROFILES: Record<string, string> = { Personal: "p-personal", Work: "p-work", Side: "p-side" };
const HOME = "https://personal.example/inbox";

class ScriptDaemon implements Daemon {
  tabs: Tab[] = [{ tabId: "t1", targetId: "T1", url: HOME, profile: "p-personal", openedBySession: false }];
  current: string | null = "T1";
  readonly runners = new Set<Runner>();
  private repl: Runner | null = null;
  private lane: Promise<unknown> = Promise.resolve();
  private opened = 1;

  run(request: DaemonRequest): Promise<DaemonAnswer> {
    const answer = this.lane.then(() => this.script(request));
    this.lane = answer.catch(() => undefined);
    return answer;
  }

  close(): void {
    for (const runner of this.runners) runner.kill();
    this.runners.clear();
  }

  private async start(): Promise<Runner> {
    const { runner } = takeRunner();
    this.runners.add(runner);
    await whenReady(runner);
    return runner;
  }

  private async script(request: DaemonRequest): Promise<DaemonAnswer> {
    if (request.argv[0] !== "script") throw new Error(`unexpected command: ${request.argv.join(" ")}`);
    const repl = request.argv.includes("--repl");
    if (request.argv.includes("--reset")) {
      this.repl?.kill();
      this.repl = null;
    }
    const runner = repl ? (this.repl ??= await this.start()) : await this.start();
    try {
      runner.send({ type: "start", source: request.stdin ?? "", state: "{}", readBatch: 100, stateLimit: 1024 * 1024, repl, spill: 0 });
      for (;;) {
        const event = await runner.next();
        if (event.type === "request") {
          const asked = JSON.parse(event.request) as Record<string, unknown>;
          runner.send({ type: "reply", id: asked["id"] as number, answer: JSON.stringify(this.command(asked)) });
        } else if (event.type === "done") {
          const result = JSON.parse(event.result) as { kind: string; value?: unknown; message?: string };
          if (result.kind === "error") return { exit: 1, out: "", err: `✗ ${result.message}\n`, code: "script_failed", activeTab: null };
          const value = result.value;
          return { exit: 0, out: `${typeof value === "string" ? value : JSON.stringify(value ?? null)}\n`, err: "", code: null, activeTab: null };
        } else if (event.type === "exit") {
          throw new Error(`runner exited early: ${String(event.code ?? event.signal)}`);
        }
      }
    } finally {
      if (!repl) runner.kill();
    }
  }

  private command(asked: Record<string, unknown>): Record<string, unknown> {
    const argv = asked["argv"] as string[];
    const flag = argv.indexOf("--profile");
    const name = flag < 0 ? null : (argv[flag + 1] as string);
    if (name !== null && PROFILES[name] === undefined) return { ok: false, error: `No profile named ${name}`, code: "usage" };
    const done = (data: Record<string, unknown>, ranOn?: string) => ({ ok: true, text: "", data, ...(ranOn ? { ranOn } : {}) });
    if (argv[0] === "tab" && argv[1] === "list") return done({ tabs: this.tabs.filter((tab) => name === null || tab.profile === PROFILES[name]) });
    if (argv[0] === "tab" && argv[1] === "new") {
      const n = (this.opened += 1);
      const url = argv[2] !== undefined && !argv[2].startsWith("--") ? argv[2] : "about:blank";
      const tab = { tabId: `t${n}`, targetId: `T${n}`, url, profile: name === null ? "p-personal" : (PROFILES[name] as string), openedBySession: true };
      this.tabs.push(tab);
      const activate = asked["activate"] === true || this.current === null;
      if (activate) this.current = tab.targetId;
      return done({ ...tab, owned: true }, activate ? tab.targetId : undefined);
    }
    if (argv[0] === "tab" && argv[1] === "close") {
      this.tabs = this.tabs.filter((tab) => tab.targetId !== argv[2] && tab.tabId !== argv[2]);
      return done({ closed: argv[2] });
    }
    if (argv[0] === "tab" && argv.length === 2) {
      this.current = argv[1] as string;
      return done({ targetId: argv[1] }, argv[1]);
    }
    if (argv[0] === "get" && argv[1] === "url") return done({ url: this.tabs.find((tab) => tab.targetId === this.current)?.url });
    return { ok: false, error: `unexpected command: ${argv.join(" ")}`, code: "usage" };
  }
}

const daemons: ScriptDaemon[] = [];

afterEach(() => {
  for (const daemon of daemons.splice(0)) daemon.close();
});

function session(): { daemon: ScriptDaemon; server: McpServer; repl: (args: Record<string, unknown>) => Promise<{ text: string; failed: boolean }> } {
  const daemon = new ScriptDaemon();
  daemons.push(daemon);
  const server = new McpServer({ daemon, version: "0" });
  let id = 0;
  const repl = async (args: Record<string, unknown>) => {
    const reply = await server.handle({ jsonrpc: "2.0", id: (id += 1), method: "tools/call", params: { name: "browser_repl", arguments: args } });
    const result = reply?.["result"] as { content: { text: string }[]; isError?: boolean };
    const text = result.content[0]!.text.replace(/<\/?page-data[^>]*>/gu, "").trim();
    return { text, failed: result.isError === true };
  };
  return { daemon, server, repl };
}

const WHERE = "return (await browse('get', 'url')).data.url;";

describe("browser_repl counts a profile or container switch only once it happened", () => {
  test("a call after a mistyped profile behaves as if that call had never been made", async () => {
    const { daemon, repl } = session();
    await repl({ code: "const kept = 'still here';" });

    const mistyped = await repl({ code: "return 'ran';", profile: "Wrok" });
    expect(mistyped.failed).toBe(true);
    expect(mistyped.text).toContain("No profile named Wrok");

    expect(await repl({ code: "await openTab('https://next.example/'); return kept;" })).toEqual({ text: "still here", failed: false });
    expect(daemon.tabs.at(-1)).toMatchObject({ url: "https://next.example/", profile: "p-personal" });
  });

  test("a container with no open tab is not remembered, so an open tab is still reused", async () => {
    const { daemon, repl } = session();
    await repl({ code: "const kept = 1;" });

    const missing = await repl({ code: "return 'ran';", container: "Banking" });
    expect(missing).toEqual({ text: "✗ No open tab matches requested container Banking", failed: true });

    expect((await repl({ code: `await openOrAttachTab('${HOME}'); return kept;` })).text).toBe("1");
    expect(daemon.tabs).toHaveLength(1);
  });

  test("a profile with no open tab has the session on the new tab in that same call", async () => {
    const { daemon, repl } = session();
    await repl({ code: "return 1;" });

    expect((await repl({ code: WHERE, profile: "Work" })).text).toBe("about:blank");
    expect(daemon.tabs.find((tab) => tab.targetId === daemon.current)?.profile).toBe("p-work");
  });

  test("code that fails after the switch leaves the new profile remembered", async () => {
    for (const code of ["throw new Error('boom');", "const = ;"]) {
      const { daemon, repl } = session();
      await repl({ code: "return 1;" });
      expect((await repl({ code, profile: "Work" })).failed).toBe(true);

      await repl({ code: "await openTab('https://later.example/');" });
      expect(daemon.tabs.at(-1)).toMatchObject({ url: "https://later.example/", profile: "p-work" });
    }
  });

  test("the code runs on the switched tab even if another client moved the session since", async () => {
    const { daemon, repl } = session();
    await repl({ code: "await openTab('https://work.example/', { profile: 'Work' });" });
    const run = daemon.run.bind(daemon);
    daemon.run = async (request) => {
      const answer = await run(request);
      if (!request.argv.includes("--repl")) daemon.current = "T1";
      return answer;
    };

    expect((await repl({ code: WHERE, profile: "Work" })).text).toBe("https://work.example/");
  });

  test("a switch whose code never reached the REPL still drops the old variables", async () => {
    const { daemon, repl } = session();
    await repl({ code: "const kept = 'personal';" });
    const run = daemon.run.bind(daemon);
    daemon.run = (request) => (request.argv.includes("--repl") ? Promise.reject(new Error("connection dropped")) : run(request));
    expect((await repl({ code: "return 1;", profile: "Work" })).failed).toBe(true);
    daemon.run = run;

    expect((await repl({ code: "return typeof kept;" })).text).toBe("undefined");
    expect((await repl({ code: "const later = 2;" })).failed).toBe(false);
    expect((await repl({ code: "return later;" })).text).toBe("2");
  });

  test("closeTabs() still closes the tab the switch opened", async () => {
    const { daemon, repl } = session();
    await repl({ code: "return 1;", profile: "Work" });
    expect(daemon.tabs).toHaveLength(2);

    await repl({ code: "await closeTabs();" });
    expect(daemon.tabs.map((tab) => tab.targetId)).toEqual(["T1"]);
  });

  test("overlapping calls naming different profiles each run in their own", async () => {
    const { repl } = session();
    await repl({ code: "await openTab('https://work.example/', { profile: 'Work' }); await openTab('https://side.example/', { profile: 'Side' });" });

    const answers = await Promise.all([repl({ code: WHERE, profile: "Work" }), repl({ code: WHERE, profile: "Side" }), repl({ code: WHERE })]);
    expect(answers.map((answer) => answer.text)).toEqual(["https://work.example/", "https://side.example/", "https://side.example/"]);
  });

  test("what the daemon runs beside a script, close included, is not held behind a switch", async () => {
    const { daemon, server, repl } = session();
    const seen: string[] = [];
    let finish = () => {};
    const finished = new Promise<void>((resolve) => (finish = resolve));
    const run = daemon.run.bind(daemon);
    daemon.run = async (request) => {
      if (request.argv[0] !== "script") {
        seen.push(request.argv.join(" "));
        return { exit: 0, out: "ok\n", err: "", code: null, activeTab: null };
      }
      if (request.argv.includes("--repl")) await finished;
      return run(request);
    };
    const act = (command: string) => server.handle({ jsonrpc: "2.0", id: command, method: "tools/call", params: { name: "browser_act", arguments: { command } } });

    const switching = repl({ code: "return 1;", profile: "Work" });
    const held = act("snapshot -i");
    await Promise.all(["close", "console", "errors", "cdp events"].map(act));
    expect(seen).toEqual(["close", "console", "errors", "cdp events"]);

    finish();
    await switching;
    await held;
    expect(seen.at(-1)).toBe("snapshot -i");

    seen.length = 0;
    await Promise.all(["click @e1", "close"].map(act));
    expect(seen).toEqual(["click @e1", "close"]);
  });

  test("a call cancelled while it waits for a switch never runs", async () => {
    const { daemon, server, repl } = session();
    const switching = repl({ code: "return 1;", profile: "Work" });
    const waiting = server.handle({ jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "browser_repl", arguments: { code: "await openTab('https://never.example/');" } } });
    await server.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 99 } });

    expect(await waiting).toBeUndefined();
    await switching;
    await repl({ code: "return 2;" });
    expect(daemon.tabs.some((tab) => tab.url === "https://never.example/")).toBe(false);
  });
});
