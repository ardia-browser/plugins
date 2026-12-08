import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "bun:test";
import "./libc-loaded.ts";
import { ControlFailure, HELLO_WAIT, withSession } from "../src/control.ts";
import { Service } from "../src/hooks/service.ts";
import { type Value } from "../src/json.ts";
import { connectStream, Unreachable } from "../src/stream.ts";
import { until } from "./fake-ardia.ts";

const scratch = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "hw-")));
process.on("exit", () => fs.rmSync(scratch, { recursive: true, force: true }));
let counter = 0;

type Held = { dir: string; connections: () => number; stop(): Promise<void> };

// An Ardia that keeps a program's hello unread, as it does while its "allow this program" prompt is up, then answers
// it `holdMs` later (never, when there is none).
function holding(holdMs: number | undefined): Promise<Held> {
  counter += 1;
  const dir = path.join(scratch, `d${counter}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  const sockets = new Set<net.Socket>();
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const end = buffer.indexOf("\n");
      if (end < 0 || holdMs === undefined) return;
      const request = JSON.parse(buffer.slice(0, end)) as { id: number };
      buffer = buffer.slice(end + 1);
      setTimeout(() => socket.write(`${JSON.stringify({ id: request.id, result: { app: "Ardia", version: "9.9", protocol: 4 } })}\n`), holdMs);
    });
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });
  return new Promise((resolve) =>
    server.listen(path.join(dir, "ArdiaControl.sock"), () =>
      resolve({
        dir,
        connections: () => connections,
        stop: () => {
          for (const socket of sockets) socket.destroy();
          return new Promise((done) => server.close(() => done()));
        },
      }),
    ),
  );
}

function saying(): { say: (line: string) => void; said: string[] } {
  const said: string[] = [];
  return { say: (line) => void said.push(line), said };
}

test("the command waits out the prompt that holds its hello, and says Ardia may be asking", async () => {
  const ardia = await holding(300);
  const { say, said } = saying();
  try {
    const answered = await withSession(ardia.dir, async () => "answered", { noticeAfter: 0.1, limit: 5, say });
    assert.equal(answered, "answered");
    assert.equal(said.length, 1);
    assert.match(said[0] as string, /may control it, answer in Ardia's window/u);
    assert.ok((said[0] as string).endsWith("\n"));
  } finally {
    await ardia.stop();
  }
});

test("an Ardia that answers at once is not announced", async () => {
  const ardia = await holding(0);
  const { say, said } = saying();
  try {
    assert.equal(await withSession(ardia.dir, async () => "answered", { noticeAfter: 2, limit: 5, say }), "answered");
    assert.deepEqual(said, []);
  } finally {
    await ardia.stop();
  }
});

test("an Ardia that never answers fails after the wait, naming it", async () => {
  const ardia = await holding(undefined);
  const { say, said } = saying();
  try {
    await assert.rejects(
      withSession(ardia.dir, async () => "answered", { noticeAfter: 0.1, limit: 0.5, say }),
      (error: unknown) =>
        error instanceof ControlFailure && error.failure.kind === "unreachable" && error.failure.message.endsWith("(Ardia didn't answer hello in 0.5 s)"),
    );
    assert.equal(said.length, 1);
  } finally {
    await ardia.stop();
  }
});

test("by default the wait is longer than the prompt's own 60 s, and the notice comes within seconds", () => {
  assert.ok(HELLO_WAIT.limit > 60);
  assert.ok(HELLO_WAIT.noticeAfter <= 5);
});

const caller = new Map<string, Value>([["name", "test"]]);
const socketOf = (held: Held) => path.join(held.dir, "ArdiaControl.sock");

test("a stream connection (the hooks service's) waits out the prompt that holds its hello, and says Ardia may be asking", async () => {
  const ardia = await holding(600);
  const { say, said } = saying();
  try {
    const connection = await connectStream(socketOf(ardia), caller, undefined, { noticeAfter: 0.1, limit: 5, say });
    connection.close();
    assert.equal(said.length, 1);
    assert.match(said[0] as string, /may control it, answer in Ardia's window/u);
  } finally {
    await ardia.stop();
  }
});

test("a stream connection to an Ardia that answers at once says nothing", async () => {
  const ardia = await holding(0);
  const { say, said } = saying();
  try {
    const connection = await connectStream(socketOf(ardia), caller, undefined, { noticeAfter: 2, limit: 5, say });
    connection.close();
    assert.deepEqual(said, []);
  } finally {
    await ardia.stop();
  }
});

test("a stream connection to an Ardia that never answers fails after the hello wait, not the connect wait", async () => {
  const ardia = await holding(undefined);
  const { say } = saying();
  try {
    await assert.rejects(
      connectStream(socketOf(ardia), caller, 3, { noticeAfter: 0.1, limit: 0.5, say }),
      (error: unknown) => error instanceof Unreachable && error.message.endsWith("(Ardia didn't answer hello in 0.5 s)"),
    );
  } finally {
    await ardia.stop();
  }
});

test("stopping the hooks service while its hello waits at the prompt leaves at once and takes the connection down", async () => {
  const ardia = await holding(undefined);
  const { say } = saying();
  const lines: string[] = [];
  const log = { lines, write: (text: string) => void lines.push(text), close: () => {} };
  const wait = { noticeAfter: 30, limit: 30, say };
  const service = new Service(socketOf(ardia), log, true, (where, stopped) => connectStream(where, caller, undefined, wait, stopped), 0.05, 0.1);
  const running = service.runForever();
  try {
    await until(() => ardia.connections() > 0);
    await service.stop();
    const left = await Promise.race([running.then(() => "left"), new Promise((resolve) => setTimeout(() => resolve("still waiting"), 1500))]);
    assert.equal(left, "left");
    assert.deepEqual(lines, []);
  } finally {
    await service.stop();
    await ardia.stop();
  }
});
