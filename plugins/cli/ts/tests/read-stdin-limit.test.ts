import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { MAX_STDIN } from "../src/browse/read/args.ts";
import { PROGRAM, scratch } from "./m3/daemon-helpers.ts";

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
