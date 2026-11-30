import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { home, join } from "../paths.ts";
import { RunCancelled, RunTimedOut } from "../proc/group.ts";
import { APP_NAME, cuaHome, driverEnv, host, runTool, tools } from "./driver.ts";
import { type Grants, grantsOf } from "./codes.ts";

const CONNECT_TIMEOUT_MS = 500;
const POLL_MS = 100;
const OPEN_TIMEOUT_S = 30;
const STATUS_TIMEOUT_S = 10;

export const daemonTiming = { startTimeoutMs: 15_000 };

export class DaemonFailure extends Error {
  constructor(
    message: string,
    readonly code: "daemon_start_failed" | "daemon_timeout",
  ) {
    super(message);
  }
}

export class Stopped extends Error {}

function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function defaultSocket(): string {
  if (tools.socket !== undefined) return tools.socket;
  if (host() === "linux") return join(home(), ".cache", "cua-driver", "cua-driver.sock");
  return join(home(), "Library", "Caches", "cua-driver", "cua-driver.sock");
}

export function explicitSocket(argv: readonly string[]): boolean {
  return argv.some((word) => word === "--socket" || word.startsWith("--socket="));
}

export function daemonListening(socket: string = defaultSocket()): Promise<boolean> {
  return new Promise((resolve) => {
    const connection = createConnection({ path: socket });
    const done = (up: boolean) => {
      clearTimeout(timer);
      connection.removeAllListeners();
      connection.on("error", () => {});
      connection.destroy();
      resolve(up);
    };
    const timer = setTimeout(() => done(false), CONNECT_TIMEOUT_MS);
    connection.once("connect", () => done(true));
    connection.once("error", () => done(false));
  });
}

function firstLine(text: string): string {
  return text.split("\n").map((line) => line.trim()).find((line) => line !== "") ?? "";
}

export async function startDaemon(app: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Stopped();
  const argv = [tools.open, "-g", "-a", app, "--args", "serve"];
  let opened;
  try {
    opened = await runTool(argv, OPEN_TIMEOUT_S, undefined, signal);
  } catch (error) {
    if (error instanceof RunCancelled) throw new Stopped();
    if (error instanceof RunTimedOut) throw new DaemonFailure(`macOS didn't open ${APP_NAME} within ${OPEN_TIMEOUT_S} s`, "daemon_timeout");
    throw new DaemonFailure(`couldn't ask macOS to open ${APP_NAME}`, "daemon_start_failed");
  }
  if (opened.code !== 0) {
    const why = firstLine(opened.stderr || opened.stdout);
    throw new DaemonFailure(`macOS couldn't open ${app}${why === "" ? ` (open exit ${opened.code})` : `: ${why}`}`, "daemon_start_failed");
  }
  const deadline = performance.now() + daemonTiming.startTimeoutMs;
  while (performance.now() < deadline) {
    if (signal?.aborted) throw new Stopped();
    if (await daemonListening()) return;
    await pause(POLL_MS, signal);
  }
  if (signal?.aborted) throw new Stopped();
  throw new DaemonFailure(`Cua Driver's background service didn't start within ${Math.ceil(daemonTiming.startTimeoutMs / 1000)} s`, "daemon_timeout");
}

export function daemonLog(): string {
  return join(cuaHome(), "daemon.log");
}

function lastLogLine(path: string): string {
  try {
    const lines = readFileSync(path, "utf8").split("\n").map((line) => line.trim()).filter((line) => line !== "");
    return lines[lines.length - 1] ?? "";
  } catch {
    return "";
  }
}

export async function startLinuxDaemon(binary: string, env: Record<string, string>, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Stopped();
  const log = daemonLog();
  mkdirSync(dirname(log), { recursive: true });
  mkdirSync(dirname(defaultSocket()), { recursive: true });
  const fd = openSync(log, "a", 0o600);
  let exited: number | null | undefined;
  let failed: Error | undefined;
  try {
    const child = spawn(binary, ["serve", "--socket", defaultSocket()], { detached: true, stdio: ["ignore", fd, fd], env });
    child.on("error", (error) => (failed = error));
    child.on("exit", (code, killed) => (exited = code ?? (killed === null ? 1 : -1)));
    child.unref();
  } finally {
    closeSync(fd);
  }
  const deadline = performance.now() + daemonTiming.startTimeoutMs;
  while (performance.now() < deadline) {
    if (signal?.aborted) throw new Stopped();
    if (failed !== undefined) throw new DaemonFailure(`couldn't start ${binary} serve: ${failed.message}`, "daemon_start_failed");
    if (await daemonListening()) return;
    if (exited !== undefined) {
      const why = lastLogLine(log);
      throw new DaemonFailure(`cua-driver serve exited (${exited})${why === "" ? "" : `: ${why}`}`, "daemon_start_failed");
    }
    await pause(POLL_MS, signal);
  }
  if (signal?.aborted) throw new Stopped();
  throw new DaemonFailure(`Cua Driver's background service didn't start within ${Math.ceil(daemonTiming.startTimeoutMs / 1000)} s (its log: ${log})`, "daemon_timeout");
}

export const DAEMON_ENV_KEYS = ["WAYLAND_DISPLAY", "DISPLAY", "CUA_DRIVER_RS_ENABLE_WAYLAND", "SWAYSOCK"];

export type RunningDaemon = { pid: number; env: Record<string, string> | undefined; exe: string | undefined };

export function runningDaemon(): RunningDaemon | undefined {
  let pid: number;
  try {
    pid = Number.parseInt(readFileSync(join(dirname(defaultSocket()), "cua-driver.pid"), "utf8").trim(), 10);
  } catch {
    return undefined;
  }
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  let env: Record<string, string> | undefined;
  try {
    env = {};
    for (const entry of readFileSync(`/proc/${pid}/environ`, "latin1").split("\0")) {
      const at = entry.indexOf("=");
      if (at > 0) env[entry.slice(0, at)] = entry.slice(at + 1);
    }
  } catch {
    env = undefined;
  }
  let exe: string | undefined;
  try {
    exe = readlinkSync(`/proc/${pid}/exe`);
  } catch {
    exe = undefined;
  }
  return { pid, env, exe };
}

function realOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function daemonFits(running: RunningDaemon, binary: string, env: Record<string, string>): boolean | undefined {
  if (running.env === undefined) return undefined;
  if (running.exe !== undefined && running.exe !== realOr(binary)) return false;
  return DAEMON_ENV_KEYS.every((key) => (running.env as Record<string, string>)[key] === env[key]);
}

export async function stopDaemon(binary: string, env: Record<string, string>): Promise<boolean> {
  try {
    await runTool([binary, "stop", "--socket", defaultSocket()], STATUS_TIMEOUT_S, env);
  } catch {
    return false;
  }
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    if (!(await daemonListening())) return true;
    await pause(POLL_MS, undefined);
  }
  return false;
}

export type GrantReport = { running: false } | { running: true; grants: Grants } | undefined;

export async function readGrants(binary: string, signal?: AbortSignal, env: Record<string, string> = driverEnv()): Promise<GrantReport> {
  let result;
  try {
    result = await runTool([binary, "permissions", "status", "--json"], STATUS_TIMEOUT_S, env, signal);
  } catch (error) {
    if (error instanceof RunCancelled) throw new Stopped();
    return undefined;
  }
  if (result.code !== 0) return undefined;
  let payload: unknown;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    return undefined;
  }
  const report = grantsOf(payload);
  if (report === undefined) return undefined;
  return report.running && report.grants !== undefined ? { running: true, grants: report.grants } : { running: false };
}
