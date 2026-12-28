import { expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_STDIN } from "../src/browse/read/args.ts";
import { START_TIMEOUT_MS } from "../src/browse/daemon/spawn.ts";
import { AUTO_REGISTRY, AUTO_SESSION_CAP, AUTO_TOKEN, lockAutoRead, openBrowseDir } from "../src/browse/session.ts";
import { close, closeDir } from "../src/privatefs.ts";
import { PROGRAM, scratch } from "./m3/daemon-helpers.ts";
import { CHROME_ENV, launchChrome, stop } from "./m3/harness/infra.ts";

test("read refuses an oversized URL list without fetching its prefix", async () => {
  const t = scratch();
  const requests: string[] = [];
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push(new URL(request.url).pathname);
      return new Response("<title>Fixture</title><h1>Local fixture</h1>", { headers: { "content-type": "text/html" } });
    },
  });
  const first = `${site.url}first\n`;
  const full = first + "#" + "🦦".repeat(MAX_STDIN - first.length - 2) + "\n";
  const oversized = full + `${site.url}second\n`;
  const run = async (argv: string[], stdin: string) => {
    const child = Bun.spawn([PROGRAM, "browse", "read", "--json", ...argv], {
      cwd: t.root,
      env: { ARDIA_DATA_DIR: t.data, ARDIA_CLI_HOME: t.root, ARDIA_TELEMETRY: "off" },
      stdin: Buffer.from(stdin),
      stdout: "pipe",
      timeout: 10_000,
    });
    const [status, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    return { status, answer: JSON.parse(stdout) };
  };
  try {
    const localForms = [["--http", "--raw", "--stdin"], ["--http", "--raw", "-"]];
    for (const argv of [...localForms, ["-"]]) {
      const result = await run(argv, oversized);
      expect(result.status).toBe(1);
      expect(result.answer).toMatchObject({
        success: false,
        code: "usage",
        error: "The URL list from stdin is over 1,048,576 characters; split it into smaller lists",
      });
      expect(requests).toEqual([]);
    }
    expect(existsSync(t.browse)).toBe(false);
    for (const argv of localForms) {
      const atLimit = await run(argv, full);
      expect(atLimit.status).toBe(0);
      expect(atLimit.answer.success).toBe(true);
    }
    expect(requests).toEqual(["/first", "/first"]);
  } finally {
    site.stop(true);
    t.done();
  }
}, 20_000);

test("an invalid idle timeout is reported without waiting for the URL list", async () => {
  const t = scratch();
  const child = Bun.spawn([PROGRAM, "browse", "read", "--json", "--idle-timeout=invalid", "-"], {
    cwd: t.root,
    env: { ARDIA_DATA_DIR: t.data, ARDIA_CLI_HOME: t.root, ARDIA_TELEMETRY: "off" },
    stdin: "pipe",
    stdout: "pipe",
    timeout: 3_000,
  });
  try {
    const [status, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(status).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({
      success: false,
      code: "usage_error",
      error: "--idle-timeout takes 10s, 3m, 1h or milliseconds",
    });
    expect(existsSync(t.browse)).toBe(false);
  } finally {
    child.stdin.end();
    t.done();
  }
});

test.skipIf(!process.env[CHROME_ENV])("a slow URL list keeps its existing automatic session when another agent needs a slot", async () => {
  const t = scratch();
  const requests: string[] = [];
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      requests.push(pathname);
      return new Response(`<title>Fixture</title><main>${pathname} retained its session.</main>`,
        { headers: { "content-type": "text/html" } });
    },
  });
  const profile = join(t.root, "profile");
  let chrome: Awaited<ReturnType<typeof launchChrome>> | null = null;
  const portProbe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
  const port = portProbe.port!;
  await portProbe.stop(true);
  const env = { PATH: process.env.PATH, HOME: t.root, ARDIA_DATA_DIR: t.data, ARDIA_CLI_HOME: t.root,
    ARDIA_TELEMETRY: "off", ARDIA_BROWSE_AUTO_SESSION: "1" };
  const args = (...command: string[]) => [PROGRAM, "browse", "--port", String(port), "--json", ...command];
  const run = async (agent: string, command: string[], stdin?: Buffer) => {
    const child = Bun.spawn(args(...command), {
      cwd: t.root, env: { ...env, ARDIA_AGENT_ID: agent }, stdin, stdout: "pipe", timeout: 10_000,
    });
    const [exit, output] = await Promise.all([child.exited, child.stdout.text()]);
    return { exit, output };
  };
  const waitingRead = () => Bun.spawn(args("read", "-"), {
    cwd: t.root, env: { ...env, ARDIA_AGENT_ID: "0" }, stdin: "pipe", stdout: "pipe", timeout: START_TIMEOUT_MS + 15_000,
  });
  try {
    chrome = await launchChrome(port, profile, [800, 600]);
    const file = join(t.browse, AUTO_REGISTRY);
    const registry = () => JSON.parse(readFileSync(file, "utf8"));
    const keys = new Set<string>();
    for (let i = 0; i < AUTO_SESSION_CAP; i += 1) {
      const opened = await run(String(i), ["open", `${site.url}start-${i}`]);
      expect(opened.exit, opened.output).toBe(0);
      for (const key of Object.keys(registry().sessions)) keys.add(key);
    }
    expect(keys.size).toBe(AUTO_SESSION_CAP);
    const [reading, next] = [...keys] as [string, string, ...string[]];
    const ranked = registry();
    const now = Math.trunc(Date.now() / 1000);
    ranked.sessions = Object.fromEntries([...keys].map((key, i) => [key, now - 100 + i]));
    const original = JSON.stringify(ranked);
    writeFileSync(file, original);

    const metadata = join(t.browse, `${reading}.json`);
    const entries = readdirSync(t.browse);
    const beforeRequests = [...requests];
    chmodSync(metadata, 0o644);
    try {
      const oversized = await run("0", ["read", "-"], Buffer.from(`${site.url}unused\n#` + "#".repeat(MAX_STDIN)));
      expect(oversized.exit).toBe(1);
      expect(JSON.parse(oversized.output).code).toBe("usage");
      expect(statSync(metadata).mode & 0o777).toBe(0o644);
      expect(readFileSync(file, "utf8")).toBe(original);
      expect(readdirSync(t.browse)).toEqual(entries);
      expect(requests).toEqual(beforeRequests);
    } finally {
      chmodSync(metadata, 0o600);
    }
    const dir = openBrowseDir(t.data);
    const closing = lockAutoRead(dir.fd, reading, true);
    try {
      expect(typeof closing).toBe("number");
      const late = await run("0", ["read", "-"], Buffer.from("/unused\n"));
      expect(late.exit).toBe(1);
      expect(JSON.parse(late.output).code).toBe("session_busy");
      expect(readFileSync(file, "utf8")).toBe(original);
      expect(requests).toEqual(beforeRequests);
    } finally {
      close(closing ?? undefined);
      closeDir(dir);
    }

    renameSync(metadata, `${metadata}.paused`);
    const child = waitingRead();
    try {
      // The daemon has its liveness lock in this startup window, before metadata is published.
      child.stdin.write(`#${" ".repeat(256 * 1024)}\n`);
      await child.stdin.flush();
      expect(readFileSync(file, "utf8")).toBe(original);
      const competing = await run("new", ["session", "list"]);
      expect(competing.exit, competing.output).toBe(0);
      const during = registry();
      expect(Object.keys(during.evicted)).toEqual([next]);
      expect(during.sessions[reading]).toBe(ranked.sessions[reading]);

      child.stdin.write("/relative\n");
      await child.stdin.flush();
      child.stdin.end();
      const [exit, output] = await Promise.all([child.exited, child.stdout.text()]);
      expect(exit, output).toBe(0);
      expect(output).toContain("/relative retained its session.");
    } finally {
      renameSync(`${metadata}.paused`, metadata);
      if (child.exitCode === null) child.kill();
      await child.exited;
    }

    // Only the reading session can be evicted while the other entries are starting.
    const starting = registry();
    starting.sessions = { [reading]: now, ...Object.fromEntries(Array.from({ length: AUTO_SESSION_CAP - 1 }, (_, i) => [`starting-${i}`, now])) };
    writeFileSync(file, JSON.stringify(starting));
    const late = waitingRead();
    try {
      late.stdin.write(`#${" ".repeat(256 * 1024)}\n`);
      await late.stdin.flush();
      const busy = await run("late", ["session", "list"]);
      expect(JSON.parse(busy.output).code).toBe("session_limit");
      await Bun.sleep(START_TIMEOUT_MS + 100);
      const admitted = await run("late", ["session", "list"]);
      expect(admitted.exit, admitted.output).toBe(0);
      expect(Object.keys(registry().evicted)).toContain(reading);
      const admittedRegistry = readFileSync(file, "utf8");
      const token = readFileSync(join(t.browse, AUTO_TOKEN), "utf8");
      late.stdin.write(`#${"#".repeat(MAX_STDIN)}\n`);
      await late.stdin.flush();
      late.stdin.end();
      const [exit, output] = await Promise.all([late.exited, late.stdout.text()]);
      expect(exit).toBe(1);
      expect(JSON.parse(output).code).toBe("usage");
      expect(readFileSync(file, "utf8")).toBe(admittedRegistry);
      expect(readFileSync(join(t.browse, AUTO_TOKEN), "utf8")).toBe(token);
    } finally {
      if (late.exitCode === null) late.kill();
      await late.exited;
    }
  } finally {
    if (chrome !== null) await run("cleanup", ["--session", "cleanup", "close", "--all"]);
    await stop(chrome);
    site.stop(true);
    t.done();
  }
}, 45_000);
