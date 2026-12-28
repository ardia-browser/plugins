import * as fs from "node:fs";
import * as path from "node:path";
import { sleep } from "../cdp/cancel.ts";
import { BrowseError } from "../daemon-errors.ts";
import { appCall, ControlRefused, MethodUnknown, WINDOWS_TIMEOUT } from "./apptabs.ts";
import type { Page } from "./page.ts";
import { record } from "./records.ts";
import type { State } from "./state.ts";
import { appTabOf } from "./tabtools.ts";

export const SET_INTERCEPTORS_METHOD = "tabs.setInterceptors";
export const GET_INTERCEPTORS_METHOD = "tabs.getInterceptors";
const HOLDING_PREFIX = "ardia-browse-download-";
const WAITING_FILE = ".ardia-waiting-policy.json";
const PREVIOUS_FILE = ".ardia-previous-policy.json";
const FIRST_POLL_SECONDS = 0.1;
const SLOWEST_POLL_SECONDS = 1;
const RESTORE_TRIES = 3;
const TAB_GONE = "no_window";
const NO_ANSWER = new Set(["timeout", "unreachable", "not_connected"]);

type Captured = { guid: string; path: string; name: string; state: string };
type Policy = Record<string, unknown>;

function captured(reply: unknown): Captured[] {
  const rows = record(reply)["downloads"];
  return (Array.isArray(rows) ? rows : []).map(record).map((row) => ({
    guid: String(row["guid"] ?? ""),
    path: String(row["path"] ?? ""),
    name: path.basename(String(row["filename"] || "download")),
    state: String(row["state"] ?? ""),
  }));
}

async function tabCall(state: State, method: string, params: Record<string, unknown>, timeout = WINDOWS_TIMEOUT): Promise<unknown> {
  try {
    return await appCall(state, method, params, timeout);
  } catch (error) {
    if (error instanceof MethodUnknown) return null;
    if (error instanceof ControlRefused) throw new BrowseError(`Couldn't follow this tab's downloads: ${error.message}`, null, error.code);
    throw error;
  }
}

async function restorePolicy(state: State, tab: string, downloads: Policy, holding: string): Promise<boolean> {
  for (let left = RESTORE_TRIES; left > 0; left -= 1) {
    try {
      await appCall(state, SET_INTERCEPTORS_METHOD, { tab, downloads }, WINDOWS_TIMEOUT, null);
      return true;
    } catch (error) {
      if (!(error instanceof ControlRefused)) throw error;
      if (!(await maySaveTo(state, tab, holding))) return true;
      if (!NO_ANSWER.has(error.code)) return false;
    }
  }
  return false;
}

async function maySaveTo(state: State, tab: string, holding: string): Promise<boolean> {
  try {
    const policy = tabPolicy(await appCall(state, GET_INTERCEPTORS_METHOD, { tab }, WINDOWS_TIMEOUT, null));
    return policy["mode"] === "redirect" && policy["directory"] === holding;
  } catch (error) {
    if (error instanceof ControlRefused) return error.code !== TAB_GONE;
    throw error;
  }
}

function tabPolicy(reply: unknown): Policy {
  return record(record(record(reply)["policy"])["downloads"]);
}

function readPolicy(file: string): { owner: unknown; policy: Policy } | null {
  try {
    const kept = record(JSON.parse(fs.readFileSync(file, "utf8")));
    return { owner: kept["owner"], policy: record(kept["policy"]) };
  } catch {
    return null;
  }
}

function running(owner: unknown): boolean {
  if (typeof owner !== "number") return false;
  try {
    process.kill(owner, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function abandonedPolicy(folder: string): Policy | null {
  const waiting = readPolicy(path.join(folder, WAITING_FILE));
  if (waiting !== null && running(waiting.owner)) {
    throw new BrowseError("Another command is already waiting for a download in this tab; wait for it, or use a new tab", null, "download_busy");
  }
  return (waiting ?? readPolicy(path.join(folder, PREVIOUS_FILE)))?.policy ?? null;
}

function removeUnused(folder: string): boolean {
  for (const name of [WAITING_FILE, PREVIOUS_FILE]) fs.rmSync(path.join(folder, name), { force: true });
  try {
    fs.rmdirSync(folder);
    return true;
  } catch (error) {
    const code = String((error as NodeJS.ErrnoException).code);
    if (code !== "ENOTEMPTY" && code !== "ENOENT") throw error;
    return code === "ENOENT";
  }
}

function markAbandoned(folder: string): void {
  try {
    fs.renameSync(path.join(folder, WAITING_FILE), path.join(folder, PREVIOUS_FILE));
  } catch {
    return;
  }
}

export async function saveTabDownload(
  state: State,
  page: Page,
  trigger: (() => Promise<void>) | null,
  destination: string | null,
  folder: string,
  timeout: number,
): Promise<{ guid: string; target: string } | null> {
  const tab = await appTabOf(state, page);
  if (tab === null) return null;
  const before = await tabCall(state, GET_INTERCEPTORS_METHOD, { tab });
  if (before === null) return null;
  const known = new Set(captured(before).map((download) => download.guid));
  const current = tabPolicy(before);
  const directory = String(current["directory"] ?? "");
  const ours = current["mode"] === "redirect" && path.basename(directory).startsWith(HOLDING_PREFIX);
  const abandoned = ours ? abandonedPolicy(directory) : null;
  const own = current["mode"] === "redirect" ? current : { mode: current["mode"] ?? "off" };
  const previous = abandoned ?? (ours && !fs.existsSync(directory) ? { mode: "record" } : own);
  fs.mkdirSync(folder, { recursive: true });
  const holding = fs.mkdtempSync(path.join(fs.realpathSync(folder), HOLDING_PREFIX));
  fs.writeFileSync(path.join(holding, WAITING_FILE), JSON.stringify({ owner: process.pid, policy: previous }));
  let redirected = true;
  let restored = true;
  let unfinished = false;
  try {
    const set = await tabCall(state, SET_INTERCEPTORS_METHOD, { tab, downloads: { mode: "redirect", directory: holding } });
    if (set === null) {
      redirected = false;
      return null;
    }
    if (abandoned !== null) removeUnused(directory);
    for (const download of captured(set)) if (path.dirname(download.path) !== holding) known.add(download.guid);
    if (trigger !== null) await trigger();
    const saved = await finishedDownload(state, tab, known, holding, timeout, () => {
      unfinished = true;
    });
    const target = destination ?? path.join(folder, saved.name);
    fs.renameSync(saved.path, target);
    return { guid: saved.guid, target };
  } finally {
    if (redirected) restored = await restorePolicy(state, tab, previous, holding);
    if (restored && unfinished) fs.rmSync(path.join(holding, WAITING_FILE), { force: true });
    else if (restored) {
      if (!removeUnused(holding)) state.addNotice(`This tab downloaded more than one file; the others are in ${holding}`);
    } else {
      state.addNotice(`Couldn't confirm that this tab saves downloads where it did before; its next ones may go to ${holding}. The next download or wait --download in this tab tries again.`);
      markAbandoned(holding);
    }
  }
}

async function finishedDownload(state: State, tab: string, known: ReadonlySet<string>, holding: string, timeout: number, onUnfinished: () => void): Promise<Captured> {
  const deadline = performance.now() + timeout * 1000;
  const left = () => Math.max(0, (deadline - performance.now()) / 1000);
  let pause = FIRST_POLL_SECONDS;
  for (;;) {
    const download = captured(await tabCall(state, GET_INTERCEPTORS_METHOD, { tab }, Math.min(WINDOWS_TIMEOUT, left() + 0.5))).find(
      (row) => !known.has(row.guid) && (row.path === "" ? row.state !== "complete" : path.dirname(row.path) === holding),
    );
    if (download?.state === "complete") return download;
    if (download?.state === "cancelled" || download?.state === "interrupted") {
      state.reportedDownload(download.guid);
      throw new BrowseError(download.state === "cancelled" ? "The download was canceled" : "The download failed before it finished");
    }
    if (left() === 0) {
      if (download !== undefined) onUnfinished();
      const partial = download === undefined ? "" : `; ${download.name} is still downloading to ${holding}`;
      throw new BrowseError(`No download finished in ${timeout}s${partial}`, null, "timeout");
    }
    await sleep(Math.min(pause, left()));
    pause = Math.min(pause * 1.5, SLOWEST_POLL_SECONDS);
  }
}
