import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROBE_TESTS = 4;
const PROBE_STARTS = 4;

test.skipIf(process.platform !== "darwin")("a test hears the end of a program that finished before spawn returned", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "ardia-early-exit-")));
  try {
    const library = path.join(dir, "early-exit.dylib");
    const note = path.join(dir, "ended");
    fs.writeFileSync(note, "");
    const built = spawnSync("/usr/bin/xcrun", ["clang", "-std=c11", "-Wall", "-Wextra", "-Werror", "-dynamiclib", "-o", library, path.join(TS_DIR, "tests", "early-exit.c")], { encoding: "utf8", timeout: 60_000 });
    expect(built.stderr).toBe("");
    expect(built.status).toBe(0);
    const ran = spawnSync(process.execPath, ["test", "./tests/early-exit-probe.ts"], { cwd: TS_DIR, encoding: "utf8", timeout: 60_000, env: { ...process.env, DYLD_INSERT_LIBRARIES: library, EARLY_EXIT_NOTE: note } });
    expect(ran.stderr).toContain(`${PROBE_TESTS} pass`);
    expect(ran.stderr).toContain(" 0 fail");
    expect(ran.status).toBe(0);
    expect(fs.statSync(note).size).toBe(PROBE_STARTS);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 150_000);
