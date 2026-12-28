import "./libc-loaded.ts";
import { fakeKeychain } from "./fake-keychain.ts";
import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { login, loginHooks, save, tools, withProfileLock } from "../src/browse/auth/vault.ts";
import { withSignal } from "../src/browse/cdp/cancel.ts";
import { safeCode } from "../src/browse/codes.ts";
import { parseConfig } from "../src/browse/daemon/config.ts";
import { Daemon } from "../src/browse/daemon/server.ts";
import { closeFd, takeLock } from "../src/browse/paths.ts";
import { MASKED, maskEchoes } from "../src/browse/snapshot/mask.ts";
import { Node } from "../src/browse/snapshot/tree.ts";
import { AUTO_LOCK, EVICT_TOKEN, holdAutoRead, openBrowseDir, withRegistry, writeRegistry } from "../src/browse/session.ts";
import { dumps } from "../src/json.ts";
import { addVaultSecret, clearSecrets, redact, redactJson } from "../src/redact.ts";
import { save as saveOut } from "../src/browse/outfile.ts";
import { config, keyOf, quietWatchdog, raw, type Scratch, scratch, socketFile, start } from "./m3/daemon-helpers.ts";
import { stop } from "./m3/harness/infra.ts";

setDefaultTimeout(30_000);
const temps: string[] = [];
const made: Scratch[] = [];
afterAll(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  for (const found of made.splice(0)) found.done();
});
afterEach(() => clearSecrets());

function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-review3-")));
  fs.chmodSync(dir, 0o700);
  temps.push(dir);
  return dir;
}

const noPrompt = async () => "";
const SEED = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

describe("login reads one locked snapshot of the profile", () => {
  test("metadata, password and TOTP secret are read together, after a concurrent save lets go", async () => {
    const dir = tempDir();
    const data = path.join(dir, "data");
    fs.mkdirSync(data, { mode: 0o700 });
    const keychain = fakeKeychain(dir);
    const finds = () => keychain.log().filter((line) => line.startsWith("find ")).length;
    const beforeTool = tools.security;
    const beforePage = loginHooks.currentOrNew;
    tools.security = keychain.tool;
    try {
      await save(data, "acme", { url: "https://acme.example/login", password_stdin: true, totp_stdin: true }, { stdin: () => `pw\n${SEED}\n`, isTTY: () => false, prompt: noPrompt });
      let released = false;
      const holder = withProfileLock(data, "acme", async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        released = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      let readsBeforeRelease = -1;
      loginHooks.currentOrNew = async () => {
        throw new Error("stop before the page");
      };
      const ctx = { state: { dataRoot: data }, humanize: false, timeout: 5, options: {} } as never;
      const attempt = login(ctx, ["acme"]).catch((error: unknown) => error);
      await new Promise((resolve) => setTimeout(resolve, 150));
      readsBeforeRelease = finds();
      await holder;
      const outcome = await attempt;
      expect(released).toBe(true);
      expect(readsBeforeRelease).toBe(0);
      expect((outcome as Error).message).toBe("stop before the page");
      expect(finds()).toBe(1);
    } finally {
      tools.security = beforeTool;
      loginHooks.currentOrNew = beforePage;
    }
  });
});

describe("an eviction close checks its reservation inside the daemon", () => {
  test("reads and eviction exclude one another from daemon startup through tab closing", async () => {
    const found = scratch();
    made.push(found);
    const daemon = quietWatchdog(new Daemon(parseConfig(dumps(config(found.data, "a-victim", {}, 9), "spaced"))));
    try {
      const token = Math.trunc(Date.now() / 1000) * 1000 + 42;
      withRegistry({ fd: daemon.dirFd }, (registry) => ({ registry: { ...registry, sessions: { [daemon.key]: 1 }, reserved: { [daemon.key]: token } }, value: null }));
      const stale = await withSignal(null, () => daemon.execute({ argv: ["close"], options: { json: true, [EVICT_TOKEN]: String(token + 1) } }));
      expect(stale[0]).toBe(1);
      expect(stale[1]).toContain('"code":"session_busy"');
      expect(daemon.stopping).toBe(false);
      const first = holdAutoRead(found.data, daemon.key);
      const second = holdAutoRead(found.data, daemon.key);
      closeFd(first);
      try {
        expect(first).toBeDefined();
        expect(second).toBeDefined();
        const waiting = await withSignal(null, () => daemon.execute({ argv: ["close"], options: { json: true, [EVICT_TOKEN]: String(token) } }));
        expect(waiting[0]).toBe(1);
        expect(waiting[1]).toContain('"code":"session_busy"');
        expect(daemon.stopping).toBe(false);
      } finally {
        closeFd(second);
      }
      let lateRead: number | null | undefined = null;
      daemon.watchdog.arm = () => {
        lateRead = holdAutoRead(found.data, daemon.key);
        closeFd(lateRead);
        return 0;
      };
      const current = await withSignal(null, () => daemon.execute({ argv: ["close"], options: { [EVICT_TOKEN]: String(token) } }));
      expect(current[0]).toBe(0);
      expect(daemon.stopping).toBe(true);
      expect(lateRead).toBeUndefined();
    } finally {
      daemon.releaseLock();
    }
  });

  test("an eviction reserved for a stopped daemon cannot close its replacement", async () => {
    const found = scratch();
    made.push(found);
    const session = "a-replaced";
    const token = Math.trunc(Date.now() / 1000) * 1000 + 42;
    const original = await start(found.data, session);
    const dir = openBrowseDir(found.data);
    const reserve = (held: number) => withRegistry(dir, (registry) => ({
      registry: { ...registry, sessions: { [original.key]: 1 }, reserved: { [original.key]: held } },
      value: null,
    }));
    let replacement: Awaited<ReturnType<typeof start>> | undefined;
    try {
      reserve(token);
      await stop(original.spawned.child);
      replacement = await start(found.data, session);
      const evict = (held: number) => raw(socketFile(found.data, original.key),
        JSON.stringify({ argv: ["close"], options: { json: true, [EVICT_TOKEN]: String(held) } }) + "\n");
      expect(JSON.parse((await evict(token)).text).code).toBe("session_busy");
      reserve(token + 1);
      expect(JSON.parse((await evict(token + 1)).text).exit).toBe(0);
    } finally {
      closeFd(dir.fd);
      if (replacement !== undefined) await stop(replacement.spawned.child);
      await stop(original.spawned.child);
    }
  });

  test("a session started without registry access refuses the first reservation and can be evicted after the registry recovers", async () => {
    const found = scratch();
    made.push(found);
    const session = "a-unregistered";
    const key = keyOf(session);
    const token = Math.trunc(Date.now() / 1000) * 1000 + 42;
    const dir = openBrowseDir(found.data);
    let started: Awaited<ReturnType<typeof start>> | undefined;
    try {
      const registry = { sessions: { [key]: 1 }, evicted: {}, reserved: { [key]: token } };
      writeRegistry(dir.fd, registry);
      const blocked = path.join(found.browse, AUTO_LOCK);
      fs.mkdirSync(blocked, { mode: 0o700 });
      started = await start(found.data, session);
      fs.rmdirSync(blocked);

      const evict = (held: number) => raw(socketFile(found.data, key),
        JSON.stringify({ argv: ["close"], options: { json: true, [EVICT_TOKEN]: String(held) } }) + "\n");
      expect(JSON.parse((await evict(token)).text).code).toBe("session_busy");
      withRegistry(dir, () => ({ registry: { ...registry, reserved: { [key]: token + 1 } }, value: null }));
      expect(JSON.parse((await evict(token + 1)).text).exit).toBe(0);
    } finally {
      closeFd(dir.fd);
      if (started !== undefined) await stop(started.spawned.child);
    }
  });

  test("an automatic session publishes its socket while another operation holds the registry lock", async () => {
    const found = scratch();
    made.push(found);
    const dir = openBrowseDir(found.data);
    let held: number | null = null;
    let started: Awaited<ReturnType<typeof start>> | undefined;
    try {
      held = takeLock(AUTO_LOCK, dir.fd);
      expect(typeof held).toBe("number");
      started = await start(found.data, "a-registry-held");
      expect(fs.existsSync(socketFile(found.data, started.key))).toBe(true);
    } finally {
      if (held !== null) closeFd(held);
      closeFd(dir.fd);
      if (started !== undefined) await stop(started.spawned.child);
    }
  });

  test.each(["write-only", "removed"])("a daemon with a %s log can still be evicted", async (logState) => {
    const found = scratch();
    made.push(found);
    const session = "a-log-state";
    const key = keyOf(session);
    const dir = openBrowseDir(found.data);
    const log = path.join(found.browse, `${key}.log`);
    let started: Awaited<ReturnType<typeof start>> | undefined;
    try {
      if (logState === "write-only") fs.writeFileSync(log, "", { mode: 0o200 });
      started = await start(found.data, session);
      if (logState === "removed") fs.unlinkSync(log);
      const token = Math.trunc(Date.now() / 1000) * 1000 + 42;
      withRegistry(dir, (registry) => ({ registry: { ...registry, sessions: { [key]: 1 }, reserved: { [key]: token } }, value: null }));
      const answer = await raw(socketFile(found.data, key), JSON.stringify({
        argv: ["close"],
        options: { json: true, [EVICT_TOKEN]: String(token) },
      }) + "\n");
      expect(JSON.parse(answer.text).exit, answer.text).toBe(0);
    } finally {
      closeFd(dir.fd);
      if (started !== undefined) await stop(started.spawned.child);
    }
  });
});

describe("short secrets in snapshots and JSON", () => {
  test("3- and 4-character secrets are masked as whole words, numeric or not", () => {
    const echo = new Node("StaticText", "pin abc, abcd and xabc; code 4321 vs 54321");
    maskEchoes([echo], ["abc", "4321"]);
    expect(echo.name).toBe(`pin ${MASKED}, abcd and xabc; code ${MASKED} vs 54321`);
    const long = new Node("StaticText", "tokenhunter22x");
    maskEchoes([long], ["hunter22"]);
    expect(long.name).toBe(`token${MASKED}x`);
  });

  test("a one-character secret leaves a JSON --out file valid", () => {
    addVaultSecret("e");
    addVaultSecret("2");
    for (const text of ["true\n", "false", "null", "12\n", " 3.25e2 ", '"value"', "[true, 12, null]", '{"a": 12, "b": false}']) {
      const out = redactJson(text);
      expect(() => JSON.parse(out)).not.toThrow();
    }
    expect(redactJson("true\n")).toBe("true\n");
    expect(JSON.parse(redactJson("12\n"))).toBe("***");
    const file = path.join(tempDir(), "value.json");
    saveOut(file, "12\n");
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toBe("***");
    expect(redact("12")).toBe("1***");
  });
});

describe("error codes", () => {
  test("profile_busy and session_busy survive to --json", () => {
    expect(safeCode("profile_busy")).toBe("profile_busy");
    expect(safeCode("session_busy")).toBe("session_busy");
  });
});
