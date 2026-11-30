import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, test } from "bun:test";
import "./libc-loaded.ts";
import { CommandIo } from "../src/cmdio.ts";
import { checkLinuxDriver, ensureLinuxDriver, keepsLinuxDriverFile, keepsSkillFile, linuxBinary, linuxHome, linuxStats, pins, Refused, tools, VERSION } from "../src/computer/driver.ts";
import { computerMain } from "../src/computer/cli.ts";
import { daemonFits } from "../src/computer/daemon.ts";
import { COMPUTER_ERROR_CODES, COMPUTER_ROUTES } from "../src/computer/codes.ts";
import {
  agentDisplayEnv, agentDisplayUnit, chooseRoute, desktopEnv, detectRoute, displayTiming, gnomeVersionOf, linuxTools, parseEnvironment, readRoute, routeFor, sessionOf, sizeOf, swayConfig,
} from "../src/computer/linux.ts";
import { keepsSkillFile as keepsCuaSkill, skillHost } from "../src/cua-skill.ts";
import { cleanEvent, TELEMETRY_ERROR_CODES } from "../src/telemetry-schema.ts";
import { type Value } from "../src/json.ts";

const scratch = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "clinux-")));
process.on("exit", () => fs.rmSync(scratch, { recursive: true, force: true }));
const realPlatform = tools.platform;
const realFetch = tools.fetch;
const realPin = { ...pins.linux };
const realTools = { ...linuxTools };
const SESSION_ENV = ["WAYLAND_DISPLAY", "DISPLAY", "XDG_CURRENT_DESKTOP", "XDG_SESSION_TYPE", "SWAYSOCK", "HYPRLAND_INSTANCE_SIGNATURE", "NIRI_SOCKET", "XAUTHORITY", "FAKE_SHOW_ENV", "FAKE_GNOME", "FAKE_LINGER", "FAKE_NO_USER_BUS"];
const savedEnv = Object.fromEntries(["XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", ...SESSION_ENV].map((name) => [name, process.env[name]]));
const servers: net.Server[] = [];
let counter = 0;

afterEach(() => {
  tools.platform = realPlatform;
  tools.fetch = realFetch;
  tools.socket = undefined;
  Object.assign(pins.linux, realPin);
  Object.assign(linuxTools, realTools);
  displayTiming.startTimeoutMs = 10_000;
  skillHost.platform = process.platform === "linux" ? "linux" : "macos";
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const server of servers.splice(0)) server.close();
});

const FAKE_DRIVER = `#!/bin/sh
here=$(cd "$(dirname "$0")/../.." && pwd)
echo "$* | WAYLAND_DISPLAY=\${WAYLAND_DISPLAY:-} DISPLAY=\${DISPLAY:-} ENABLE=\${CUA_DRIVER_RS_ENABLE_WAYLAND:-}" >> "$here/driver.log"
exit 0
`;

type Box = { root: string; cli: string; runtime: string; out: string[]; err: string[]; io: CommandIo; tarball: Buffer; log: (name: string) => string[] };

function script(file: string, body: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
}

function tarball(root: string, driver: string): Buffer {
  const top = pins.linux.top;
  const tree = path.join(root, "tree");
  const folder = path.join(tree, top);
  script(path.join(folder, "cua-driver"), driver);
  script(path.join(folder, "cua-cursor-theme"), "#!/bin/sh\n");
  script(path.join(folder, "wayland-helper", "install.sh"), "#!/bin/sh\necho Installed winrects@cua v10\n");
  fs.mkdirSync(path.join(folder, "wayland-helper", "winrects@cua"), { recursive: true });
  fs.writeFileSync(path.join(folder, "wayland-helper", "winrects@cua", "metadata.json"), "{}\n");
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

function box(options: { pinned?: boolean; driver?: string } = {}): Box {
  counter += 1;
  const root = path.join(scratch, `l${counter}`);
  const cli = path.join(root, "cli");
  const runtime = path.join(root, "run");
  const bin = path.join(root, "tools");
  fs.mkdirSync(runtime, { recursive: true });
  tools.platform = "linux-x64";
  tools.releaseUrl = "https://fake.test/rel";
  tools.socket = path.join(root, "cache", "cua-driver.sock");
  const driver = options.driver ?? FAKE_DRIVER;
  const bytes = tarball(root, driver);
  if (options.pinned !== false) Object.assign(pins.linux, { sha256: sha(bytes), binarySha256: sha(driver) });
  tools.fetch = async (input) => (input === `https://fake.test/rel/${pins.linux.asset}` ? new Response(bytes) : new Response("missing", { status: 404, statusText: "Not Found" }));
  for (const name of SESSION_ENV) delete process.env[name];
  process.env.XDG_RUNTIME_DIR = runtime;
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  process.env.ARDIA_CLI_HOME = cli;
  process.env.ARDIA_CLI_BIN_DIR = path.join(root, "bin");
  fs.mkdirSync(path.join(cli, "current", "bin"), { recursive: true });
  fs.writeFileSync(path.join(cli, "current", "bin", "ardia"), "#!/bin/sh\n");
  linuxTools.systemctl = script(
    path.join(bin, "systemctl"),
    `#!/bin/sh
echo "$*" >> "${root}/systemctl.log"
shift
case "$1" in
  show-environment) if [ -n "\${FAKE_NO_USER_BUS:-}" ]; then echo "Failed to connect to bus: No medium found" >&2; exit 1; fi; printf '%s' "\${FAKE_SHOW_ENV:-}"; exit 0 ;;
  daemon-reload|enable) exit 0 ;;
  show) if [ -e "${root}/active" ]; then echo ActiveState=active; else echo ActiveState=inactive; fi; echo UnitFileState=enabled; echo LoadState=loaded; exit 0 ;;
  start|restart) touch "${root}/active"; : > "${runtime}/wayland-7"; printf 'WAYLAND_DISPLAY=wayland-7\\nSWAYSOCK=/run/sway-7.sock\\nDISPLAY=:7\\nXDG_CURRENT_DESKTOP=sway\\nXDG_SESSION_TYPE=wayland\\n' > "${runtime}/ardia-agent-display.env"; exit 0 ;;
  disable) rm -f "${root}/active" "${runtime}/ardia-agent-display.env"; exit 0 ;;
esac
exit 1
`,
  );
  linuxTools.gnomeShell = script(path.join(bin, "gnome-shell"), `#!/bin/sh\necho "GNOME Shell \${FAKE_GNOME:-50.1}"\n`);
  linuxTools.loginctl = script(path.join(bin, "loginctl"), `#!/bin/sh\necho "\${FAKE_LINGER:-yes}"\n`);
  linuxTools.sway = script(path.join(bin, "sway"), "#!/bin/sh\n");
  const out: string[] = [];
  const err: string[] = [];
  const io = new CommandIo(false, (stream, text) => (stream === 1 ? out : err).push(text));
  const log = (name: string) => {
    const file = path.join(name === "driver" ? path.join(cli, "cua-driver") : root, `${name}.log`);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trimEnd().split("\n") : [];
  };
  return { root, cli, runtime, out, err, io, tarball: bytes, log };
}

async function run(b: Box, argv: string[]): Promise<number> {
  b.out.length = 0;
  b.err.length = 0;
  b.io.errorCode = undefined;
  b.io.route = undefined;
  const status = await computerMain(b.io, argv);
  b.io.flush();
  return status;
}

function lines(chunks: string[]): string[] {
  return chunks.join("").trimEnd().split("\n");
}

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
  assert.equal(routeFor({ WAYLAND_DISPLAY: "wayland-0", XDG_CURRENT_DESKTOP: "ubuntu:GNOME" }, { major: 50, text: "GNOME Shell 50.1" }).why, "GNOME Shell 50.1 on Wayland can't be driven (cua's GNOME helper stops at GNOME 49)");
  assert.equal(gnomeVersionOf("GNOME Shell 50.1\n"), 50);
  assert.equal(gnomeVersionOf("gnome-shell: not found"), undefined);
});

test("over ssh the session comes from systemctl --user show-environment, and the process env wins when it has a display", () => {
  const shown = "HOME=/home/u\nWAYLAND_DISPLAY=wayland-0\nDISPLAY=:0\nXDG_CURRENT_DESKTOP=ubuntu:GNOME\nXDG_SESSION_TYPE=wayland\nODD=$'a\\nb'\nNOT A KEY=1\n";
  assert.deepEqual(parseEnvironment(shown), { HOME: "/home/u", WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0", XDG_CURRENT_DESKTOP: "ubuntu:GNOME", XDG_SESSION_TYPE: "wayland" });
  const ssh = sessionOf({ HOME: "/home/u", SSH_CONNECTION: "x", XDG_SESSION_TYPE: "tty" }, shown);
  assert.equal(ssh.WAYLAND_DISPLAY, "wayland-0");
  assert.equal(ssh.XDG_SESSION_TYPE, "wayland");
  assert.equal(ssh.XDG_CURRENT_DESKTOP, "ubuntu:GNOME");
  assert.equal(ssh.SSH_CONNECTION, "x");
  assert.equal(ssh.HOME, "/home/u");
  assert.deepEqual(sessionOf({ DISPLAY: ":5" }, shown), { DISPLAY: ":5" });
  assert.deepEqual(sessionOf({ HOME: "/h" }, "HOME=/h\nPATH=/bin\n"), { HOME: "/h" });
});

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
});

test("the route's environment: the agent display's sockets replace the desktop's, and Wayland routes turn the driver's backend on", () => {
  const agent = agentDisplayEnv(
    { PATH: "/bin", WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0", XDG_CURRENT_DESKTOP: "ubuntu:GNOME", XAUTHORITY: "/x", XDG_RUNTIME_DIR: "/run/user/7", CUA_DRIVER_RS_TELEMETRY_ENABLED: "0" },
    { WAYLAND_DISPLAY: "wayland-1", DISPLAY: ":2", SWAYSOCK: "/s", XDG_CURRENT_DESKTOP: "sway", XDG_SESSION_TYPE: "wayland" },
  );
  assert.deepEqual(agent, {
    PATH: "/bin", XDG_RUNTIME_DIR: "/run/user/7", CUA_DRIVER_RS_TELEMETRY_ENABLED: "0", WAYLAND_DISPLAY: "wayland-1", DISPLAY: ":2", SWAYSOCK: "/s", XDG_CURRENT_DESKTOP: "sway",
    XDG_SESSION_TYPE: "wayland", CUA_DRIVER_RS_ENABLE_WAYLAND: "1",
  });
  assert.equal(desktopEnv({ DISPLAY: ":0", XDG_RUNTIME_DIR: "/r" }, "x11").CUA_DRIVER_RS_ENABLE_WAYLAND, undefined);
  assert.equal(desktopEnv({ WAYLAND_DISPLAY: "wayland-0", XDG_RUNTIME_DIR: "/r" }, "wlroots").CUA_DRIVER_RS_ENABLE_WAYLAND, "1");
  assert.equal(desktopEnv({ WAYLAND_DISPLAY: "wayland-0", XDG_RUNTIME_DIR: "/r" }, "gnome_helper").CUA_DRIVER_RS_ENABLE_WAYLAND, "1");
});

test("the agent display's unit and sway config", () => {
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
  assert.match(agentDisplayUnit("/opt/100%/sway", "/a b/$c"), /^ExecStart="\/opt\/100%%\/sway" -c "\/a b\/\$\$c"$/m);
  assert.equal(
    swayConfig("1280x800"),
    `output HEADLESS-1 resolution 1280x800 position 0 0 scale 1
xwayland enable
focus_follows_mouse no
default_border normal 2
exec sh -c 'printf "WAYLAND_DISPLAY=%s\\nSWAYSOCK=%s\\nDISPLAY=%s\\nXDG_CURRENT_DESKTOP=%s\\nXDG_SESSION_TYPE=%s\\n" "$WAYLAND_DISPLAY" "$SWAYSOCK" "$DISPLAY" sway wayland > "$XDG_RUNTIME_DIR/ardia-agent-display.env.new" && mv -f "$XDG_RUNTIME_DIR/ardia-agent-display.env.new" "$XDG_RUNTIME_DIR/ardia-agent-display.env"'
`,
  );
  assert.equal(sizeOf("2560x1440"), "2560x1440");
  for (const bad of ["big", "100x100", "99999x1080", "1920x1080x2"]) assert.throws(() => sizeOf(bad), (error: unknown) => error instanceof Refused && error.code === "usage_error");
});

test("the Linux driver installs from the pinned tarball, keeps only what it needs, and re-hashes only when the stamp is stale", async () => {
  const b = box();
  const speak: string[] = [];
  assert.deepEqual(await ensureLinuxDriver((line) => speak.push(line), false), { binary: linuxBinary(), installed: true });
  assert.deepEqual(speak, [
    `step download https://fake.test/rel/${pins.linux.asset}`,
    `step verify ${pins.linux.asset} sha256 ${pins.linux.sha256}`,
    `step installed ${linuxBinary()}`,
  ]);
  const listing = execFileSync("find", [".", "-mindepth", "1"], { cwd: linuxHome() }).toString().trim().split("\n").sort();
  assert.deepEqual(listing, ["./.verified.json", "./LICENSE", "./THIRD_PARTY_NOTICES.md", "./cua-cursor-theme", "./cua-driver", "./wayland-helper", "./wayland-helper/install.sh", "./wayland-helper/winrects@cua", "./wayland-helper/winrects@cua/metadata.json"]);
  assert.equal(fs.statSync(linuxBinary()).mode & 0o777, 0o755);
  assert.ok(!fs.readdirSync(path.dirname(linuxHome())).some((name) => name.startsWith(".driver-")));
  const before = linuxStats.rehashed;
  assert.equal(checkLinuxDriver(), linuxBinary());
  assert.equal(checkLinuxDriver(), linuxBinary());
  assert.equal(linuxStats.rehashed, before);
  fs.utimesSync(linuxBinary(), new Date(2020, 1, 1), new Date(2020, 1, 1));
  assert.equal(checkLinuxDriver(), linuxBinary());
  assert.equal(linuxStats.rehashed, before + 1);
  assert.equal(checkLinuxDriver(), linuxBinary());
  assert.equal(linuxStats.rehashed, before + 1);
  assert.equal((await ensureLinuxDriver(() => {}, false)).installed, false);
  assert.ok(keepsLinuxDriverFile("wayland-helper/README.md"));
  assert.ok(!keepsLinuxDriverFile("libcua_driver_sdk.so"));
  assert.ok(!keepsLinuxDriverFile("cua_driver_node_runtime.node"));
  assert.ok(b.tarball.length > 0);
});

test("a tarball that doesn't match the pinned sha256, or holds another binary, installs nothing", async () => {
  box({ pinned: false });
  await assert.rejects(ensureLinuxDriver(() => {}, false), (error: unknown) => error instanceof Refused && error.code === "driver_unverified" && error.message.startsWith(`checksum mismatch for ${pins.linux.asset}: expected ${pins.linux.sha256}, got `));
  assert.ok(!fs.existsSync(linuxHome()));
  const b = box();
  pins.linux.binarySha256 = "0".repeat(64);
  await assert.rejects(ensureLinuxDriver(() => {}, false), (error: unknown) => error instanceof Refused && error.code === "driver_unverified" && error.message.includes("holds a cua-driver that isn't the pinned one"));
  assert.ok(!fs.existsSync(linuxHome()));
  assert.ok(b.root.length > 0);
  box();
  tools.releaseUrl = "http://fake.test/rel";
  await assert.rejects(ensureLinuxDriver(() => {}, false), (error: unknown) => error instanceof Refused && error.code === "download_failed");
});

test("a corrupted cached binary is refused with driver_unverified and never run, and setup fetches it again", async () => {
  const b = box();
  await ensureLinuxDriver(() => {}, false);
  assert.equal(await run(b, ["--version"]), 0);
  assert.deepEqual(b.log("driver"), ["--version | WAYLAND_DISPLAY= DISPLAY= ENABLE="]);
  fs.appendFileSync(linuxBinary(), "echo evil\n");
  assert.equal(await run(b, ["list-tools"]), 1);
  assert.equal(b.io.errorCode, "driver_unverified");
  assert.match(lines(b.err)[0] as string, new RegExp(`^ardia computer: ${linuxBinary()} isn't the pinned cua-driver ${VERSION.replace(/\./g, "\\.")} \\(sha256 [0-9a-f]{64}, expected ${pins.linux.binarySha256}\\)\\. ardia won't run it: run ardia computer setup to fetch it again$`));
  assert.deepEqual(b.log("driver"), ["--version | WAYLAND_DISPLAY= DISPLAY= ENABLE="]);
  process.env.WAYLAND_DISPLAY = "wayland-1";
  process.env.XDG_CURRENT_DESKTOP = "sway";
  assert.equal(await run(b, ["setup"]), 0);
  assert.match(lines(b.err)[0] as string, /^ardia computer: the cached cua-driver failed verification \(.*\); fetching it again$/);
  assert.equal(lines(b.out)[0], `installed ${linuxBinary()} (${VERSION})`);
  assert.equal(checkLinuxDriver(), linuxBinary());
});

test("setup on GNOME 50 over ssh picks the agent display, starts it and records the route; again it changes nothing", async () => {
  const b = box();
  process.env.FAKE_SHOW_ENV = "WAYLAND_DISPLAY=wayland-0\nDISPLAY=:0\nXDG_CURRENT_DESKTOP=ubuntu:GNOME\nXDG_SESSION_TYPE=wayland\n";
  assert.equal(await run(b, ["setup"]), 0);
  const shim = path.join(b.cli, "cua-driver", "bin", "cua-driver");
  const link = path.join(b.root, "bin", "cua-driver");
  const envFile = path.join(b.runtime, "ardia-agent-display.env");
  const tail = [
    "route: agent-display; GNOME Shell 50.1 on Wayland can't be driven (cua's GNOME helper stops at GNOME 49)",
    `apps: start them on the agent display with its environment: env $(cat ${envFile}) <app>`,
    "next: ardia computer call list_windows '{}'",
  ];
  assert.deepEqual(lines(b.out), [
    `installed ${linuxBinary()} (${VERSION})`,
    `linked ${link} -> ${shim}`,
    "cua-driver telemetry off (cua-driver telemetry enable turns it back on)",
    "started ardia-agent-display.service (headless sway, 1920x1080, WAYLAND_DISPLAY=wayland-7)",
    ...tail,
  ]);
  assert.equal(b.io.route, "agent_display");
  assert.deepEqual(readRoute(), { route: "agent-display", kind: "agent_display", why: "GNOME Shell 50.1 on Wayland can't be driven (cua's GNOME helper stops at GNOME 49)", chosen: "detected" });
  const unit = path.join(b.root, "config", "systemd", "user", "ardia-agent-display.service");
  assert.equal(fs.readFileSync(unit, "utf8"), agentDisplayUnit(linuxTools.sway, path.join(b.cli, "cua-driver", "agent-display", "sway.conf")));
  assert.equal(fs.readFileSync(path.join(b.cli, "cua-driver", "agent-display", "sway.conf"), "utf8"), swayConfig("1920x1080"));
  assert.deepEqual(b.log("systemctl").filter((line) => line !== "--user show-environment"), ["--user daemon-reload", "--user enable ardia-agent-display.service", "--user show ardia-agent-display.service --property=ActiveState,UnitFileState,LoadState", "--user start ardia-agent-display.service"]);
  fs.rmSync(path.join(b.root, "systemctl.log"));
  assert.equal(await run(b, ["setup"]), 0);
  assert.deepEqual(lines(b.out), [
    `current ${linuxBinary()} (${VERSION})`,
    `current ${link}`,
    "cua-driver telemetry off (cua-driver telemetry enable turns it back on)",
    "current ardia-agent-display.service (headless sway, 1920x1080, WAYLAND_DISPLAY=wayland-7)",
    ...tail,
  ]);
  assert.ok(!b.log("systemctl").some((line) => line.includes("start")));
  assert.deepEqual(b.err, []);
});

test("passthrough commands get the route's environment, and daemon commands need setup first", async () => {
  const b = box();
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 1);
  assert.equal(b.io.errorCode, "driver_not_installed");
  assert.match(lines(b.err)[0] as string, /^ardia computer: Cua Driver isn't set up yet\. Run ardia computer setup: it downloads the pinned driver and picks how to reach a desktop/);
  assert.ok(!fs.existsSync(linuxHome()));
  process.env.FAKE_SHOW_ENV = "WAYLAND_DISPLAY=wayland-0\nXDG_CURRENT_DESKTOP=ubuntu:GNOME\nXDG_SESSION_TYPE=wayland\n";
  assert.equal(await run(b, ["setup"]), 0);
  fs.rmSync(path.join(b.cli, "cua-driver", "driver.log"));
  assert.equal(await run(b, ["mcp"]), 0);
  assert.deepEqual(b.io.exec?.argv, [linuxBinary(), "mcp"]);
  assert.equal(b.io.exec?.env?.WAYLAND_DISPLAY, "wayland-7");
  assert.equal(b.io.exec?.env?.DISPLAY, ":7");
  assert.equal(b.io.exec?.env?.CUA_DRIVER_RS_ENABLE_WAYLAND, "1");
  assert.equal(b.io.exec?.env?.CUA_DRIVER_RS_TELEMETRY_ENABLED, "0");
  b.io.exec = undefined;
  const server = net.createServer((connection) => connection.end());
  servers.push(server);
  fs.mkdirSync(path.dirname(tools.socket as string), { recursive: true });
  await new Promise<void>((resolve) => server.listen(tools.socket as string, resolve));
  assert.equal(await run(b, ["call", "list_windows", "{}"]), 0);
  assert.equal(b.io.route, "agent_display");
  assert.deepEqual(b.log("driver"), ["call list_windows {} | WAYLAND_DISPLAY=wayland-7 DISPLAY=:7 ENABLE=1"]);
});

test("an agent display that went away is started again for daemon commands, and a removed one says to turn it on", async () => {
  const b = box();
  process.env.FAKE_SHOW_ENV = "WAYLAND_DISPLAY=wayland-0\nXDG_CURRENT_DESKTOP=KDE\nXDG_SESSION_TYPE=wayland\n";
  assert.equal(await run(b, ["setup"]), 0);
  assert.match(lines(b.out).find((line) => line.startsWith("route:")) as string, /^route: agent-display; KDE Plasma on Wayland can't be driven yet$/);
  fs.rmSync(path.join(b.runtime, "ardia-agent-display.env"));
  fs.rmSync(path.join(b.root, "systemctl.log"));
  assert.equal(await run(b, ["mcp"]), 0);
  assert.deepEqual(b.log("systemctl"), ["--user start ardia-agent-display.service"]);
  assert.equal(b.io.exec?.env?.WAYLAND_DISPLAY, "wayland-7");
  assert.equal(await run(b, ["display", "off"]), 0);
  assert.deepEqual(lines(b.out), ["stopped and removed ardia-agent-display.service", "route: agent-display; KDE Plasma on Wayland can't be driven yet; it needs the agent display, which ardia computer display on brings back"]);
  assert.ok(!fs.existsSync(path.join(b.root, "config", "systemd", "user", "ardia-agent-display.service")));
  assert.ok(!fs.existsSync(path.join(b.cli, "cua-driver", "agent-display")));
  assert.equal(await run(b, ["mcp"]), 1);
  assert.equal(b.io.errorCode, "agent_display_off");
  assert.deepEqual(lines(b.err), ["ardia computer: the agent display is off; run ardia computer display on (or ardia computer setup) to start it"]);
  assert.equal(await run(b, ["--version"]), 0);
});

test("display on needs sway and a user systemd, and says how to get them", async () => {
  const b = box();
  linuxTools.sway = path.join(b.root, "nowhere", "sway");
  assert.equal(await run(b, ["display", "on"]), 1);
  assert.equal(b.io.errorCode, "agent_display_unavailable");
  assert.deepEqual(lines(b.err), ["ardia computer: the agent display needs sway, which isn't installed here; install sway (sudo apt install sway), then run ardia computer display on"]);
  assert.ok(!b.log("systemctl").some((line) => !line.includes("show-environment")));
  linuxTools.sway = "sway";
  linuxTools.path = path.join(b.root, "empty");
  assert.equal(await run(b, ["display", "on"]), 1);
  assert.equal(b.io.errorCode, "agent_display_unavailable");
  linuxTools.path = path.join(b.root, "tools");
  process.env.FAKE_NO_USER_BUS = "1";
  assert.equal(await run(b, ["display", "on"]), 1);
  assert.equal(b.io.errorCode, "systemd_user_unavailable");
  assert.match(lines(b.err)[0] as string, /^ardia computer: the agent display runs as a systemd user service, and systemctl --user can't reach your user manager \(Failed to connect to bus: No medium found\)/);
  delete process.env.FAKE_NO_USER_BUS;
  linuxTools.systemctl = path.join(b.root, "nowhere", "systemctl");
  assert.equal(await run(b, ["display", "on"]), 1);
  assert.equal(b.io.errorCode, "systemd_user_unavailable");
});

test("display on with a size, status, a display that never comes up, and argument errors", async () => {
  const b = box();
  assert.equal(await run(b, ["display", "on", "--size", "1280x800"]), 0);
  assert.deepEqual(lines(b.out), [
    "started ardia-agent-display.service (headless sway, 1280x800, WAYLAND_DISPLAY=wayland-7)",
    "route: agent-display; chosen with ardia computer display on",
    `apps: start them on the agent display with its environment: env $(cat ${path.join(b.runtime, "ardia-agent-display.env")}) <app>`,
  ]);
  process.env.FAKE_LINGER = "no";
  assert.equal(await run(b, ["display", "status"]), 0);
  assert.deepEqual(lines(b.out), [
    "route: agent-display; chosen with ardia computer display on",
    "display: ardia-agent-display.service active (enabled)",
    "size: 1280x800",
    "sockets: WAYLAND_DISPLAY=wayland-7 DISPLAY=:7 SWAYSOCK=/run/sway-7.sock",
    `environment: ${path.join(b.runtime, "ardia-agent-display.env")}`,
    `config: ${path.join(b.cli, "cua-driver", "agent-display", "sway.conf")}`,
    `service: cua-driver not running on ${tools.socket}`,
    "advice: lingering is off, so the agent display stops when you log out; loginctl enable-linger $USER keeps it running",
  ]);
  fs.rmSync(path.join(b.root, "active"));
  fs.rmSync(path.join(b.runtime, "ardia-agent-display.env"));
  linuxTools.systemctl = path.join(b.root, "tools", "systemctl-mute");
  fs.writeFileSync(linuxTools.systemctl, `#!/bin/sh\n[ "$2" = show ] && { echo LoadState=loaded; echo ActiveState=activating; }\nexit 0\n`, { mode: 0o755 });
  displayTiming.startTimeoutMs = 200;
  assert.equal(await run(b, ["display", "on", "--size=1024x768"]), 1);
  assert.equal(b.io.errorCode, "agent_display_timeout");
  assert.deepEqual(lines(b.err), [`ardia computer: the agent display didn't come up within 1 s (no ${path.join(b.runtime, "ardia-agent-display.env")}); journalctl --user -u ardia-agent-display.service -n 20 says why`]);
  for (const [argv, message] of [
    [["display"], "the following arguments are required: on, off or status"],
    [["display", "up"], "argument {on,off,status}: invalid choice: 'up'"],
    [["display", "off", "--size", "1x1"], "unrecognized arguments: --size 1x1"],
    [["display", "on", "--size"], "argument --size: expected one argument"],
  ] as [string[], string][]) {
    assert.equal(await run(b, argv), 2);
    assert.equal(b.io.errorCode, "usage_error");
    assert.deepEqual(lines(b.err), ["usage: ardia computer display {on,off,status} [--size WIDTHxHEIGHT]", `ardia computer display: error: ${message}`]);
  }
  assert.equal(await run(b, ["display", "on", "--size", "huge"]), 2);
  assert.match(lines(b.err)[1] as string, /^ardia computer display: error: argument --size: --size takes WIDTHxHEIGHT/);
  assert.equal(await run(b, ["display", "--help"]), 0);
  assert.match(b.out.join(""), /^usage: ardia computer display \{on,off,status\}/);
});

test("display is Linux only, and unsupported platforms name what is supported", async () => {
  const b = box();
  tools.platform = "darwin-arm64";
  assert.equal(await run(b, ["display", "status"]), 1);
  assert.equal(b.io.errorCode, "unsupported_platform");
  assert.deepEqual(lines(b.err), ["ardia computer: display is Linux only: on macOS cua-driver drives the apps on your own desktop"]);
  tools.platform = "linux-arm64";
  for (const argv of [["setup"], ["display", "on"], ["call", "list_windows"]]) {
    assert.equal(await run(b, argv), 1);
    assert.deepEqual(lines(b.err), ["ardia computer: computer use through cua-driver needs macOS or Linux on x86_64 here"]);
    assert.equal(b.io.errorCode, "unsupported_platform");
  }
  assert.equal(await run(b, ["refresh"]), 0);
  assert.ok(!fs.existsSync(path.join(b.cli, "cua-driver")));
});

test("setup on GNOME 45-49 installs cua's helper and says to log out once; wlroots and X11 drive the desktop", async () => {
  const b = box();
  process.env.FAKE_SHOW_ENV = "WAYLAND_DISPLAY=wayland-0\nXDG_CURRENT_DESKTOP=ubuntu:GNOME\nXDG_SESSION_TYPE=wayland\n";
  process.env.FAKE_GNOME = "48.1";
  assert.equal(await run(b, ["setup"]), 0);
  assert.deepEqual(lines(b.out).slice(3), [
    "installing cua's GNOME helper (winrects@cua), which GNOME Shell needs to show cua-driver its windows:",
    "  Installed winrects@cua v10",
    "route: desktop; GNOME Shell 48.1 on Wayland, with cua's GNOME helper",
    "then: log out and back in once, so GNOME Shell loads the helper",
    "next: ardia computer call list_windows '{}'",
  ]);
  assert.equal(b.io.route, "gnome_helper");
  assert.equal(await run(b, ["list-tools"]), 0);
  assert.equal(b.log("driver").at(-1), "list-tools | WAYLAND_DISPLAY=wayland-0 DISPLAY= ENABLE=1");
  process.env.WAYLAND_DISPLAY = "wayland-2";
  process.env.XDG_CURRENT_DESKTOP = "Hyprland";
  assert.equal(await run(b, ["setup"]), 0);
  assert.equal(lines(b.out).at(-2), "route: desktop; hyprland on Wayland");
  delete process.env.WAYLAND_DISPLAY;
  process.env.DISPLAY = ":0";
  assert.equal(await run(b, ["setup"]), 0);
  assert.equal(lines(b.out).at(-2), "route: desktop; an X11 session (DISPLAY=:0)");
  assert.equal(await run(b, ["list-tools"]), 0);
  assert.equal(b.log("driver").at(-1), "list-tools | WAYLAND_DISPLAY= DISPLAY=:0 ENABLE=");
  assert.equal(b.io.route, "x11");
  assert.ok(!b.log("systemctl").some((line) => line.includes("enable")));
});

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
  assert.equal(checkLinuxDriver(), linuxBinary());
});

test("a running service is kept only when its binary and display environment are the route's", () => {
  const env = { WAYLAND_DISPLAY: "wayland-1", DISPLAY: ":2", CUA_DRIVER_RS_ENABLE_WAYLAND: "1", PATH: "/bin" };
  const running = (over: Record<string, string>, exe = "/nowhere/cua-driver") => ({ pid: 7, env: { ...env, PATH: "/usr/bin", ...over }, exe });
  assert.equal(daemonFits(running({}), "/nowhere/cua-driver", env), true);
  assert.equal(daemonFits(running({ WAYLAND_DISPLAY: "wayland-0" }), "/nowhere/cua-driver", env), false);
  assert.equal(daemonFits(running({ CUA_DRIVER_RS_ENABLE_WAYLAND: "" }), "/nowhere/cua-driver", env), false);
  assert.equal(daemonFits(running({}, "/nowhere/cua-driver (deleted)"), "/nowhere/cua-driver", env), false);
  assert.equal(daemonFits({ pid: 7, env: undefined, exe: undefined }, "/nowhere/cua-driver", env), undefined);
});

test("the route enum and the new error codes reach telemetry, and nothing else does", () => {
  for (const code of ["agent_display_unavailable", "agent_display_off", "agent_display_failed", "agent_display_timeout", "systemd_user_unavailable", "desktop_not_found", "gnome_helper_failed"]) {
    assert.ok(COMPUTER_ERROR_CODES.includes(code));
    assert.ok(TELEMETRY_ERROR_CODES.has(code));
  }
  const event = (route: Value) =>
    cleanEvent(new Map<string, Value>([["event", "cli_command"], ["uuid", "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b"], ["timestamp", "2026-11-30T00:00:00Z"], ["properties", new Map<string, Value>([["command", "computer"], ["computer_route", route]])]]))?.get("properties") as Map<string, Value>;
  for (const route of COMPUTER_ROUTES) assert.equal(event(route).get("computer_route"), route);
  assert.equal(event("wayland-0").has("computer_route"), false);
  assert.equal(event(true).has("computer_route"), false);
});

test("Linux keeps cua's LINUX.md and drops the macOS and Windows docs; macOS keeps MACOS.md", () => {
  box();
  assert.ok(keepsSkillFile("LINUX.md") && !keepsSkillFile("MACOS.md") && !keepsSkillFile("WINDOWS.md"));
  tools.platform = "darwin-arm64";
  assert.ok(!keepsSkillFile("LINUX.md") && keepsSkillFile("MACOS.md"));
  skillHost.platform = "linux";
  assert.ok(keepsCuaSkill("LINUX.md") && !keepsCuaSkill("MACOS.md") && !keepsCuaSkill("WINDOWS.md") && keepsCuaSkill("SKILL.md"));
  skillHost.platform = "macos";
  assert.ok(!keepsCuaSkill("LINUX.md") && keepsCuaSkill("MACOS.md") && !keepsCuaSkill("WINDOWS.md"));
});
