import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PROGRAM, scratch } from "./m3/daemon-helpers.ts";

test("history rejects non-finite days and accepts long finite lookbacks", () => {
  const t = scratch();
  const profile = path.join(t.data, "Chromium", "Default");
  try {
    mkdirSync(profile, { recursive: true });
    writeFileSync(path.join(t.data, "Chromium", "ArdiaControl.json"), JSON.stringify({
      pid: process.pid,
      port: 9222,
      browser: "/devtools/browser/history-fixture",
    }), { mode: 0o600 });
    const db = new Database(path.join(profile, "History"));
    try {
      db.exec(`
        CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, hidden INTEGER, visit_count INTEGER);
        CREATE TABLE visits (id INTEGER PRIMARY KEY, url INTEGER, visit_time INTEGER, transition INTEGER);
        INSERT INTO urls VALUES (1, 'https://example.test/old', 'Old visit', 0, 1);
        INSERT INTO visits VALUES (1, 1, 11644473600000000, 0);
      `);
    } finally {
      db.close();
    }
    const run = (days: string) => Bun.spawnSync([PROGRAM, "history", `--days=${days}`, "--json"], {
      env: { ARDIA_DATA_DIR: t.data, ARDIA_CLI_HOME: t.root, ARDIA_TELEMETRY: "off" },
      timeout: 10_000,
    });
    for (const days of ["1e309", "-1e309"]) {
      const result = run(days);
      expect(result.exitCode).toBe(1);
      expect(result.stdout.toString()).toBe("");
      expect(result.stderr.toString()).toBe("ardia history: --days must be a finite number\n");
    }
    expect(JSON.parse(run("1").stdout.toString())).toEqual([]);
    for (const days of ["1e12", "1e308"]) {
      const result = run(days);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toMatchObject([{ url: "https://example.test/old", visits: 1 }]);
    }
  } finally {
    t.done();
  }
});
