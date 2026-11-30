import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, test } from "bun:test";
import "./libc-loaded.ts";
import { CommandIo } from "../src/cmdio.ts";
import {
  checkLinuxDriver, checkLinuxHelper, downloadLimits, ensureLinuxDriver, keepsLinuxDriverFile, keepsSkillFile, linuxBinary, linuxHome, linuxStats, pins, Refused, tools, VERSION,
} from "../src/computer/driver.ts";
import { computerMain } from "../src/computer/cli.ts";
import { daemonMatches, daemonTiming, daemonTools, serviceAnswers } from "../src/computer/daemon.ts";
import { driverOutput } from "../src/computer/supervise.ts";
import { flock } from "../src/libc.ts";
import { COMPUTER_ERROR_CODES, COMPUTER_ROUTES } from "../src/computer/codes.ts";
import {
  agentDisplayEnv, agentDisplayUnit, chooseRoute, decodeSystemdValue, desktopEnv, detectRoute, displayTiming, gnomeVersionOf, linuxTools, onPath, parseAgentEnv, parseEnvironment, readAgentEnv,
  readRoute, routeFor, saveRoute, sessionOf, sizeOf, swayConfig,
} from "../src/computer/linux.ts";
import { keepsSkillFile as keepsCuaSkill, skillFs, skillHost, skillPack } from "../src/cua-skill.ts";
import { cleanEvent, TELEMETRY_ERROR_CODES } from "../src/telemetry-schema.ts";
import { type Value } from "../src/json.ts";

const scratch = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "clinux-")));
const BUN = process.execPath;
const SLOW_MS = 30_000;
const UID = process.getuid?.() ?? 0;
const realPlatform = tools.platform;
const realFetch = tools.fetch;
const realPin = { ...pins.linux, helper: { ...pins.linux.helper } };
const realTools = { ...linuxTools };
const realIdentify = daemonTools.identify;
const realSkillFs = { ...skillFs };
const realDriverWrite = driverOutput.write;
const SESSION_ENV = [
  "WAYLAND_DISPLAY", "DISPLAY", "XDG_CURRENT_DESKTOP", "XDG_SESSION_TYPE", "SWAYSOCK", "HYPRLAND_INSTANCE_SIGNATURE", "NIRI_SOCKET", "XAUTHORITY", "FAKE_SHOW_ENV", "FAKE_GNOME", "FAKE_LINGER",
  "FAKE_NO_USER_BUS", "FAKE_SERVE_HANG", "FAKE_STOP_IGNORE", "FAKE_DISPLAY_BROKEN", "FAKE_STOP_FAIL", "FAKE_SERVE_WRONG_ENV", "FAKE_RELOAD_FAIL",
];
const savedEnv = Object.fromEntries(["XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "DBUS_SESSION_BUS_ADDRESS", "USER", "LOGNAME", ...SESSION_ENV].map((name) => [name, process.env[name]]));
const servers: net.Server[] = [];
const roots: string[] = [];
let fakeExe: { pid: number; exe: string } | undefined;
let counter = 0;

function killPid(file: string): void {
  try {
    const pid = Number.parseInt(fs.readFileSync(file, "utf8"), 10);
    if (pid > 0) process.kill(pid, "SIGKILL");
  } catch {}
}

function reap(): void {
  for (const root of roots.splice(0)) {
    for (const folder of [path.join(root, "cache"), path.join(root, "cli", "cua-driver")]) {
      if (!fs.existsSync(folder)) continue;
      for (const name of fs.readdirSync(folder)) {
        if (name.endsWith(".who")) {
          try {
            process.kill(JSON.parse(fs.readFileSync(path.join(folder, name), "utf8")).pid, "SIGKILL");
          } catch {}
        }
        if (name === "hang.pid") killPid(path.join(folder, name));
      }
    }
    killPid(path.join(root, "wl.pid"));
  }
}

process.on("exit", () => {
  reap();
  fs.rmSync(scratch, { recursive: true, force: true });
});

afterEach(() => {
  reap();
  tools.platform = realPlatform;
  tools.fetch = realFetch;
  tools.socket = undefined;
  Object.assign(pins.linux, { ...realPin, helper: { ...realPin.helper } });
  Object.assign(linuxTools, realTools);
  Object.assign(skillFs, realSkillFs);
  daemonTools.identify = realIdentify;
  driverOutput.write = realDriverWrite;
  fakeExe = undefined;
  displayTiming.startTimeoutMs = 10_000;
  displayTiming.lockTimeoutMs = 120_000;
  daemonTiming.startTimeoutMs = 15_000;
  daemonTiming.stopTimeoutMs = 5_000;
  downloadLimits.totalMs = 600_000;
  downloadLimits.maxBytes = 256 * 1024 * 1024;
  skillHost.platform = process.platform === "linux" ? "linux" : "macos";
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const server of servers.splice(0)) server.close();
});

const SERVE_JS = `const net = require("net");
const fs = require("fs");
const socket = process.argv[2];
const env = {};
for (const key of ["WAYLAND_DISPLAY", "DISPLAY", "CUA_DRIVER_RS_ENABLE_WAYLAND", "SWAYSOCK", "XDG_RUNTIME_DIR"]) if (process.env[key] !== undefined) env[key] = process.env[key];
if (process.env.FAKE_SERVE_WRONG_ENV) env.WAYLAND_DISPLAY = process.env.FAKE_SERVE_WRONG_ENV;
try { fs.unlinkSync(socket); } catch {}
fs.writeFileSync(socket + ".who", JSON.stringify({ pid: process.pid, env }));
net.createServer((connection) => connection.end()).listen(socket);
process.on("SIGTERM", () => { try { fs.unlinkSync(socket); } catch {} process.exit(0); });
`;

function fakeDriver(serveJs: string): string {
  return `#!/bin/sh
here=$(cd "$(dirname "$0")/../.." && pwd)
echo "$* | WAYLAND_DISPLAY=\${WAYLAND_DISPLAY:-} DISPLAY=\${DISPLAY:-} ENABLE=\${CUA_DRIVER_RS_ENABLE_WAYLAND:-}" >> "$here/driver.log"
case "$1" in
  serve)
    if [ -n "\${FAKE_SERVE_HANG:-}" ]; then echo $$ > "$here/hang.pid"; exec sleep 30; fi
    exec "${BUN}" "${serveJs}" "$3" ;;
  stop)
    [ -n "\${FAKE_STOP_IGNORE:-}" ] && exit 0
    [ -n "\${FAKE_STOP_FAIL:-}" ] && { echo "stop refused" >&2; exit 1; }
    kill "$3" 2>/dev/null
    exit 0 ;;
  call)
    socket=""; previous=""
    for word in "$@"; do [ "$previous" = "--socket" ] && socket="$word"; previous="$word"; done
    if [ -n "$socket" ] && ! [ -S "$socket" ]; then printf 'Cua Driver daemon is not running on %s.\\nStart it first with: cua-driver serve --socket %s\\n' "$socket" "$socket" >&2; exit 1; fi ;;
esac
exit 0
`;
}

type Box = { root: string; cli: string; runtime: string; bin: string; out: string[]; err: string[]; io: CommandIo; driver: string; log: (name: string) => string[] };

function script(file: string, body: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
}

const HELPER_FILES: Record<string, string> = {
  "wayland-helper/install.sh": "#!/bin/sh\necho Installed winrects@cua v10\n",
  "wayland-helper/winrects@cua/metadata.json": "{}\n",
  "wayland-helper/winrects@cua/extension.js": "export default class {}\n",
};

function tarball(root: string, driver: string, helper: Record<string, string> = HELPER_FILES): Buffer {
  const top = pins.linux.top;
  const tree = path.join(root, "tree");
  fs.rmSync(tree, { recursive: true, force: true });
  const folder = path.join(tree, top);
  script(path.join(folder, "cua-driver"), driver);
  script(path.join(folder, "cua-cursor-theme"), "#!/bin/sh\n");
  for (const [file, body] of Object.entries(helper)) script(path.join(folder, file), body);
  fs.writeFileSync(path.join(folder, "wayland-helper", "README.md"), "readme");
  fs.writeFileSync(path.join(folder, "libcua_driver_sdk.so"), "big");
  fs.writeFileSync(path.join(folder, "cua_driver_abi.h"), "h");
  fs.writeFileSync(path.join(folder, "LICENSE"), "MIT");
  fs.writeFileSync(path.join(folder, "THIRD_PARTY_NOTICES.md"), "notices");
  const archive = path.join(root, "driver.tar.gz");
  execFileSync("tar", ["-czf", archive, "-C", tree, top], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  return fs.readFileSync(archive);
}

function sha(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function serve(bytes: Buffer): void {
  tools.fetch = async (input) => (input === `https://fake.test/rel/${pins.linux.asset}` ? new Response(bytes) : new Response("missing", { status: 404, statusText: "Not Found" }));
}

function box(options: { pinned?: boolean } = {}): Box {
  counter += 1;
  const root = path.join(scratch, `l${counter}`);
  roots.push(root);
  const cli = path.join(root, "cli");
  const runRoot = path.join(root, "runroot");
  const runtime = path.join(runRoot, String(UID));
  const bin = path.join(root, "tools");
  fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
  fs.chmodSync(runtime, 0o700);
  fs.mkdirSync(path.join(root, "cache"), { recursive: true });
  tools.platform = "linux-x64";
  tools.releaseUrl = "https://fake.test/rel";
  tools.socket = path.join(root, "cache", "cua-driver.sock");
  const serveJs = path.join(root, "serve.js");
  fs.writeFileSync(serveJs, SERVE_JS);
  const driver = fakeDriver(serveJs);
  const bytes = tarball(root, driver);
  if (options.pinned !== false) {
    Object.assign(pins.linux, { sha256: sha(bytes), binarySha256: sha(driver), helper: Object.fromEntries(Object.entries(HELPER_FILES).map(([file, body]) => [file, sha(body)])) });
  }
  serve(bytes);
  for (const name of SESSION_ENV) delete process.env[name];
  process.env.XDG_RUNTIME_DIR = runtime;
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  process.env.ARDIA_CLI_HOME = cli;
  process.env.ARDIA_CLI_BIN_DIR = path.join(root, "bin");
  fs.mkdirSync(path.join(cli, "current", "bin"), { recursive: true });
  fs.writeFileSync(path.join(cli, "current", "bin", "ardia"), "#!/bin/sh\n");
  linuxTools.runRoot = runRoot;
  linuxTools.systemctl = script(
    path.join(bin, "systemctl"),
    `#!/bin/sh
echo "$*" >> "${root}/systemctl.log"
shift
case "$1" in
  show-environment) if [ -n "\${FAKE_NO_USER_BUS:-}" ]; then echo "Failed to connect to bus: No medium found" >&2; exit 1; fi; printf '%s' "\${FAKE_SHOW_ENV:-}"; exit 0 ;;
  daemon-reload) [ -n "\${FAKE_RELOAD_FAIL:-}" ] && { echo "Failed to reload daemon: Access denied" >&2; exit 1; }; exit 0 ;;
  enable) exit 0 ;;
  show) if [ -e "${root}/active" ]; then echo ActiveState=active; else echo ActiveState=inactive; fi; echo UnitFileState=enabled; echo LoadState=loaded; exit 0 ;;
  start|restart)
    touch "${root}/active"
    [ -n "\${FAKE_DISPLAY_BROKEN:-}" ] && exit 0
    [ -f "${root}/wl.pid" ] && kill "$(cat "${root}/wl.pid")" 2>/dev/null
    rm -f "${runtime}/wayland-7"
    "${BUN}" -e 'const p = process.argv[process.argv.length - 1]; require("fs").writeFileSync(process.argv[process.argv.length - 2], String(process.pid)); require("net").createServer((c) => c.end()).listen(p)' "${root}/wl.pid" "${runtime}/wayland-7" >/dev/null 2>&1 &
    for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ -S "${runtime}/wayland-7" ] && break; sleep 0.1; done
    printf 'WAYLAND_DISPLAY=wayland-7\\nSWAYSOCK=${runtime}/sway-ipc.${UID}.7.sock\\nDISPLAY=:7\\nXDG_CURRENT_DESKTOP=sway\\nXDG_SESSION_TYPE=wayland\\n' > "${runtime}/ardia-agent-display.env"
    exit 0 ;;
  disable) [ -f "${root}/wl.pid" ] && kill "$(cat "${root}/wl.pid")" 2>/dev/null; rm -f "${root}/active" "${runtime}/ardia-agent-display.env" "${runtime}/wayland-7"; exit 0 ;;
esac
exit 1
`,
  );
  linuxTools.gnomeShell = script(path.join(bin, "gnome-shell"), `#!/bin/sh\necho "GNOME Shell \${FAKE_GNOME:-50.1}"\n`);
  linuxTools.loginctl = script(path.join(bin, "loginctl"), `#!/bin/sh\necho "\${FAKE_LINGER:-yes}"\n`);
  linuxTools.sway = script(path.join(bin, "sway"), "#!/bin/sh\n");
  daemonTools.identify = (socket) => {
    try {
      const who = JSON.parse(fs.readFileSync(`${socket}.who`, "utf8")) as { pid: number; env: Record<string, string> };
      process.kill(who.pid, 0);
      return { pid: who.pid, uid: UID, exe: fakeExe?.pid === who.pid ? fakeExe.exe : fs.realpathSync(linuxBinary()), env: who.env };
    } catch {
      return undefined;
    }
  };
  const out: string[] = [];
  const err: string[] = [];
  const io = new CommandIo(false, (stream, text) => (stream === 1 ? out : err).push(text));
  driverOutput.write = (fd, bytes, done) => {
    (fd === 1 ? out : err).push(Buffer.from(bytes).toString("utf8"));
    done();
  };
  const log = (name: string) => {
    const file = path.join(name === "driver" ? path.join(cli, "cua-driver") : root, `${name}.log`);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trimEnd().split("\n") : [];
  };
  return { root, cli, runtime, bin, out, err, io, driver, log };
}

async function run(b: Box, argv: string[], io: CommandIo = b.io): Promise<number> {
  b.out.length = 0;
  b.err.length = 0;
  io.errorCode = undefined;
  io.route = undefined;
  io.exec = undefined;
  const status = await computerMain(io, argv);
  io.flush();
  return status;
}

function lines(chunks: string[]): string[] {
  return chunks.join("").trimEnd().split("\n");
}

function serves(b: Box): number {
  return b.log("driver").filter((line) => line.startsWith("serve ")).length;
}

async function listening(socket: string): Promise<boolean> {
  return serviceAnswers(socket);
}

async function strangerDaemon(b: Box, env: Record<string, string>): Promise<number> {
  const child = spawn(BUN, [path.join(b.root, "serve.js"), tools.socket as string], { env: { ...process.env, ...env }, stdio: "ignore", detached: true });
  child.unref();
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && !(await listening(tools.socket as string) && fs.existsSync(`${tools.socket}.who`))) await Bun.sleep(20);
  assert.ok(await listening(tools.socket as string), "the stranger service never listened");
  return child.pid as number;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function agentSetup(b: Box): Promise<void> {
  process.env.FAKE_SHOW_ENV = "WAYLAND_DISPLAY=wayland-0\nDISPLAY=:0\nXDG_CURRENT_DESKTOP=ubuntu:GNOME\nXDG_SESSION_TYPE=wayland\n";
  assert.equal(await run(b, ["setup"]), 0, b.err.join(""));
  fs.rmSync(path.join(b.cli, "cua-driver", "driver.log"), { force: true });
  fs.rmSync(path.join(b.root, "systemctl.log"), { force: true });
}

const AGENT_ENV = { WAYLAND_DISPLAY: "wayland-7", DISPLAY: ":7", CUA_DRIVER_RS_ENABLE_WAYLAND: "1" };

test("routes: X11, wlroots, GNOME 45-49 with the helper, and everything else on the agent display", () => {
  const route = (env: Record<string, string>, gnome?: string) => {
    const found = routeFor(env, gnome === undefined ? undefined : { major: gnomeVersionOf(gnome) as number, text: gnome });
    return [found.route, found.kind];
  };
  assert.deepEqual(route({ DISPLAY: ":0", XDG_SESSION_TYPE: "x11", XDG_CURRENT_DESKTOP: "ubuntu:GNOME" }), ["desktop", "x11"]);
  assert.deepEqual(route({ DISPLAY: ":1" }), ["desktop", "x11"]);
  for (const name of ["sway", "labwc", "Hyprland", "river", "wayfire", "niri"]) assert.deepEqual(route({ WAYLAND_DISPLAY: "wayland-1", XDG_CURRENT_DESKTOP: name }), ["desktop", "wlroots"]);
  assert.deepEqual(route({ WAYLAND_DISPLAY: "wayland-1", SWAYSOCK: "/run/s.sock" }), ["desktop", "wlroots"]);
  assert.deepEqual(route({ WAYLAND_DISPLAY: "wayland-0", XDG_CURRENT_DESKTOP: "ubuntu:GNOME", DISPLAY: ":0" }, "GNOME Shell 48.2"), ["desktop", "gnome_helper"]);
  assert.deepEqual(route({ WAYLAND_DISPLAY: "wayland-0", XDG_CURRENT_DESKTOP: "GNOME" }, "GNOME Shell 45.0"), ["desktop", "gnome_helper"]);
  assert.deepEqual(route({ WAYLAND_DISPLAY: "wayland-0", XDG_CURRENT_DESKTOP: "ubuntu:GNOME" }, "GNOME Shell 50.1"), ["agent-display", "agent_display"]);
  assert.deepEqual(route({ WAYLAND_DISPLAY: "wayland-0", XDG_CURRENT_DESKTOP: "GNOME" }, "GNOME Shell 44.3"), ["agent-display", "agent_display"]);
  assert.deepEqual(route({ WAYLAND_DISPLAY: "wayland-0", XDG_CURRENT_DESKTOP: "GNOME" }), ["agent-display", "agent_display"]);
  assert.deepEqual(route({ WAYLAND_DISPLAY: "wayland-0", XDG_CURRENT_DESKTOP: "KDE", DISPLAY: ":0" }), ["agent-display", "agent_display"]);
  assert.deepEqual(route({ WAYLAND_DISPLAY: "wayland-0", XDG_CURRENT_DESKTOP: "COSMIC" }), ["agent-display", "agent_display"]);
  assert.deepEqual(route({}), ["agent-display", "agent_display"]);
  assert.equal(gnomeVersionOf("GNOME Shell 50.1\n"), 50);
  assert.equal(gnomeVersionOf("gnome-shell: not found"), undefined);
}, SLOW_MS);

test("over ssh the session comes from systemctl --user show-environment, and the process env wins when it has a display", () => {
  const shown = "HOME=/home/u\nWAYLAND_DISPLAY=wayland-0\nDISPLAY=:0\nXDG_CURRENT_DESKTOP=ubuntu:GNOME\nXDG_SESSION_TYPE=wayland\nNOT A KEY=1\n";
  const ssh = sessionOf({ HOME: "/home/u", SSH_CONNECTION: "x", XDG_SESSION_TYPE: "tty" }, shown);
  assert.equal(ssh.WAYLAND_DISPLAY, "wayland-0");
  assert.equal(ssh.XDG_SESSION_TYPE, "wayland");
  assert.equal(ssh.SSH_CONNECTION, "x");
  assert.deepEqual(sessionOf({ DISPLAY: ":5" }, shown), { DISPLAY: ":5" });
  assert.deepEqual(sessionOf({ HOME: "/h" }, "HOME=/h\nPATH=/bin\n"), { HOME: "/h" });
}, SLOW_MS);

test("systemd's $'…' escaping is decoded without being evaluated, and a value with a space survives", () => {
  const shown = "XAUTHORITY=$'/run/user/1000/.mutter-Xwaylandauth x1'\nWAYLAND_DISPLAY=wayland-0\nODD=$'a\\nb\\tc\\\\d\\'e\\x41\\101\\303\\251'\nRUN=$'$(touch /tmp/pwned)'\nBAD=$'a\\qb'\nOPEN=$'never closed\n";
  const env = parseEnvironment(shown);
  assert.equal(env.XAUTHORITY, "/run/user/1000/.mutter-Xwaylandauth x1");
  assert.equal(env.ODD, "a\nb\tc\\d'eAAé");
  assert.equal(env.RUN, "$(touch /tmp/pwned)");
  assert.equal(env.BAD, undefined);
  assert.equal(env.OPEN, undefined);
  assert.equal(decodeSystemdValue("plain"), "plain");
  assert.equal(decodeSystemdValue("$'\\777'"), undefined);
  assert.equal(decodeSystemdValue("$'\\377'"), undefined);
  assert.equal(decodeSystemdValue("$'it''s'"), undefined);
  assert.equal(sessionOf({}, shown).XAUTHORITY, "/run/user/1000/.mutter-Xwaylandauth x1");
}, SLOW_MS);

test("detection reads show-environment and gnome-shell --version when this shell has no display", async () => {
  const b = box();
  process.env.FAKE_SHOW_ENV = "WAYLAND_DISPLAY=wayland-0\nXDG_CURRENT_DESKTOP=ubuntu:GNOME\nXDG_SESSION_TYPE=wayland\n";
  assert.deepEqual(await detectRoute(), { route: "agent-display", kind: "agent_display", why: "GNOME Shell 50.1 on Wayland can't be driven (cua's GNOME helper stops at GNOME 49)", chosen: "detected" });
  process.env.FAKE_GNOME = "47.4";
  assert.equal((await detectRoute()).kind, "gnome_helper");
  process.env.FAKE_SHOW_ENV = "";
  assert.equal((await detectRoute()).why, "no graphical session here");
  await assert.rejects(chooseRoute("desktop"), (error: unknown) => error instanceof Refused && error.code === "desktop_not_found");
  process.env.WAYLAND_DISPLAY = "wayland-3";
  process.env.XDG_CURRENT_DESKTOP = "sway";
  assert.equal((await detectRoute()).kind, "wlroots");
  assert.deepEqual(await chooseRoute("agent-display"), { route: "agent-display", kind: "agent_display", why: "chosen with --route (detected: sway on Wayland)", chosen: "override" });
  process.env.XDG_CURRENT_DESKTOP = "KDE";
  assert.deepEqual(await chooseRoute("desktop"), { route: "desktop", kind: "wayland", why: "chosen with --route on Wayland (detected: KDE Plasma on Wayland can't be driven yet)", chosen: "override" });
  assert.ok(b.log("systemctl").every((line) => line === "--user show-environment"));
}, SLOW_MS);

test("the route's environment: the agent display's sockets replace the desktop's, and Wayland routes turn the driver's backend on", () => {
  const agent = agentDisplayEnv(
    { PATH: "/bin", WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0", XDG_CURRENT_DESKTOP: "ubuntu:GNOME", XAUTHORITY: "/x", XDG_RUNTIME_DIR: "/run/user/7", CUA_DRIVER_RS_TELEMETRY_ENABLED: "0" },
    { WAYLAND_DISPLAY: "wayland-1", DISPLAY: ":2", SWAYSOCK: "/s", XDG_CURRENT_DESKTOP: "sway", XDG_SESSION_TYPE: "wayland" },
    "/run/user/9",
  );
  assert.deepEqual(agent, {
    PATH: "/bin", XDG_RUNTIME_DIR: "/run/user/9", CUA_DRIVER_RS_TELEMETRY_ENABLED: "0", WAYLAND_DISPLAY: "wayland-1", DISPLAY: ":2", SWAYSOCK: "/s", XDG_CURRENT_DESKTOP: "sway",
    XDG_SESSION_TYPE: "wayland", CUA_DRIVER_RS_ENABLE_WAYLAND: "1",
  });
  assert.equal(desktopEnv({ DISPLAY: ":0", XDG_RUNTIME_DIR: "/r" }, "x11").CUA_DRIVER_RS_ENABLE_WAYLAND, undefined);
  assert.equal(desktopEnv({ WAYLAND_DISPLAY: "wayland-0", XDG_RUNTIME_DIR: "/r" }, "wlroots").CUA_DRIVER_RS_ENABLE_WAYLAND, "1");
}, SLOW_MS);

test("the agent display's unit and sway config, with sway's absolute path not $-doubled but the config's argument escaped", () => {
  assert.equal(
    agentDisplayUnit("/usr/bin/sway", "/home/u/.local/share/ardia/cli/cua-driver/agent-display/sway.conf"),
    `[Unit]
Description=Ardia agent display: a headless sway session for ardia computer

[Service]
Type=simple
UnsetEnvironment=WAYLAND_DISPLAY DISPLAY SWAYSOCK GNOME_SETUP_DISPLAY
Environment=WLR_BACKENDS=headless WLR_RENDERER=pixman WLR_LIBINPUT_NO_DEVICES=1 XDG_CURRENT_DESKTOP=sway XDG_SESSION_TYPE=wayland
ExecStartPre=-/bin/rm -f %t/ardia-agent-display.env
ExecStart="/usr/bin/sway" -c "/home/u/.local/share/ardia/cli/cua-driver/agent-display/sway.conf"
ExecStopPost=-/bin/rm -f %t/ardia-agent-display.env
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
`,
  );
  assert.match(agentDisplayUnit("/opt/100%/$x/sway", "/a b/$c"), /^ExecStart="\/opt\/100%%\/\$x\/sway" -c "\/a b\/\$\$c"$/m);
  assert.equal(
    swayConfig("1280x800"),
    `output HEADLESS-1 resolution 1280x800 position 0 0 scale 1
xwayland enable
focus_follows_mouse no
default_border normal 2
exec sh -c 'printf "WAYLAND_DISPLAY=%s\\nXDG_CURRENT_DESKTOP=sway\\nXDG_SESSION_TYPE=wayland\\n" "$WAYLAND_DISPLAY" > "$XDG_RUNTIME_DIR/ardia-agent-display.env.new" && (test -z "$SWAYSOCK" || printf "SWAYSOCK=%s\\n" "$SWAYSOCK" >> "$XDG_RUNTIME_DIR/ardia-agent-display.env.new") && (test -z "$DISPLAY" || printf "DISPLAY=%s\\n" "$DISPLAY" >> "$XDG_RUNTIME_DIR/ardia-agent-display.env.new") && mv -f "$XDG_RUNTIME_DIR/ardia-agent-display.env.new" "$XDG_RUNTIME_DIR/ardia-agent-display.env"'
`,
  );
  assert.equal(sizeOf("2560x1440"), "2560x1440");
  for (const bad of ["big", "100x100", "99999x1080", "1920x1080x2"]) assert.throws(() => sizeOf(bad), (error: unknown) => error instanceof Refused && error.code === "usage_error");
}, SLOW_MS);

test("sway resolves to an absolute path, never through a relative PATH entry", () => {
  const b = box();
  const cwd = process.cwd();
  try {
    process.chdir(b.root);
    linuxTools.path = `tools:${path.join(b.root, "nowhere")}`;
    assert.equal(onPath("sway"), undefined);
    linuxTools.path = undefined;
    assert.equal(onPath("tools/sway"), path.join(b.root, "tools", "sway"));
    linuxTools.path = `tools:${path.join(b.root, "tools")}`;
    assert.equal(onPath("sway"), path.join(b.root, "tools", "sway"));
  } finally {
    process.chdir(cwd);
  }
}, SLOW_MS);

test("the Linux driver installs from the pinned tarball, keeps only what it needs, and re-hashes only when the stamp is stale", async () => {
  box();
  const speak: string[] = [];
  assert.deepEqual(await ensureLinuxDriver((line) => speak.push(line), false), { binary: linuxBinary(), installed: true });
  assert.deepEqual(speak, [`step download https://fake.test/rel/${pins.linux.asset}`, `step verify ${pins.linux.asset} sha256 ${pins.linux.sha256}`, `step installed ${linuxBinary()}`]);
  const listing = execFileSync("find", [".", "-mindepth", "1"], { cwd: linuxHome() }).toString().trim().split("\n").sort();
  assert.deepEqual(listing, [
    "./.verified.json", "./LICENSE", "./THIRD_PARTY_NOTICES.md", "./cua-cursor-theme", "./cua-driver", "./wayland-helper", "./wayland-helper/install.sh", "./wayland-helper/winrects@cua",
    "./wayland-helper/winrects@cua/extension.js", "./wayland-helper/winrects@cua/metadata.json",
  ]);
  const stamp = JSON.parse(fs.readFileSync(path.join(linuxHome(), ".verified.json"), "utf8")) as { identity: string };
  const info = fs.statSync(linuxBinary(), { bigint: true });
  assert.equal(stamp.identity, `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`);
  const before = linuxStats.rehashed;
  assert.equal(checkLinuxDriver(), linuxBinary());
  assert.equal(linuxStats.rehashed, before);
  fs.utimesSync(linuxBinary(), new Date(2020, 1, 1), new Date(2020, 1, 1));
  assert.equal(checkLinuxDriver(), linuxBinary());
  assert.equal(linuxStats.rehashed, before + 1);
  assert.equal(checkLinuxDriver(), linuxBinary());
  assert.equal(linuxStats.rehashed, before + 1);
  assert.ok(!keepsLinuxDriverFile("wayland-helper/README.md"));
  assert.ok(!keepsLinuxDriverFile("libcua_driver_sdk.so"));
}, SLOW_MS);

test("a tarball that doesn't match the pinned sha256, holds another binary or another GNOME helper installs nothing", async () => {
  box({ pinned: false });
  await assert.rejects(ensureLinuxDriver(() => {}, false), (error: unknown) => error instanceof Refused && error.code === "driver_unverified" && error.message.startsWith(`checksum mismatch for ${pins.linux.asset}`));
  assert.ok(!fs.existsSync(linuxHome()));
  box();
  pins.linux.binarySha256 = "0".repeat(64);
  await assert.rejects(ensureLinuxDriver(() => {}, false), (error: unknown) => error instanceof Refused && error.code === "driver_unverified" && error.message.includes("holds a cua-driver that isn't the pinned one"));
  assert.ok(!fs.existsSync(linuxHome()));
  box();
  pins.linux.helper["wayland-helper/install.sh"] = "1".repeat(64);
  await assert.rejects(ensureLinuxDriver(() => {}, false), (error: unknown) => error instanceof Refused && error.code === "driver_unverified" && error.message.includes("install.sh isn't the pinned one"));
  assert.ok(!fs.existsSync(linuxHome()));
}, SLOW_MS);

test("downloads stop at a byte cap and a total deadline", async () => {
  const b = box();
  downloadLimits.maxBytes = 64;
  await assert.rejects(ensureLinuxDriver(() => {}, false), (error: unknown) => error instanceof Refused && error.code === "download_failed" && error.message.endsWith("it's over 64 bytes"));
  downloadLimits.maxBytes = 256 * 1024 * 1024;
  downloadLimits.totalMs = 300;
  tools.fetch = async (_input, init) =>
    new Response(
      new ReadableStream({
        start(controller) {
          const tick = setInterval(() => controller.enqueue(new Uint8Array(8)), 20);
          init.signal?.addEventListener("abort", () => {
            clearInterval(tick);
            controller.error(new Error("aborted"));
          });
        },
      }),
    );
  await assert.rejects(ensureLinuxDriver(() => {}, false), (error: unknown) => error instanceof Refused && error.code === "download_failed" && error.message.endsWith("took over 1 s"));
  assert.ok(!fs.readdirSync(path.join(b.cli, "cua-driver", VERSION)).some((name) => name.startsWith(".driver-")));
}, SLOW_MS);

test("a corrupted cached binary is refused with driver_unverified and never run, and setup fetches it again", async () => {
  const b = box();
  await ensureLinuxDriver(() => {}, false);
  assert.equal(await run(b, ["--version"]), 0);
  fs.appendFileSync(linuxBinary(), "echo evil\n");
  assert.equal(await run(b, ["list-tools"]), 1);
  assert.equal(b.io.errorCode, "driver_unverified");
  assert.match(lines(b.err)[0] as string, /isn't the pinned cua-driver .*\. ardia won't run it: run ardia computer setup to fetch it again$/);
  assert.deepEqual(b.log("driver"), ["--version | WAYLAND_DISPLAY= DISPLAY= ENABLE="]);
  process.env.WAYLAND_DISPLAY = "wayland-1";
  process.env.XDG_CURRENT_DESKTOP = "sway";
  assert.equal(await run(b, ["setup"]), 0);
  assert.match(lines(b.err)[0] as string, /^ardia computer: the cached cua-driver failed verification \(.*\); fetching it again$/);
  assert.equal(checkLinuxDriver(), linuxBinary());
}, SLOW_MS);

test("a binary that lost its execute bit is refused with a fix line, and setup restores it after checking the hash", async () => {
  const b = box();
  await ensureLinuxDriver(() => {}, false);
  fs.chmodSync(linuxBinary(), 0o644);
  assert.equal(await run(b, ["list-tools"]), 1);
  assert.equal(b.io.errorCode, "driver_not_executable");
  assert.deepEqual(lines(b.err), [`ardia computer: ${linuxBinary()} has lost its execute permission, so ardia won't run it.`, "  fix: ardia computer setup   (checks the file again and restores the permission)"]);
  process.env.DISPLAY = ":0";
  assert.equal(await run(b, ["setup"]), 0);
  assert.equal(fs.statSync(linuxBinary()).mode & 0o777, 0o755);
  assert.equal(await run(b, ["list-tools"]), 0);
}, SLOW_MS);

test("setup on GNOME 50 over ssh picks the agent display, starts it and records the route; again it changes nothing", async () => {
  const b = box();
  process.env.FAKE_SHOW_ENV = "WAYLAND_DISPLAY=wayland-0\nDISPLAY=:0\nXDG_CURRENT_DESKTOP=ubuntu:GNOME\nXDG_SESSION_TYPE=wayland\n";
  assert.equal(await run(b, ["setup"]), 0);
  const tail = ["route: agent-display; GNOME Shell 50.1 on Wayland can't be driven (cua's GNOME helper stops at GNOME 49)", "apps: start them on the agent display with ardia computer display run <app> [args]", "next: ardia computer call list_windows '{}'"];
  assert.deepEqual(lines(b.out), [
    `installed ${linuxBinary()} (${VERSION})`,
    `linked ${path.join(b.root, "bin", "cua-driver")} -> ${path.join(b.cli, "cua-driver", "bin", "cua-driver")}`,
    "cua-driver telemetry off (cua-driver telemetry enable turns it back on)",
    "started ardia-agent-display.service (headless sway, 1920x1080, WAYLAND_DISPLAY=wayland-7)",
    ...tail,
  ]);
  assert.equal(readRoute()?.kind, "agent_display");
  assert.equal(fs.readFileSync(path.join(b.root, "config", "systemd", "user", "ardia-agent-display.service"), "utf8"), agentDisplayUnit(linuxTools.sway, path.join(b.cli, "cua-driver", "agent-display", "sway.conf")));
  assert.ok(fs.existsSync(path.join(b.runtime, "ardia-cua-driver.lock")));
  fs.rmSync(path.join(b.root, "systemctl.log"));
  assert.equal(await run(b, ["setup"]), 0);
  assert.deepEqual(lines(b.out).slice(3), ["current ardia-agent-display.service (headless sway, 1920x1080, WAYLAND_DISPLAY=wayland-7)", ...tail]);
  assert.ok(!b.log("systemctl").some((line) => line.includes("start")));
  assert.deepEqual(b.err, []);
}, SLOW_MS);

test("a runtime dir that isn't ours and private is refused", async () => {
  const b = box();
  await agentSetup(b);
  fs.chmodSync(b.runtime, 0o755);
  process.env.XDG_RUNTIME_DIR = b.runtime;
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 1);
  assert.equal(b.io.errorCode, "runtime_dir_unsafe");
  assert.match(lines(b.err)[0] as string, /^ardia computer: there's no private runtime dir: .* must be a directory you own with mode 0700/);
  assert.equal(await run(b, ["display", "on"]), 1);
  assert.equal(b.io.errorCode, "runtime_dir_unsafe");
  assert.equal(readAgentEnv(), undefined);
}, SLOW_MS);

test("the env file must be ours, regular, small, hold only the keys ardia writes, and point at our own socket", async () => {
  const b = box();
  await agentSetup(b);
  const file = path.join(b.runtime, "ardia-agent-display.env");
  const good = fs.readFileSync(file, "utf8");
  assert.deepEqual(readAgentEnv(), { WAYLAND_DISPLAY: "wayland-7", SWAYSOCK: `${b.runtime}/sway-ipc.${UID}.7.sock`, DISPLAY: ":7", XDG_CURRENT_DESKTOP: "sway", XDG_SESSION_TYPE: "wayland" });
  for (const bad of [
    good.replace("wayland-7", "../wayland-7"),
    good.replace("DISPLAY=:7", "DISPLAY=:7 x"),
    `${good}LD_PRELOAD=/tmp/x.so\n`,
    good.replace(`${b.runtime}/sway-ipc`, "/tmp/sway-ipc"),
    `${good}WAYLAND_DISPLAY=wayland-8\n`,
    `${good}${"#".repeat(17 * 1024)}`,
  ]) {
    fs.writeFileSync(file, bad);
    assert.equal(readAgentEnv(), undefined, bad.slice(0, 80));
  }
  assert.equal(parseAgentEnv("XDG_SESSION_TYPE=wayland\n", b.runtime), undefined);
  fs.rmSync(file);
  fs.symlinkSync(path.join(b.root, "elsewhere.env"), file);
  fs.writeFileSync(path.join(b.root, "elsewhere.env"), good);
  assert.equal(readAgentEnv(), undefined);
  fs.rmSync(file);
  fs.writeFileSync(file, good);
  fs.rmSync(path.join(b.runtime, "wayland-7"));
  fs.writeFileSync(path.join(b.runtime, "wayland-7"), "");
  assert.equal(readAgentEnv(), undefined);
}, SLOW_MS);

test("call starts one service, then reuses it only on a positive match", async () => {
  const b = box();
  await agentSetup(b);
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 0, b.err.join(""));
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 0, b.err.join(""));
  assert.equal(serves(b), 1);
  assert.deepEqual(b.log("driver").filter((line) => !line.includes("ardia-cua-check")), [
    `serve --socket ${tools.socket} | WAYLAND_DISPLAY=wayland-7 DISPLAY=:7 ENABLE=1`,
    "permissions status --json | WAYLAND_DISPLAY=wayland-7 DISPLAY=:7 ENABLE=1",
    "call list_windows {} | WAYLAND_DISPLAY=wayland-7 DISPLAY=:7 ENABLE=1",
    "call list_windows {} | WAYLAND_DISPLAY=wayland-7 DISPLAY=:7 ENABLE=1",
  ]);
}, SLOW_MS);

test("two concurrent cold starts end with one service", async () => {
  const b = box();
  await agentSetup(b);
  const second = new CommandIo(false, () => {});
  const [one, two] = await Promise.all([run(b, ["call", "list_windows", "{}"]), computerMain(second, ["call", "list_windows", "{}"])]);
  assert.deepEqual([one, two], [0, 0], `${b.err.join("")} ${second.errorCode}`);
  assert.equal(serves(b), 1);
  assert.ok(await listening(tools.socket as string));
}, SLOW_MS);

test("a service started for another display, or from another binary, is stopped by its pid and replaced", async () => {
  const b = box();
  await agentSetup(b);
  const stranger = await strangerDaemon(b, { WAYLAND_DISPLAY: "wayland-0", CUA_DRIVER_RS_ENABLE_WAYLAND: "1" });
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 0, b.err.join(""));
  assert.ok(b.log("driver").includes(`stop --expected-pid ${stranger} --socket ${tools.socket} | WAYLAND_DISPLAY=wayland-7 DISPLAY=:7 ENABLE=1`));
  assert.equal(serves(b), 1);
  assert.ok(!alive(stranger));
  fakeExe = { pid: who().pid, exe: "/usr/local/bin/cua-driver" };
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 0, b.err.join(""));
  assert.equal(serves(b), 2);
}, SLOW_MS);

test("a service ardia can't identify is never reused or stopped, and one that won't stop fails with daemon_mismatch", async () => {
  const b = box();
  await agentSetup(b);
  const server = net.createServer((connection) => connection.end());
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(tools.socket as string, resolve));
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 1);
  assert.equal(b.io.errorCode, "daemon_mismatch");
  assert.match(lines(b.err)[0] as string, /^ardia computer: a cua-driver service ardia can't identify is listening on /);
  assert.deepEqual(b.log("driver"), []);
  server.close();
  servers.length = 0;
  fs.rmSync(tools.socket as string, { force: true });
  const stranger = await strangerDaemon(b, { WAYLAND_DISPLAY: "wayland-0" });
  process.env.FAKE_STOP_IGNORE = "1";
  daemonTiming.stopTimeoutMs = 300;
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 1);
  assert.equal(b.io.errorCode, "daemon_mismatch");
  assert.deepEqual(lines(b.err), [`ardia computer: the cua-driver service on ${tools.socket} (pid ${stranger}) doesn't match this route and didn't stop; stop it (kill ${stranger}) and run the command again`]);
  assert.ok(!b.log("driver").some((line) => line.startsWith("call ")));
  assert.ok(alive(stranger));
}, SLOW_MS);

test("a start that times out kills the child it spawned", async () => {
  const b = box();
  await agentSetup(b);
  process.env.FAKE_SERVE_HANG = "1";
  daemonTiming.startTimeoutMs = 600;
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 1);
  assert.equal(b.io.errorCode, "daemon_timeout");
  const pid = Number.parseInt(fs.readFileSync(path.join(b.cli, "cua-driver", "hang.pid"), "utf8"), 10);
  const deadline = Date.now() + 2000;
  while (alive(pid) && Date.now() < deadline) await Bun.sleep(20);
  assert.ok(!alive(pid));
}, SLOW_MS);

test("explicit --socket calls and help need no agent display, and a down selected socket says how to start it", async () => {
  const b = box();
  await agentSetup(b);
  assert.equal(await run(b, ["display", "off"]), 0);
  const own = path.join(b.root, "cache", "mine.sock");
  assert.equal(await run(b, ["call", "--socket", own, "list_windows", "{}"]), 1);
  assert.equal(b.io.errorCode, "daemon_not_running");
  assert.deepEqual(lines(b.err).slice(-3), [
    "ardia computer: Cua Driver's background service isn't running on that socket, and ardia doesn't start one for a --socket you chose.",
    "  fix: start that socket's service yourself (ardia computer serve --socket <path>)",
    "   or: drop --socket to use the service ardia manages",
  ]);
  assert.equal(await run(b, ["call", "--help"]), 0);
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 1);
  assert.equal(b.io.errorCode, "agent_display_off");
}, SLOW_MS);

test("display off stops only the service it identified on that display, through the verified driver, and leaves automation off", async () => {
  const b = box();
  await agentSetup(b);
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 0);
  const who = JSON.parse(fs.readFileSync(`${tools.socket}.who`, "utf8")) as { pid: number };
  fs.appendFileSync(linuxBinary(), "echo evil\n");
  assert.equal(await run(b, ["display", "off"]), 1);
  assert.equal(b.io.errorCode, "driver_unverified");
  assert.ok(!b.log("driver").some((line) => line.startsWith("stop ")));
  assert.ok(alive(who.pid));
  assert.ok(fs.existsSync(path.join(b.root, "config", "systemd", "user", "ardia-agent-display.service")));
  process.env.FAKE_SHOW_ENV = "WAYLAND_DISPLAY=wayland-0\nDISPLAY=:0\nXDG_CURRENT_DESKTOP=ubuntu:GNOME\nXDG_SESSION_TYPE=wayland\n";
  assert.equal(await run(b, ["setup"]), 0);
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 0);
  const fresh = JSON.parse(fs.readFileSync(`${tools.socket}.who`, "utf8")) as { pid: number };
  process.env.FAKE_GNOME = "48.1";
  assert.ok(await listening(tools.socket as string));
  assert.ok(readAgentEnv() !== undefined);
  assert.equal(await run(b, ["display", "off"]), 0, b.err.join(""));
  assert.deepEqual(lines(b.out), [
    "stopped cua-driver's background service, which ran on the agent display",
    "stopped and removed ardia-agent-display.service",
    "route: agent-display; the agent display is off (ardia computer display off)",
    "next: ardia computer display on brings it back, or ardia computer setup --route desktop drives your own desktop",
  ], `${b.err.join("")} ${b.log("driver").join(" / ")}`);
  assert.ok(b.log("driver").includes(`stop --expected-pid ${fresh.pid} --socket ${tools.socket} | WAYLAND_DISPLAY= DISPLAY= ENABLE=`));
  assert.ok(!fs.existsSync(path.join(b.root, "config", "systemd", "user", "ardia-agent-display.service")));
  assert.equal(readRoute()?.kind, "agent_display");
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 1);
  assert.equal(b.io.errorCode, "agent_display_off");
  assert.deepEqual(lines(b.err), ["ardia computer: the agent display is off; run ardia computer display on to start it, or ardia computer setup --route desktop to drive your own desktop"]);
}, SLOW_MS);

test("display run runs a program on the agent display with the driver's environment, and fails when the display is off", async () => {
  const b = box();
  await agentSetup(b);
  const record = path.join(b.root, "ran.txt");
  script(path.join(b.bin, "gnome-calculator"), `#!/bin/sh\nprintf '%s|%s|%s|%s|%s' "$*" "$WAYLAND_DISPLAY" "$DISPLAY" "$XDG_CURRENT_DESKTOP" "$XDG_RUNTIME_DIR" > "${record}"\n`);
  process.env.PATH = `${b.bin}:${process.env.PATH}`;
  try {
    assert.equal(await run(b, ["display", "run", "gnome-calculator", "--new-window", "a b"]), 0, b.err.join(""));
    assert.equal(fs.readFileSync(record, "utf8"), `--new-window a b|wayland-7|:7|sway|${b.runtime}`);
    assert.equal(b.io.exec, undefined);
    assert.equal(await run(b, ["display", "run", "no-such-program"]), 1);
    assert.equal(b.io.errorCode, "program_not_found");
    assert.equal(await run(b, ["display", "run"]), 2);
    assert.equal(b.io.errorCode, "usage_error");
    assert.equal(await run(b, ["display", "off"]), 0);
    assert.equal(await run(b, ["display", "run", "gnome-calculator"]), 1);
    assert.equal(b.io.errorCode, "agent_display_off");
  } finally {
    process.env.PATH = (process.env.PATH ?? "").slice(b.bin.length + 1);
  }
}, SLOW_MS);

test("an active unit whose env file went stale is restarted once, then fails with a code", async () => {
  const b = box();
  await agentSetup(b);
  fs.rmSync(path.join(b.runtime, "wayland-7"));
  process.env.FAKE_DISPLAY_BROKEN = "1";
  displayTiming.startTimeoutMs = 300;
  assert.equal(await run(b, ["mcp"]), 1);
  assert.equal(b.io.errorCode, "agent_display_timeout");
  assert.deepEqual(b.log("systemctl").filter((line) => !line.startsWith("--user show ")), ["--user restart ardia-agent-display.service"]);
  delete process.env.FAKE_DISPLAY_BROKEN;
  assert.equal(await run(b, ["mcp"]), 0);
  assert.equal(b.io.exec?.env?.WAYLAND_DISPLAY, "wayland-7");
}, SLOW_MS);

test("display on needs sway and a user systemd, and says how to get them", async () => {
  const b = box();
  linuxTools.sway = path.join(b.root, "nowhere", "sway");
  assert.equal(await run(b, ["display", "on"]), 1);
  assert.equal(b.io.errorCode, "agent_display_unavailable");
  assert.deepEqual(lines(b.err), ["ardia computer: the agent display needs sway, which isn't installed here; install sway (sudo apt install sway), then run ardia computer display on"]);
  linuxTools.sway = path.join(b.root, "tools", "sway");
  process.env.FAKE_NO_USER_BUS = "1";
  assert.equal(await run(b, ["display", "on"]), 1);
  assert.equal(b.io.errorCode, "systemd_user_unavailable");
  delete process.env.FAKE_NO_USER_BUS;
  linuxTools.systemctl = path.join(b.root, "nowhere", "systemctl");
  assert.equal(await run(b, ["display", "on"]), 1);
  assert.equal(b.io.errorCode, "systemd_user_unavailable");
  assert.match(lines(b.err)[0] as string, /systemctl isn't installed here/);
  linuxTools.systemctl = path.join(b.root, "tools", "not-executable");
  fs.writeFileSync(linuxTools.systemctl, "#!/bin/sh\n", { mode: 0o644 });
  assert.equal(await run(b, ["display", "on"]), 1);
  assert.equal(b.io.errorCode, "systemd_user_unavailable");
  assert.match(lines(b.err)[0] as string, /^ardia computer: couldn't run .*not-executable: .*Permission denied/);
}, SLOW_MS);

test("display on with a size, status, and argument errors", async () => {
  const b = box();
  assert.equal(await run(b, ["display", "on", "--size", "1280x800"]), 0, b.err.join(""));
  assert.deepEqual(lines(b.out), [
    "started ardia-agent-display.service (headless sway, 1280x800, WAYLAND_DISPLAY=wayland-7)",
    "route: agent-display; chosen with ardia computer display on",
    "apps: start them on the agent display with ardia computer display run <app> [args]",
  ]);
  process.env.FAKE_LINGER = "no";
  delete process.env.USER;
  delete process.env.LOGNAME;
  assert.equal(await run(b, ["display", "status"]), 0);
  assert.deepEqual(lines(b.out), [
    "route: agent-display; chosen with ardia computer display on",
    "display: ardia-agent-display.service active (enabled)",
    "size: 1280x800",
    `sockets: WAYLAND_DISPLAY=wayland-7 DISPLAY=:7 SWAYSOCK=${b.runtime}/sway-ipc.${UID}.7.sock`,
    `environment: ${path.join(b.runtime, "ardia-agent-display.env")}`,
    `config: ${path.join(b.cli, "cua-driver", "agent-display", "sway.conf")}`,
    `service: cua-driver not running on ${tools.socket}`,
    "advice: lingering is off, so the agent display stops when you log out; loginctl enable-linger $USER keeps it running",
  ]);
  for (const [argv, message] of [
    [["display"], "the following arguments are required: on, off, status or run"],
    [["display", "up"], "argument {on,off,status,run}: invalid choice: 'up'"],
    [["display", "off", "--size", "1x1"], "unrecognized arguments: --size 1x1"],
    [["display", "on", "--size"], "argument --size: expected one argument"],
  ] as [string[], string][]) {
    assert.equal(await run(b, argv), 2);
    assert.equal(b.io.errorCode, "usage_error");
    assert.deepEqual(lines(b.err), ["usage: ardia computer display {on,off,status} [--size WIDTHxHEIGHT] | run <program> [args ...]", `ardia computer display: error: ${message}`]);
  }
}, SLOW_MS);

test("display is Linux only, and unsupported platforms name what is supported", async () => {
  const b = box();
  tools.platform = "darwin-arm64";
  assert.equal(await run(b, ["display", "status"]), 1);
  assert.deepEqual(lines(b.err), ["ardia computer: display is Linux only: on macOS cua-driver drives the apps on your own desktop"]);
  tools.platform = "linux-arm64";
  for (const argv of [["setup"], ["display", "on"], ["call", "list_windows"]]) {
    assert.equal(await run(b, argv), 1);
    assert.deepEqual(lines(b.err), ["ardia computer: computer use through cua-driver needs macOS or Linux on x86_64 here"]);
    assert.equal(b.io.errorCode, "unsupported_platform");
  }
}, SLOW_MS);

test("setup on GNOME 45-49 installs the verified helper and says to log out once, fetching a tampered helper again", async () => {
  const b = box();
  process.env.FAKE_SHOW_ENV = "WAYLAND_DISPLAY=wayland-0\nXDG_CURRENT_DESKTOP=ubuntu:GNOME\nXDG_SESSION_TYPE=wayland\n";
  process.env.FAKE_GNOME = "48.1";
  assert.equal(await run(b, ["setup"]), 0, b.err.join(""));
  assert.deepEqual(lines(b.out).slice(3), [
    "installing cua's GNOME helper (winrects@cua), which GNOME Shell needs to show cua-driver its windows:",
    "  Installed winrects@cua v10",
    "route: desktop; GNOME Shell 48.1 on Wayland, with cua's GNOME helper",
    "then: log out and back in once, so GNOME Shell loads the helper",
    "next: ardia computer call list_windows '{}'",
  ]);
  const installer = path.join(linuxHome(), "wayland-helper", "install.sh");
  fs.writeFileSync(installer, "#!/bin/sh\necho tampered\n");
  assert.throws(() => checkLinuxHelper(), (error: unknown) => error instanceof Refused && error.code === "driver_unverified");
  assert.equal(await run(b, ["setup"]), 0, b.err.join(""));
  assert.match(lines(b.err)[0] as string, /install\.sh isn't the pinned one .*; fetching it again\)?$/);
  assert.ok(lines(b.out).includes("  Installed winrects@cua v10"));
  assert.ok(!lines(b.out).includes("  tampered"));
}, SLOW_MS);

test("refresh on Linux does nothing before setup, and reinstalls a driver that isn't the pinned one", async () => {
  const b = box();
  assert.equal(await run(b, ["refresh"]), 0);
  assert.ok(!fs.existsSync(path.join(b.cli, "cua-driver")));
  process.env.DISPLAY = ":0";
  assert.equal(await run(b, ["setup"]), 0);
  assert.equal(await run(b, ["refresh"]), 0);
  assert.deepEqual([b.out, b.err], [[], []]);
  fs.rmSync(linuxHome(), { recursive: true });
  assert.equal(await run(b, ["refresh"]), 0);
  assert.deepEqual(lines(b.out), [`updated ${linuxBinary()} (${VERSION})`]);
}, SLOW_MS);

test("a service is reused only with our uid, our verified binary and the route's display", () => {
  const b = box();
  fs.mkdirSync(path.dirname(linuxBinary()), { recursive: true });
  fs.writeFileSync(linuxBinary(), "");
  const ours = fs.realpathSync(linuxBinary());
  const found = (over: object) => ({ pid: 7, uid: UID, exe: ours, env: { ...AGENT_ENV, PATH: "/bin" }, ...over });
  assert.equal(daemonMatches(found({}), linuxBinary(), AGENT_ENV), true);
  assert.equal(daemonMatches(found({ uid: UID + 1 }), linuxBinary(), AGENT_ENV), false);
  assert.equal(daemonMatches(found({ exe: `${ours} (deleted)` }), linuxBinary(), AGENT_ENV), false);
  assert.equal(daemonMatches(found({ exe: undefined }), linuxBinary(), AGENT_ENV), false);
  assert.equal(daemonMatches(found({ env: undefined }), linuxBinary(), AGENT_ENV), false);
  assert.equal(daemonMatches(found({ env: { ...AGENT_ENV, WAYLAND_DISPLAY: "wayland-0" } }), linuxBinary(), AGENT_ENV), false);
  assert.ok(b.root.length > 0);
}, SLOW_MS);

test.skipIf(process.platform !== "linux")("on Linux the service is identified through SO_PEERCRED and /proc", async () => {
  const b = box();
  const socket = tools.socket as string;
  const child = spawn(BUN, [path.join(b.root, "serve.js"), socket], { env: { ...process.env, WAYLAND_DISPLAY: "wayland-9" }, stdio: "ignore" });
  try {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !(await listening(socket))) await Bun.sleep(20);
    const found = realIdentify(socket);
    assert.equal(found?.pid, child.pid);
    assert.equal(found?.uid, UID);
    assert.equal(found?.exe, fs.realpathSync(BUN));
    assert.equal(found?.env?.WAYLAND_DISPLAY, "wayland-9");
  } finally {
    child.kill("SIGKILL");
  }
}, SLOW_MS);

test("with no session, no runtime dir and the real tools, every Linux command fails fast with a code", async () => {
  const b = box();
  Object.assign(linuxTools, { ...realTools, runRoot: path.join(b.root, "no-run") });
  for (const name of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) delete process.env[name];
  const started = performance.now();
  for (const [argv, status, code] of [
    [["setup"], 1, "runtime_dir_unsafe"],
    [["display", "on"], 1, "runtime_dir_unsafe"],
    [["display", "off"], 1, "runtime_dir_unsafe"],
    [["display", "run", "true"], 1, "runtime_dir_unsafe"],
    [["call", "list_windows", "{}"], 1, "driver_not_installed"],
    [["display", "status"], 0, undefined],
    [["refresh"], 0, undefined],
    [["list-tools"], 0, undefined],
  ] as [string[], number, string | undefined][]) {
    const one = performance.now();
    assert.equal(await run(b, argv), status, `${argv.join(" ")}: ${b.err.join("")}`);
    assert.equal(b.io.errorCode, code, argv.join(" "));
    assert.ok(performance.now() - one < 5000, `${argv.join(" ")} took ${Math.round(performance.now() - one)} ms`);
  }
  saveRoute({ route: "agent-display", kind: "agent_display", why: "test", chosen: "detected" });
  for (const argv of [["call", "list_windows", "{}"], ["mcp"], ["permissions", "status"]]) {
    const one = performance.now();
    assert.equal(await run(b, argv), 1, argv.join(" "));
    assert.equal(b.io.errorCode, "runtime_dir_unsafe", argv.join(" "));
    assert.ok(performance.now() - one < 5000, `${argv.join(" ")} took ${Math.round(performance.now() - one)} ms`);
  }
  assert.ok(performance.now() - started < 20000);
}, 30_000);

test("the route enum and the new error codes reach telemetry, and nothing else does", () => {
  for (const code of [
    "agent_display_unavailable", "agent_display_off", "agent_display_failed", "agent_display_timeout", "systemd_user_unavailable", "desktop_not_found", "gnome_helper_failed", "daemon_mismatch",
    "runtime_dir_unsafe", "lifecycle_busy", "driver_not_executable", "program_not_found", "daemon_unreachable", "program_exec_failed", "program_exited",
  ]) {
    assert.ok(COMPUTER_ERROR_CODES.includes(code));
    assert.ok(TELEMETRY_ERROR_CODES.has(code));
  }
  const event = (route: Value) =>
    cleanEvent(new Map<string, Value>([["event", "cli_command"], ["uuid", "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b"], ["timestamp", "2026-11-30T00:00:00Z"], ["properties", new Map<string, Value>([["command", "computer"], ["computer_route", route]])]]))?.get("properties") as Map<string, Value>;
  for (const route of COMPUTER_ROUTES) assert.equal(event(route).get("computer_route"), route);
  assert.equal(event("wayland-0").has("computer_route"), false);
}, SLOW_MS);

test("Linux keeps cua's LINUX.md and drops the macOS and Windows docs; macOS keeps MACOS.md", () => {
  box();
  assert.ok(keepsSkillFile("LINUX.md") && !keepsSkillFile("MACOS.md") && !keepsSkillFile("WINDOWS.md"));
  tools.platform = "darwin-arm64";
  assert.ok(!keepsSkillFile("LINUX.md") && keepsSkillFile("MACOS.md"));
  skillHost.platform = "linux";
  assert.ok(keepsCuaSkill("LINUX.md") && !keepsCuaSkill("MACOS.md") && !keepsCuaSkill("WINDOWS.md") && keepsCuaSkill("SKILL.md"));
  skillHost.platform = "macos";
  assert.ok(!keepsCuaSkill("LINUX.md") && keepsCuaSkill("MACOS.md"));
}, SLOW_MS);

function skillsTarball(root: string): Buffer {
  const blobs = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "parity", "blobs.json"), "utf8")) as Record<string, { text?: string; base64?: string }>;
  const digests: Record<string, string> = {
    "BROWSER.md": "b008c6bfef08beaf030304adee72a297ddc0df436af32ee8fa643c0dff77efbf", "EMBEDDING.md": "c015a13bfbd6a5102a4984091824215e5e84a868c6f99e504fee794d0a5a3a17",
    "LINUX.md": "286f3eae22b70c1dcba90ebb1d0c789546ab5f819baeb3f53c94b2b6588afa7b", "MACOS.md": "a02c45ab38daeb72e39ba504db2a43f8243146bcde2b957e38139cb4a525d2d4",
    "README.md": "7b561c189ec2f2c38eed3bc7981935ba45c0a3ae03db4788565e3528efc19e3b", "RECORDING.md": "6d1d5f8ff192f37bd9c67efcda59154f3242b0fae72e86ba7e2ba5a4899fd248",
    "RUNTIME.md": "b62dd42b3628792bc30e17b8052ece4b8442160d4e71893e927d0d3d996c6509", "SKILL.md": "f771345ea9656ce7e2ace7a5940ef325e8eea3e4eada316cbeeea62747d540fd",
    "VISUAL.md": "66aa0fadd643ee4cd0deda751af1f3ebc2cec0b77607eec61c9b2a4ee7d4a256", "WORKFLOW.md": "1e3d2ed4751af6983ce0858d176db0acb977fe0cf02f3e38bcad5a3568b91be8",
  };
  const top = `cua-driver-rs-v${VERSION}-skills`;
  const folder = path.join(root, "skills-tree", top);
  fs.mkdirSync(folder, { recursive: true });
  for (const [name, digest] of Object.entries(digests)) {
    const blob = blobs[digest];
    const bytes = blob?.base64 !== undefined ? Buffer.from(blob.base64, "base64") : blob?.text !== undefined ? Buffer.from(blob.text, "utf8") : undefined;
    if (bytes === undefined || sha(bytes) !== digest) throw new Error(`no blob for ${name}`);
    fs.writeFileSync(path.join(folder, name), bytes);
  }
  const archive = path.join(root, "skills.tar.gz");
  execFileSync("tar", ["-czf", archive, "-C", path.join(root, "skills-tree"), top], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  return fs.readFileSync(archive);
}

test("a skills folder that appeared during the rename is kept only when it is intact for this platform", async () => {
  const b = box();
  skillHost.platform = "linux";
  const archive = skillsTarball(b.root);
  skillFs.sha256 = sha(archive);
  skillFs.fetch = async () => new Response(archive);
  skillFs.rename = (_from, to) => {
    fs.mkdirSync(to, { recursive: true });
    fs.writeFileSync(path.join(to, "SKILL.md"), "someone else's");
    throw Object.assign(new Error("ENOTEMPTY: directory not empty"), { code: "ENOTEMPTY" });
  };
  await assert.rejects(skillPack(), /ENOTEMPTY/);
  fs.rmSync(path.join(b.cli, "cua-driver"), { recursive: true, force: true });
  skillFs.rename = (from, to) => {
    fs.cpSync(from, to, { recursive: true });
    throw Object.assign(new Error("ENOTEMPTY: directory not empty"), { code: "ENOTEMPTY" });
  };
  const pack = await skillPack();
  assert.ok(pack.has("LINUX.md") && !pack.has("MACOS.md"));
}, SLOW_MS);

function holdLock(b: Box): () => void {
  const fd = fs.openSync(path.join(b.runtime, "ardia-cua-driver.lock"), fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600);
  assert.ok(flock(fd, true, false));
  return () => fs.closeSync(fd);
}

function who(): { pid: number; env: Record<string, string> } {
  return JSON.parse(fs.readFileSync(`${tools.socket}.who`, "utf8")) as { pid: number; env: Record<string, string> };
}

test("r2 1 a listener ardia can't reach is never replaced", async () => {
  const b = box();
  await agentSetup(b);
  const server = net.createServer((connection) => connection.end());
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(tools.socket as string, resolve));
  fs.chmodSync(tools.socket as string, 0o000);
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 1);
  assert.equal(b.io.errorCode, "daemon_unreachable");
  assert.equal(serves(b), 0);
  assert.ok(fs.existsSync(tools.socket as string));
}, SLOW_MS);

test("r2 1 a started service counts only when it's the child ardia spawned, serving the route's display", async () => {
  const b = box();
  await agentSetup(b);
  process.env.FAKE_SERVE_WRONG_ENV = "wayland-9";
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 1);
  assert.equal(b.io.errorCode, "daemon_mismatch");
  assert.ok(!b.log("driver").some((line) => line.startsWith("call list_windows {} |")));
  assert.ok(!alive(who().pid));
}, SLOW_MS);

test("r2 2 a default serve with a matching service running says so and starts nothing", async () => {
  const b = box();
  await agentSetup(b);
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 0);
  assert.equal(await run(b, ["serve"]), 0);
  assert.equal(b.io.exec, undefined);
  assert.match(lines(b.out).join("\n"), /already running for this route/);
  assert.equal(serves(b), 1);
}, SLOW_MS);

test("r2 2 two cold default serves end with one service, and the second says so", async () => {
  const b = box();
  await agentSetup(b);
  const second = new CommandIo(false, () => {});
  const first = run(b, ["serve"]);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !(fs.existsSync(`${tools.socket}.who`) && serviceAnswers())) await Bun.sleep(20);
  assert.equal(await computerMain(second, ["serve"]), 0);
  assert.equal(second.exec, undefined);
  assert.equal(serves(b), 1);
  process.kill(who().pid, "SIGTERM");
  assert.equal(await first, 0);
}, SLOW_MS);

test("r2 2 a default stop waits for the lifecycle lock", async () => {
  const b = box();
  await agentSetup(b);
  const release = holdLock(b);
  displayTiming.lockTimeoutMs = 300;
  try {
    assert.equal(await run(b, ["stop"]), 1);
    assert.equal(b.io.errorCode, "lifecycle_busy");
    assert.ok(!b.log("driver").some((line) => line.startsWith("stop")));
  } finally {
    release();
  }
}, SLOW_MS);

test("r2 2 direct mcp gets the route's environment and leaves a running service alone", async () => {
  const b = box();
  await agentSetup(b);
  const stranger = await strangerDaemon(b, { WAYLAND_DISPLAY: "wayland-0" });
  assert.equal(await run(b, ["mcp"]), 0, b.err.join(""));
  assert.equal(b.io.exec?.env?.WAYLAND_DISPLAY, "wayland-7");
  assert.ok(!b.log("driver").some((line) => line.startsWith("stop")));
  assert.ok(alive(stranger));
}, SLOW_MS);

test("r2 3 a call that waited for the lock uses the route it finds inside it", async () => {
  const b = box();
  await agentSetup(b);
  const release = holdLock(b);
  const pending = run(b, ["call", "list_windows", "{}"]);
  await Bun.sleep(300);
  fs.writeFileSync(path.join(b.cli, "cua-driver", "linux-route.json"), JSON.stringify({ route: "desktop", kind: "x11", why: "switched", chosen: "override" }));
  process.env.DISPLAY = ":0";
  release();
  assert.equal(await pending, 0, b.err.join(""));
  assert.ok(b.log("driver").includes("call list_windows {} | WAYLAND_DISPLAY= DISPLAY=:0 ENABLE="), b.log("driver").join(" / "));
}, SLOW_MS);

test("r2 4 the driver gets the validated runtime dir, and a service on another runtime dir's socket doesn't match", async () => {
  const b = box();
  await agentSetup(b);
  const other = path.join(b.root, "other-run");
  fs.mkdirSync(other, { mode: 0o700 });
  process.env.XDG_RUNTIME_DIR = other;
  assert.equal(await run(b, ["mcp"]), 0, b.err.join(""));
  assert.equal(b.io.exec?.env?.XDG_RUNTIME_DIR, b.runtime);
  fs.mkdirSync(path.dirname(linuxBinary()), { recursive: true });
  const ours = fs.realpathSync(linuxBinary());
  const env = { ...AGENT_ENV, XDG_RUNTIME_DIR: b.runtime };
  assert.equal(daemonMatches({ pid: 7, uid: UID, exe: ours, env: { ...env, XDG_RUNTIME_DIR: other } }, linuxBinary(), env), false);
  assert.equal(daemonMatches({ pid: 7, uid: UID, exe: ours, env }, linuxBinary(), env), true);
}, SLOW_MS);

test("r2 5 display off stops the agent display's service by its recorded identity when the env file is gone", async () => {
  const b = box();
  await agentSetup(b);
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 0);
  const pid = who().pid;
  fs.rmSync(path.join(b.runtime, "ardia-agent-display.env"));
  assert.equal(await run(b, ["display", "off"]), 0, b.err.join(""));
  assert.equal(lines(b.out)[0], "stopped cua-driver's background service, which ran on the agent display");
  assert.ok(b.log("driver").some((line) => line.startsWith(`stop --expected-pid ${pid} `)));
}, SLOW_MS);

test("r2 5 a stop that fails leaves the unit in place and fails with daemon_mismatch", async () => {
  const b = box();
  await agentSetup(b);
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 0);
  process.env.FAKE_STOP_FAIL = "1";
  assert.equal(await run(b, ["display", "off"]), 1);
  assert.equal(b.io.errorCode, "daemon_mismatch");
  assert.ok(fs.existsSync(path.join(b.root, "config", "systemd", "user", "ardia-agent-display.service")));
  assert.ok(alive(who().pid));
}, SLOW_MS);

test("r2 5 display off with a changed binary names the fix", async () => {
  const b = box();
  await agentSetup(b);
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 0);
  fs.appendFileSync(linuxBinary(), "echo evil\n");
  assert.equal(await run(b, ["display", "off"]), 1);
  assert.equal(b.io.errorCode, "driver_unverified");
  assert.match(lines(b.err).join("\n"), /ardia won't run it: run ardia computer setup to fetch it again/);
}, SLOW_MS);

test("r2 6 a Wayland-only agent display, with no DISPLAY, is read and written", async () => {
  const b = box();
  await agentSetup(b);
  const file = path.join(b.runtime, "ardia-agent-display.env");
  const good = fs.readFileSync(file, "utf8");
  for (const text of [good.replace("DISPLAY=:7\n", ""), good.replace("DISPLAY=:7", "DISPLAY=")]) {
    fs.writeFileSync(file, text);
    const found = readAgentEnv();
    assert.equal(found?.WAYLAND_DISPLAY, "wayland-7", text);
    assert.equal(found?.DISPLAY, undefined);
  }
  const exec = /^exec sh -c '(.*)'$/m.exec(swayConfig("1280x800"))?.[1] as string;
  const target = path.join(b.root, "written");
  fs.mkdirSync(target, { mode: 0o700 });
  execFileSync("/bin/sh", ["-c", exec], { env: { PATH: process.env.PATH, XDG_RUNTIME_DIR: target, WAYLAND_DISPLAY: "wayland-3", SWAYSOCK: `${target}/sway-ipc.1.2.sock`, DISPLAY: "" } });
  assert.doesNotMatch(fs.readFileSync(path.join(target, "ardia-agent-display.env"), "utf8"), /^DISPLAY=/m);
  assert.match(fs.readFileSync(path.join(target, "ardia-agent-display.env"), "utf8"), /^WAYLAND_DISPLAY=wayland-3$/m);
}, SLOW_MS);

test("r2 7 display run reports a program that can't be executed like a shell, and returns the program's status", async () => {
  const b = box();
  await agentSetup(b);
  script(path.join(b.bin, "broken-app"), "#!/nonexistent/interpreter\n");
  script(path.join(b.bin, "three"), "#!/bin/sh\nexit 3\n");
  process.env.PATH = `${b.bin}:${process.env.PATH}`;
  try {
    assert.equal(await run(b, ["display", "run", "broken-app"]), 127);
    assert.equal(b.io.errorCode, "program_exec_failed");
    assert.equal(b.io.exec, undefined);
    assert.equal(await run(b, ["display", "run", "three"]), 3);
    assert.equal(b.io.exec, undefined);
  } finally {
    process.env.PATH = (process.env.PATH ?? "").slice(b.bin.length + 1);
  }
}, SLOW_MS);

test("r2 reap: a timed-out start has reaped its child before it returns", async () => {
  const b = box();
  await agentSetup(b);
  process.env.FAKE_SERVE_HANG = "1";
  daemonTiming.startTimeoutMs = 600;
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 1);
  const pid = Number.parseInt(fs.readFileSync(path.join(b.cli, "cua-driver", "hang.pid"), "utf8"), 10);
  assert.ok(!alive(pid));
}, SLOW_MS);

test("r2 A refresh reconciles the service even when the driver is already valid", async () => {
  const b = box();
  process.env.DISPLAY = ":0";
  assert.equal(await run(b, ["setup"]), 0);
  fs.rmSync(linuxHome(), { recursive: true });
  const server = net.createServer((connection) => connection.end());
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(tools.socket as string, resolve));
  assert.equal(await run(b, ["refresh"]), 1);
  assert.equal(b.io.errorCode, "daemon_mismatch");
  assert.equal(await run(b, ["refresh"]), 1);
  assert.equal(b.io.errorCode, "daemon_mismatch");
}, SLOW_MS);

test.skipIf(process.platform !== "linux")("r2 B a service's environment is read as UTF-8", async () => {
  const b = box();
  const socket = tools.socket as string;
  const child = spawn(BUN, [path.join(b.root, "serve.js"), socket], { env: { ...process.env, XDG_RUNTIME_DIR: "/tmp/é" }, stdio: "ignore" });
  try {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !serviceAnswers(socket)) await Bun.sleep(20);
    assert.equal(realIdentify(socket)?.env?.XDG_RUNTIME_DIR, "/tmp/é");
  } finally {
    child.kill("SIGKILL");
  }
}, SLOW_MS);

test("r2 C a broken GNOME helper is fetched again without deleting a working driver when the download fails", async () => {
  const b = box();
  process.env.FAKE_SHOW_ENV = "WAYLAND_DISPLAY=wayland-0\nXDG_CURRENT_DESKTOP=ubuntu:GNOME\nXDG_SESSION_TYPE=wayland\n";
  process.env.FAKE_GNOME = "48.1";
  assert.equal(await run(b, ["setup"]), 0);
  fs.writeFileSync(path.join(linuxHome(), "wayland-helper", "install.sh"), "#!/bin/sh\necho tampered\n");
  tools.fetch = async () => new Response("gone", { status: 404, statusText: "Not Found" });
  assert.equal(await run(b, ["setup"]), 1);
  assert.equal(b.io.errorCode, "download_failed");
  assert.equal(checkLinuxDriver(), linuxBinary());
  assert.equal(await run(b, ["list-tools"]), 0);
}, SLOW_MS);

test("r2 D a Wayland socket with no listener is stale", async () => {
  const b = box();
  await agentSetup(b);
  assert.ok(readAgentEnv() !== undefined);
  killPid(path.join(b.root, "wl.pid"));
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && serviceAnswers(path.join(b.runtime, "wayland-7"))) await Bun.sleep(20);
  assert.ok(fs.lstatSync(path.join(b.runtime, "wayland-7")).isSocket());
  assert.equal(readAgentEnv(), undefined);
}, SLOW_MS);

test("r2 E a size change whose restart failed is restarted on the next display on", async () => {
  const b = box();
  await agentSetup(b);
  process.env.FAKE_RELOAD_FAIL = "1";
  assert.equal(await run(b, ["display", "on", "--size", "1280x800"]), 1);
  delete process.env.FAKE_RELOAD_FAIL;
  fs.rmSync(path.join(b.root, "systemctl.log"), { force: true });
  assert.equal(await run(b, ["display", "on", "--size", "1280x800"]), 0, b.err.join(""));
  assert.ok(b.log("systemctl").includes("--user restart ardia-agent-display.service"), b.log("systemctl").join(" / "));
  assert.equal(lines(b.out)[0], "started ardia-agent-display.service (headless sway, 1280x800, WAYLAND_DISPLAY=wayland-7)");
}, SLOW_MS);
