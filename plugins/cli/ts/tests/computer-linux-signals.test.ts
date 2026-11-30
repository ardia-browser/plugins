import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import "./libc-loaded.ts";
import { daemonTiming } from "../src/computer/daemon.ts";
import { displayTiming } from "../src/computer/linux.ts";
import {
  agentSetup, alive, box, emitSignal, holdLock, run, script, serves, SLOW_MS, useFixture,
} from "./computer-linux-fixture.ts";

useFixture();

test("r3 6 SIGTERM while a plain serve waits for the lock starts nothing", async () => {
  const b = box();
  await agentSetup(b);
  const release = await holdLock(b);
  displayTiming.lockTimeoutMs = 4000;
  try {
    const pending = run(b, ["serve"]);
    await Bun.sleep(400);
    emitSignal("SIGTERM");
    assert.equal(await pending, 143);
    assert.equal(b.io.errorCode, "interrupted");
  } finally {
    release();
  }
  assert.equal(serves(b), 0);
}, SLOW_MS);

test("r3 b SIGTERM while a plain serve waits for its child to bind is interrupted", async () => {
  const b = box();
  await agentSetup(b);
  process.env.FAKE_SERVE_HANG = "1";
  daemonTiming.startTimeoutMs = 8000;
  const pending = run(b, ["serve"]);
  const hang = path.join(b.cli, "cua-driver", "hang.pid");
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !fs.existsSync(hang)) await Bun.sleep(20);
  emitSignal("SIGTERM");
  assert.equal(await pending, 143);
  assert.equal(b.io.errorCode, "interrupted");
  assert.ok(!alive(Number.parseInt(fs.readFileSync(hang, "utf8"), 10)));
}, SLOW_MS);

test("r3 7 display run passes SIGTERM to the program", async () => {
  const b = box();
  await agentSetup(b);
  script(path.join(b.bin, "trapper"), "#!/bin/sh\ntrap 'exit 9' TERM\nsleep 20 &\nwait\n");
  process.env.PATH = `${b.bin}:${process.env.PATH}`;
  try {
    const pending = run(b, ["display", "run", "trapper"]);
    await Bun.sleep(600);
    emitSignal("SIGTERM");
    assert.equal(await pending, 9);
  } finally {
    process.env.PATH = (process.env.PATH ?? "").slice(b.bin.length + 1);
  }
}, SLOW_MS);
