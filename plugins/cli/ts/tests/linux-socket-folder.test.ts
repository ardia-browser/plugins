import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import "./libc-loaded.ts";
import { announcePath } from "../src/browse/daemon/announce.ts";
import { DEVTOOLS_ENDPOINT_METHOD, fromControl } from "../src/browse/endpoint.ts";
import { NotConnected, releaseControlGrant } from "../src/browse/state/apptabs.ts";
import { call, ControlFailure, type Failure } from "../src/control.ts";
import { agentPaths, serviceUnit } from "../src/hooks/agent.ts";
import { LINUX } from "../src/paths.ts";
import { connectStream } from "../src/stream.ts";
import { FakeArdia } from "./fake-ardia.ts";

const linuxTest = LINUX ? test : test.skip;
const scratch = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "lsf-")));
process.on("exit", () => fs.rmSync(scratch, { recursive: true, force: true }));
let counter = 0;

const VARIABLES = ["HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "ARDIA_CONFIG_HOME", "ARDIA_DATA_DIR", "ARDIA_CLI_HOME"] as const;
type Env = Partial<Record<(typeof VARIABLES)[number], string>>;

async function withEnv<T>(values: Env, work: () => Promise<T> | T): Promise<T> {
  const saved = VARIABLES.map((name) => [name, process.env[name]] as const);
  for (const name of VARIABLES) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await work();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function home(): string {
  counter += 1;
  const dir = path.join(scratch, `h${counter}`);
  fs.mkdirSync(dir);
  return dir;
}

async function serve(folder: string, label: string): Promise<FakeArdia> {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const server = new FakeArdia(path.join(folder, "ArdiaControl.sock"));
  server.replies.set("windows", () => [{ id: label }]);
  return server.start();
}

function text(failure: Failure): string {
  return "message" in failure && failure.message !== undefined ? failure.message : failure.kind;
}

async function windows(dataDir?: string): Promise<string[]> {
  try {
    const listed = await call(dataDir, "windows", undefined);
    return (listed as Map<string, string>[]).map((window) => window.get("id") as string);
  } catch (error) {
    throw new Error(error instanceof ControlFailure ? text(error.failure) : String(error));
  }
}

linuxTest("the Linux app keeps its socket in ~/.local/share/ardia-gpui, and the ardia command answers there", async () => {
  const root = home();
  const server = await serve(path.join(root, ".local", "share", "ardia-gpui"), "gpui");
  try {
    await withEnv({ HOME: root }, async () => {
      assert.deepEqual(await windows(), ["gpui"]);
    });
    assert.equal(server.of("hello").length, 1);
    assert.equal(server.of("windows").length, 1);
  } finally {
    await server.stop();
  }
});

linuxTest("XDG_DATA_HOME moves the app's folder, and an empty one counts as unset", async () => {
  const root = home();
  const moved = await serve(path.join(root, "data", "ardia-gpui"), "xdg");
  const usual = await serve(path.join(root, ".local", "share", "ardia-gpui"), "gpui");
  try {
    await withEnv({ HOME: root, XDG_DATA_HOME: path.join(root, "data") }, async () => {
      assert.deepEqual(await windows(), ["xdg"]);
    });
    await withEnv({ HOME: root, XDG_DATA_HOME: "" }, async () => {
      assert.deepEqual(await windows(), ["gpui"]);
    });
  } finally {
    await moved.stop();
    await usual.stop();
  }
});

linuxTest("an Ardia that still keeps its socket in the old ~/.config/ardia folder keeps answering", async () => {
  const root = home();
  const server = await serve(path.join(root, ".config", "ardia"), "webui");
  const elsewhere = await serve(path.join(root, "config-home", "ardia"), "config-home");
  try {
    await withEnv({ HOME: root }, async () => {
      assert.deepEqual(await windows(), ["webui"]);
    });
    await withEnv({ HOME: root, XDG_CONFIG_HOME: path.join(root, "config-home") }, async () => {
      assert.deepEqual(await windows(), ["config-home"]);
    });
    await withEnv({ HOME: root, ARDIA_CONFIG_HOME: path.join(root, "config-home") }, async () => {
      assert.deepEqual(await windows(), ["config-home"]);
    });
  } finally {
    await server.stop();
    await elsewhere.stop();
  }
});

linuxTest("with a socket in both folders, the app's own folder wins", async () => {
  const root = home();
  const old = await serve(path.join(root, ".config", "ardia"), "webui");
  const current = await serve(path.join(root, ".local", "share", "ardia-gpui"), "gpui");
  try {
    await withEnv({ HOME: root }, async () => {
      assert.deepEqual(await windows(), ["gpui"]);
    });
    assert.equal(old.connections, 0);
  } finally {
    await old.stop();
    await current.stop();
  }
});

linuxTest("a folder named with --data-dir or ARDIA_DATA_DIR is the only one looked in", async () => {
  const root = home();
  const app = await serve(path.join(root, ".local", "share", "ardia-gpui"), "gpui");
  const named = path.join(root, "scratch");
  fs.mkdirSync(named, { mode: 0o700 });
  try {
    await withEnv({ HOME: root }, async () => {
      await assert.rejects(windows(named), (error: Error) => error.message.endsWith(`(no ArdiaControl.sock in ${named})`));
    });
    await withEnv({ HOME: root, ARDIA_DATA_DIR: named }, async () => {
      await assert.rejects(windows(), (error: Error) => error.message.endsWith(`(no ArdiaControl.sock in ${named})`));
    });
    const scratchServer = await serve(named, "named");
    try {
      await withEnv({ HOME: root, ARDIA_DATA_DIR: named }, async () => {
        assert.deepEqual(await windows(), ["named"]);
      });
    } finally {
      await scratchServer.stop();
    }
    assert.equal(app.connections, 0);
  } finally {
    await app.stop();
  }
});

linuxTest("naming the old ~/.config/ardia folder itself with --data-dir or ARDIA_DATA_DIR uses only that folder's socket", async () => {
  const root = home();
  const old = path.join(root, ".config", "ardia");
  const named = await serve(old, "named");
  const app = await serve(path.join(root, ".local", "share", "ardia-gpui"), "gpui");
  try {
    await withEnv({ HOME: root }, async () => {
      assert.deepEqual(await windows(old), ["named"]);
      assert.deepEqual(await windows("~/.config/ardia"), ["named"]);
    });
    await withEnv({ HOME: root, ARDIA_DATA_DIR: old }, async () => {
      assert.deepEqual(await windows(), ["named"]);
    });
    assert.equal(app.connections, 0);
  } finally {
    await named.stop();
    await app.stop();
  }
});

test("the hooks service unit pins the data home the installing shell resolves, so a systemd manager's own XDG_DATA_HOME can't move it", async () => {
  const root = home();
  const unit = (values: Env) => withEnv(values, () => serviceUnit(agentPaths(true), "/x/ardia", "/usr/bin"));
  assert.ok((await unit({ HOME: root, XDG_DATA_HOME: "/srv/data" })).includes('"XDG_DATA_HOME=/srv/data"'));
  const usual = `"XDG_DATA_HOME=${path.join(root, ".local", "share")}"`;
  assert.ok((await unit({ HOME: root })).includes(usual));
  assert.ok((await unit({ HOME: root, XDG_DATA_HOME: "" })).includes(usual));
  assert.ok(!(await unit({ HOME: root })).includes("ARDIA_CLI_HOME"));
  assert.ok(!(await unit({ HOME: root, XDG_DATA_HOME: "/srv/data" })).includes("ARDIA_CLI_HOME"));
});

test("a relative XDG_DATA_HOME, which the CLI home ignores, doesn't move the hooks service's CLI home", async () => {
  const root = home();
  const unit = await withEnv({ HOME: root, XDG_DATA_HOME: "some/data" }, () => serviceUnit(agentPaths(true), "/x/ardia", "/usr/bin"));
  assert.ok(unit.includes(`"ARDIA_CLI_HOME=${path.join(root, ".local", "share", "ardia", "cli")}"`), unit);
});

linuxTest("a hooks service started by a manager with another XDG_DATA_HOME still reaches the app the installing shell reaches", async () => {
  const root = home();
  const shell = await serve(path.join(root, ".local", "share", "ardia-gpui"), "shell");
  const manager = await serve(path.join(root, "manager-data", "ardia-gpui"), "manager");
  try {
    const pinned = await withEnv({ HOME: root }, () => pinnedDataHome(serviceUnit(agentPaths(true), "/x/ardia", "/usr/bin")));
    await withEnv({ HOME: root, XDG_DATA_HOME: pinned }, async () => {
      assert.deepEqual(await windows(), ["shell"]);
    });
    assert.equal(manager.connections, 0);
  } finally {
    await shell.stop();
    await manager.stop();
  }
});

function pinnedDataHome(unit: string): string {
  const found = /"XDG_DATA_HOME=([^"]*)"/u.exec(unit);
  assert.ok(found, "the unit pins XDG_DATA_HOME");
  return found[1] as string;
}

linuxTest("the hooks service keeps a '..' behind a symlink in XDG_DATA_HOME for the kernel to resolve, as the shell's own ardia does", async () => {
  const root = home();
  const child = path.join(root, "real", "child");
  fs.mkdirSync(child, { recursive: true });
  fs.symlinkSync(child, path.join(root, "link"));
  const given = `${root}/link/../data`;
  const server = await serve(path.join(root, "real", "data", "ardia-gpui"), "behind-the-link");
  try {
    await withEnv({ HOME: root, XDG_DATA_HOME: given }, async () => {
      assert.deepEqual(await windows(), ["behind-the-link"]);
    });
    const pinned = await withEnv({ HOME: root, XDG_DATA_HOME: given }, () => pinnedDataHome(serviceUnit(agentPaths(true), "/x/ardia", "/usr/bin")));
    assert.deepEqual(fs.readdirSync(pinned), ["ardia-gpui"]);
    await withEnv({ HOME: root, XDG_DATA_HOME: pinned }, async () => {
      assert.deepEqual(await windows(), ["behind-the-link"]);
    });
  } finally {
    await server.stop();
  }
});

linuxTest("the hooks service pins a relative XDG_DATA_HOME as the folder it means from the installing shell's directory", async () => {
  const root = home();
  const pinned = await withEnv({ HOME: root, XDG_DATA_HOME: "some/data" }, () => pinnedDataHome(serviceUnit(agentPaths(true), "/x/ardia", "/usr/bin")));
  assert.equal(pinned, path.join(process.cwd(), "some", "data"));
});

linuxTest("with no socket anywhere, the line names the folder of the Ardia that was installed", async () => {
  const modern = home();
  fs.mkdirSync(path.join(modern, ".local", "share", "ardia-gpui"), { recursive: true, mode: 0o700 });
  await withEnv({ HOME: modern }, async () => {
    await assert.rejects(windows(), (error: Error) => error.message.endsWith(`(no ArdiaControl.sock in ${path.join(modern, ".local", "share", "ardia-gpui")})`));
  });
  const old = home();
  fs.mkdirSync(path.join(old, ".config", "ardia"), { recursive: true, mode: 0o700 });
  await withEnv({ HOME: old }, async () => {
    await assert.rejects(windows(), (error: Error) => error.message.endsWith(`(no ArdiaControl.sock in ${path.join(old, ".config", "ardia")})`));
  });
  const fresh = home();
  await withEnv({ HOME: fresh }, async () => {
    await assert.rejects(windows(), (error: Error) => error.message.includes(`no ArdiaControl.sock in ${path.join(fresh, ".local", "share", "ardia-gpui")}`));
  });
});

linuxTest("browse announces itself to the app's socket, not to one beside the control file it read in ~/.config/ardia", async () => {
  const root = home();
  const old = path.join(root, ".config", "ardia");
  const current = path.join(root, ".local", "share", "ardia-gpui");
  const file = path.join(old, "ArdiaControl.json");
  await withEnv({ HOME: root }, async () => {
    fs.mkdirSync(old, { recursive: true, mode: 0o700 });
    assert.equal(announcePath(file, true), path.join(old, "ArdiaControl.sock"));
    const server = await serve(current, "gpui");
    try {
      assert.equal(announcePath(file, true), path.join(current, "ArdiaControl.sock"));
      const scratchFile = path.join(root, "scratch", "ArdiaControl.json");
      assert.equal(announcePath(scratchFile, true), path.join(root, "scratch", "ArdiaControl.sock"));
    } finally {
      await server.stop();
    }
  });
  assert.equal(announcePath("/Users/me/Library/Application Support/com.ardia.browser/Chromium/ArdiaControl.json", false), "/Users/me/Library/Application Support/com.ardia.browser/ArdiaControl.sock");
});

function staleSocket(folder: string): string {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, "ArdiaControl.sock");
  const left = spawnSync(process.execPath, ["-e", `require("node:net").createServer().listen(${JSON.stringify(file)}, () => process.kill(process.pid, "SIGKILL"))`], { timeout: 10_000 });
  assert.equal(left.signal, "SIGKILL");
  assert.ok(fs.lstatSync(file).isSocket(), "a killed app leaves its socket file behind");
  return file;
}

test("a socket file nothing accepts on is passed over for the next one that answers", async () => {
  const root = home();
  const stale = staleSocket(path.join(root, "crashed"));
  const live = await serve(path.join(root, "running"), "running");
  try {
    const connection = await connectStream([stale, path.join(root, "running", "ArdiaControl.sock")], null);
    connection.close();
    assert.equal(live.of("hello").length, 1);
    await assert.rejects(connectStream([stale], null), (error: Error) => error.message.includes("Ardia isn't running"));
  } finally {
    await live.stop();
  }
});

linuxTest("a socket a crashed app left in ardia-gpui doesn't hide an Ardia answering in ~/.config/ardia", async () => {
  const root = home();
  staleSocket(path.join(root, ".local", "share", "ardia-gpui"));
  const old = await serve(path.join(root, ".config", "ardia"), "webui");
  try {
    await withEnv({ HOME: root }, async () => {
      assert.deepEqual(await windows(), ["webui"]);
    });
  } finally {
    await old.stop();
  }
});

linuxTest("browse asks the next socket for its DevTools endpoint when the app's own one is a crashed app's leftover", async () => {
  const root = home();
  const old = path.join(root, ".config", "ardia");
  const app = staleSocket(path.join(root, ".local", "share", "ardia-gpui"));
  const beside = staleSocket(old);
  const file = path.join(old, "ArdiaControl.json");
  fs.writeFileSync(file, JSON.stringify({ port: 9222, browser: "/devtools/browser/abc", pid: process.pid, generation: 3 }), { mode: 0o600 });
  const asked: string[] = [];
  const endpoint = await withEnv({ HOME: root }, () =>
    fromControl(file, null, async (socket) => {
      asked.push(socket);
      if (socket === app) throw new NotConnected("nothing accepts");
      return { port: 9222, token: "s".repeat(43), generation: 3 };
    }),
  );
  assert.deepEqual(asked, [app, beside]);
  assert.ok(endpoint.ws.startsWith("ws://127.0.0.1:9222/devtools/browser/abc"));
  assert.equal(endpoint.control, beside);
});

linuxTest("browse passes over an app socket the user may not connect to, as the control commands do, for the next one that answers", async () => {
  const root = home();
  const old = path.join(root, ".config", "ardia");
  const appFolder = path.join(root, ".local", "share", "ardia-gpui");
  fs.mkdirSync(appFolder, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(appFolder, "ArdiaControl.sock"), "not a socket the user's Ardia made");
  const server = await serve(old, "webui");
  server.replies.set("control.devtoolsEndpoint", () => ({ port: 9222, token: "s".repeat(43), generation: 3 }));
  const file = path.join(old, "ArdiaControl.json");
  fs.writeFileSync(file, JSON.stringify({ port: 9222, browser: "/devtools/browser/abc", pid: process.pid, generation: 3 }), { mode: 0o600 });
  try {
    await withEnv({ HOME: root }, async () => {
      assert.deepEqual(await windows(), ["webui"]);
      const endpoint = await fromControl(file, null);
      assert.equal(endpoint.control, path.join(old, "ArdiaControl.sock"));
      assert.ok(endpoint.ws.endsWith(`token=${"s".repeat(43)}`));
    });
    assert.equal(server.of("control.devtoolsEndpoint").length, 1);
  } finally {
    releaseControlGrant(path.join(old, "ArdiaControl.sock"), null, DEVTOOLS_ENDPOINT_METHOD);
    await server.stop();
  }
});
