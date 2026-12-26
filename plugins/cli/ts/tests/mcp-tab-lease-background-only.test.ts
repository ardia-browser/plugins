import { describe, expect, test } from "bun:test";
import { Browser } from "../src/browse/cdp/browser.ts";
import { parseConfig } from "../src/browse/daemon/config.ts";
import { tabLine } from "../src/browse/commands/tabs.ts";
import { mcpArgv, SessionDaemon } from "../src/mcp/index.ts";
import { McpServer } from "../src/mcp/server.ts";
import type { Daemon } from "../src/mcp/tools.ts";

describe("mcp --background-only and per-tab lease", () => {
  test("mcpArgv parses --background-only flag", () => {
    const parsed = mcpArgv(["mcp", "--background-only", "--read-only"]);
    expect(parsed).toBeDefined();
    expect(parsed && !("error" in parsed) && parsed.backgroundOnly).toBe(true);
    expect(parsed && !("error" in parsed) && parsed.readOnly).toBe(true);

    const normal = mcpArgv(["mcp"]);
    expect(normal && !("error" in normal) && normal.backgroundOnly).toBe(false);
  });

  test("parseConfig parses background_only and defaults to false", () => {
    const base = {
      session: "agent-1",
      key: "a".repeat(24),
      data_root: "/tmp/ardia-test",
    };
    expect(parseConfig(JSON.stringify(base)).backgroundOnly).toBe(false);
    expect(parseConfig(JSON.stringify({ ...base, background_only: true })).backgroundOnly).toBe(true);
  });

  test("Browser blocks foreground/activation CDP methods in backgroundOnly mode", async () => {
    const browser = new Browser({ ws: "ws://127.0.0.1:1/devtools/browser/test" }, () => undefined, undefined, true);
    await expect(browser.send("Page.bringToFront")).rejects.toThrow("Background-only mode is enabled");
    await expect(browser.send("Target.activateTarget", { targetId: "t1" })).rejects.toThrow("Background-only mode is enabled");
    await expect(browser.send("Browser.setWindowBounds", { windowId: 1 })).rejects.toThrow("Background-only mode is enabled");
    await expect(browser.send("Target.createTarget", { url: "about:blank" })).rejects.toThrow("Background-only mode is enabled");
    await expect(browser.send("Target.createTarget", { url: "about:blank", background: true, newWindow: true })).rejects.toThrow("Background-only mode is enabled");
  });

  test("McpServer appends background-only guidance only when enabled", async () => {
    const stubDaemon: Daemon = {
      async run() {
        return { exit: 0, out: "", err: "", code: null };
      },
    };
    const bg = new McpServer({ daemon: stubDaemon, version: "0.12.1", backgroundOnly: true });
    const bgInit = (await bg.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })) as { result: { instructions: string } };
    expect(bgInit.result.instructions).toContain("--background-only");
    expect(bgInit.result.instructions).toContain("tab release");

    const normal = new McpServer({ daemon: stubDaemon, version: "0.12.1", backgroundOnly: false });
    const normalInit = (await normal.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })) as { result: { instructions: string } };
    expect(normalInit.result.instructions).not.toContain("--background-only");
  });

  test("tabLine formats exclusive lease annotations", () => {
    const own = tabLine(
      { tabId: "t1", title: "Example", url: "https://example.com", active: true, leasedBy: "agent-a", leasedBySession: true },
      "agent-a",
    );
    expect(own).toContain("controlled by this session");

    const other = tabLine(
      { tabId: "t2", title: "Other", url: "https://example.org", active: false, leasedBy: "agent-b", leasedBySession: false },
      "agent-a",
    );
    expect(other).toContain("controlled by session agent-b (locked)");
  });

  test("SessionDaemon derives distinct sessions for different agent thread IDs", () => {
    const prev = process.env["T3CODE_THREAD_ID"];
    try {
      const parsedA = mcpArgv(["mcp"]);
      const parsedB = mcpArgv(["mcp"]);
      if (!parsedA || "error" in parsedA || !parsedB || "error" in parsedB) throw new Error("unexpected parse");

      process.env["T3CODE_THREAD_ID"] = "thread-alpha";
      const daemonA = new SessionDaemon(parsedA.found, undefined, () => "shared-cwd");

      process.env["T3CODE_THREAD_ID"] = "thread-beta";
      const daemonB = new SessionDaemon(parsedB.found, undefined, () => "shared-cwd");

      expect(daemonA.session).toStartWith("agent-");
      expect(daemonB.session).toStartWith("agent-");
      expect(daemonA.session).not.toBe(daemonB.session);
      expect(daemonA.key).not.toBe(daemonB.key);
    } finally {
      if (prev === undefined) delete process.env["T3CODE_THREAD_ID"];
      else process.env["T3CODE_THREAD_ID"] = prev;
    }
  });
});
