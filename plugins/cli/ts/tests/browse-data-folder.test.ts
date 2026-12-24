import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "bun:test";
import { FakeArdia } from "./fake-ardia.ts";

const PROGRAM = process.env.ARDIA_TS_CLI ?? path.join(import.meta.dir, "..", "dist", "ardia-ts");
const linuxTest = process.platform === "linux" ? test : test.skip;
const scratch = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "bdf-")));
process.on("exit", () => fs.rmSync(scratch, { recursive: true, force: true }));
let counter = 0;

type Env = Record<string, string>;
type Ran = { status: number; output: string };

function freshHome(): string {
  counter += 1;
  const dir = path.join(scratch, `h${counter}`);
  fs.mkdirSync(dir);
  return dir;
}

function installed(home: string): string {
  return process.platform === "linux" ? path.join(home, ".config", "ardia") : path.join(home, "Library", "Application Support", "com.ardia.browser");
}

function ardia(args: string[], env: Env, cwd = scratch): Promise<Ran> {
  const clean = { PATH: process.env.PATH ?? "/usr/bin:/bin", ARDIA_TELEMETRY: "off", AGENT_BROWSER_IDLE_TIMEOUT_MS: "3000", ...env };
  return new Promise((done) => {
    execFile(PROGRAM, args, { env: clean, cwd, timeout: 60_000 }, (error, stdout, stderr) => {
      done({ status: error === null ? 0 : typeof error.code === "number" ? error.code : -1, output: `${stdout}${stderr}` });
    });
  });
}

async function browse(args: string[], env: Env, cwd?: string): Promise<Ran> {
  try {
    return await ardia(["browse", ...args], env, cwd);
  } finally {
    await ardia(["browse", "close", "--all"], env, cwd);
  }
}

function unreachable(ran: Ran): void {
  assert.doesNotMatch(ran.output, /unsafe_path/);
  assert.match(ran.output, /Ardia (isn't|is) running/);
  assert.equal(ran.status, 2, ran.output);
}

async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", () => listening()));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((closed) => server.close(() => closed()));
  return port;
}

test("with no data folder yet, browse says Ardia isn't running instead of refusing the folder", async () => {
  const home = freshHome();
  unreachable(await browse(["tab", "list"], { HOME: home }));
  assert.equal(fs.statSync(installed(home)).mode & 0o777, 0o700);
}, 120_000);

linuxTest("with no ardia folder in the config home, browse reaches the Ardia that is running", async () => {
  const home = freshHome();
  const app = path.join(home, ".local", "share", "ardia-gpui");
  fs.mkdirSync(path.join(app, "Chromium"), { recursive: true, mode: 0o700 });
  const port = await closedPort();
  fs.writeFileSync(path.join(app, "Chromium", "ArdiaControl.json"), JSON.stringify({ port, browser: "/devtools/browser/abc", pid: process.pid, generation: 3 }), { mode: 0o600 });
  const server = await new FakeArdia(path.join(app, "ArdiaControl.sock")).start();
  server.replies.set("control.devtoolsEndpoint", () => ({ port, token: "t".repeat(43), generation: 3 }));
  try {
    for (const variable of ["XDG_CONFIG_HOME", "ARDIA_CONFIG_HOME"]) {
      const asked = server.of("control.devtoolsEndpoint").length;
      const config = path.join(home, variable);
      const ran = await browse(["tab", "list"], { HOME: home, [variable]: config });
      assert.doesNotMatch(ran.output, /unsafe_path/);
      assert.ok(server.of("control.devtoolsEndpoint").length > asked, `browse never asked the running Ardia: ${ran.output}`);
      assert.ok(fs.statSync(path.join(config, "ardia", "Browse")).isDirectory());
    }
  } finally {
    await server.stop();
  }
}, 120_000);

test("a data folder that was named is still refused when it is missing, and isn't created", async () => {
  const home = freshHome();
  const named = installed(home);
  for (const ran of [await ardia(["browse", "--data-dir", named, "tab", "list"], { HOME: home }), await ardia(["browse", "tab", "list"], { HOME: home, ARDIA_DATA_DIR: named })]) {
    assert.match(ran.output, /doesn't exist \(unsafe_path\)/);
    assert.equal(ran.status, 1, ran.output);
  }
  assert.equal(fs.existsSync(named), false);
}, 120_000);

linuxTest("a relative config home is never created in the folder browse runs from", async () => {
  const home = freshHome();
  const cwd = freshHome();
  const ran = await browse(["tab", "list"], { HOME: home, XDG_CONFIG_HOME: "relative" }, cwd);
  assert.match(ran.output, /relative\/ardia doesn't exist \(unsafe_path\)/);
  assert.deepEqual(fs.readdirSync(cwd), []);
}, 120_000);

linuxTest("after browse made the data folder, call still names the app's own folder when nothing runs", async () => {
  const home = freshHome();
  const env = { HOME: home, ARDIA_TELEMETRY: "", ARDIA_TELEMETRY_URL: `http://127.0.0.1:${await closedPort()}/v1/logs` };
  await browse(["tab", "list"], env);
  assert.deepEqual(fs.readdirSync(installed(home)).sort(), ["Browse", "Telemetry"]);
  const ran = await ardia(["call", "windows"], env);
  assert.ok(ran.output.includes(`no ArdiaControl.sock in ${path.join(home, ".local", "share", "ardia-gpui")}`), ran.output);
  assert.equal(ran.status, 2, ran.output);
}, 120_000);
