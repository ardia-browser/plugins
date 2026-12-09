import fs from "node:fs";
import { neutralize, stripLoneSurrogates } from "../untrusted.ts";
import path from "node:path";
import { isSpace, strip } from "../../py.ts";
import { groupThousands } from "../../pylib/format.ts";
import { pyLen, splitlines } from "../../pylib/str.ts";
import { shlexSplit } from "../../pylib/shlex.ts";
import { codeLine } from "./batch-line.ts";
import { opaqueSlot } from "../opaque.ts";
import { redact, redactJson } from "../../redact.ts";
import { BrowseError, ConnectionLost, OutcomeUnknown, StaleRef, SUPERSEDED, Usage } from "../daemon-errors.ts";
import type { JsonObject } from "../../json.ts";
import { cappedCutAt, OUTPUT_CAP, pyValue, type ReadDelta, Result } from "../daemon/render.ts";
import { AS_TEXT, content, savedBodyLine, TAKES_OUT } from "../outfile.ts";
import { add, failedStep, flag } from "../metrics.ts";
import { wellFormed, writeAllFd } from "../paths.ts";
import { Ctx } from "./ctx.ts";
import { ALIASES, asksHelp, dispatch, hooks, register } from "./index.ts";
import { isSelectorFlag, parse } from "./parse.ts";
import { FIND_FLAGS, findArguments, guessedFind } from "./find.ts";
import { WITHIN_FLAG as WITHIN_OPT } from "./find-act.ts";
import { MASKED, SENSITIVE_NAME } from "../snapshot/mask.ts";
import { isSecret } from "../state/secrets.ts";
import { inferredCode, remedyFor, remedyLine, tagged } from "../remedies.ts";
import { restoreSeen, type Seen, snapshotSeen } from "../snapshot/fresh.ts";
import { commitShown } from "../snapshot/since.ts";
import { attach, beginBatch, endBatch, flushBatch, hasPendingReaction, reactionWaits, settleReaction } from "../changes/observe.ts";
import type { Report } from "../changes/report.ts";
import { parseRef, type Ref } from "../state/refs.ts";
import { activeTarget, type State, targetScope } from "../state/state.ts";
import { openDialog } from "../changes/dialogs.ts";
import { mayRetry, noteReadRetry } from "../act/retry.ts";
import { ALIASES as READ_ALIASES, flags as readFlags } from "../read/args.ts";
import { scrolls as readScrolls } from "../read/scroll.ts";
import { applyReadDelta, textArgs } from "./read-page.ts";
import { parseReadUrls } from "./read-urls.ts";
import { wantsShow } from "./core.ts";
import { cmdTab } from "./tabs.ts";

export const BATCH_DEFAULT_CAP = OUTPUT_CAP;
const NESTED_BATCH = "batch can't run inside batch";
const CLOSE_INSIDE = "close ends this session, so in a batch it only runs as the last line; to close this session's tab and go on, use `tab close`";
const VALUE_FLAGS = ["--cdp", "--data-dir", "--enable", "--expect-loader", "--idle-timeout", "--init-script", "--max-output", "--namespace", "--port", "--screenshot-dir", "--screenshot-format", "--screenshot-quality", "--session", "--ws"];
const BOOL_FLAGS = ["--annotate", "--capture-console", "--content-boundaries", "--debug", "--full", "--humanize", "--json", "--no-auto-dialog", "--no-changes", "--no-content-boundaries", "--no-humanize", "--no-pin-tab", "--no-text", "--pin-tab", "--show"];
const LAUNCH_ONLY = [
  "--action-policy", "--allow-file-access", "--allowed-domains", "--args", "--auto-connect", "--ca-cert", "--config", "--confirm-actions", "--confirm-interactive", "--engine",
  "--executable-path", "--extension", "--headed", "--hide-scrollbars", "--ignore-https-errors", "--model", "--no-ca-cert", "--profile", "--provider", "--proxy", "--proxy-bypass",
  "--quiet", "--restore", "--restore-check-fn", "--restore-check-text", "--restore-check-url", "--restore-save", "--session-name", "--state", "--user-agent", "--verbose", "--webgpu",
  "-p", "-q", "-v",
];
const LAUNCH_HINTS: Readonly<Record<string, string>> = {
  "--color-scheme": "run `ardia browse set media dark|light` instead",
  "--download-path": "pass the path to `ardia browse download <sel> <path>` instead",
  "--headers": "run `ardia browse set headers <json>` instead",
};
const COMMAND_OWNS: Readonly<Record<string, readonly string[]>> = { cdp: ["--session"], diff: ["--full"], screenshot: ["--annotate", "--full"], stream: ["--port"] };
const COMMAND_LAUNCH_NAMES: Readonly<Record<string, readonly string[]>> = { wait: ["--state"], "fill-otp": ["--profile"], open: ["--profile"], tab: ["--profile"] };
const WAIT_VALUE_FLAGS = new Set(["--regex", "--flags", "--text", "-t", "--fn", "-f", "--url", "-u", "--load", "-l", "--state"]);
const LINE_OPTIONS: Readonly<Record<string, string>> = {
  full: "full", max_output: "max_output", no_changes: "no_changes", no_text: "no_text", humanize: "humanize", show: "show", annotate: "annotate", capture_console: "capture_console",
};
const VALUE_ONLY_LINE = /^~ .*\(was .*\)$|^~ option .*\(was (\[selected\]|plain)\)$/u;
const NOTHING_ELSE = "→ Nothing else on the page changed yet.";
const COMPACTED_COMMANDS = new Set(["fill", "select", "check", "uncheck", "type"]);
const PARALLEL_SAFE_COMMANDS = new Set(["get", "is", "query", "read", "read-urls"]);
const BATCH_PARALLEL_LIMIT = 6;
const HELD_FLAGS = new Set(["--no-humanize"]);
const PARTLY_FAILED = "\n(this report also holds what the failed line after it did before it failed)";
export const DIALOG_BAIL = "not run: a JavaScript dialog is open and --bail stops here; answer it with `dialog accept` or `dialog dismiss`";
const PLAIN_WORD = /^[\p{L}\p{N}_@#.:/=+,-]+$/u;

function truthy(value: string): boolean {
  return !["", "0", "false", "no", "off"].includes(strip(value, isSpace).toLowerCase());
}

function keyOf(name: string): string {
  return name.replace(/^-+/u, "").replaceAll("-", "_");
}

export function splitGlobals(argv: readonly string[]): [Map<string, unknown>, string[]] {
  const found = new Map<string, unknown>();
  const rest: string[] = [];
  let command: string | null = null;
  let index = 0;
  while (index < argv.length) {
    const token = argv[index] as string;
    index += 1;
    if (token === "--") {
      rest.push(token, ...argv.slice(index));
      break;
    }
    const split = token.startsWith("--") && token.includes("=");
    const name = split ? token.slice(0, token.indexOf("=")) : token;
    if (command === "wait" && !split && WAIT_VALUE_FLAGS.has(name) && index < argv.length) {
      rest.push(token, argv[index] as string);
      index += 1;
      continue;
    }
    let inline: string | null = split ? token.slice(token.indexOf("=") + 1) : null;
    const owned = (COMMAND_OWNS[command ?? ""] ?? []).includes(name);
    if (VALUE_FLAGS.includes(name) && !owned) {
      if (inline === null) {
        if (index >= argv.length) throw new Usage(`${name} needs a value`);
        inline = argv[index] as string;
        index += 1;
      }
      const key = keyOf(name);
      if (name === "--enable") found.set(key, [...((found.get(key) as string[] | undefined) ?? []), ...inline.split(",")]);
      else if (name === "--init-script") found.set(key, [...((found.get(key) as string[] | undefined) ?? []), inline]);
      else found.set(key, inline);
      continue;
    }
    if (BOOL_FLAGS.includes(name) && !owned) {
      found.set(keyOf(name), inline === null ? true : truthy(inline));
      continue;
    }
    if (command !== null && COMMAND_LAUNCH_NAMES[command]?.includes(name)) {
      rest.push(token);
      continue;
    }
    const hint = LAUNCH_HINTS[name];
    if (hint !== undefined) throw new Usage(`${name} is a launch option agent-browser applies when it starts its own browser; ${hint}`);
    if (LAUNCH_ONLY.includes(name)) throw new Usage(`${name} doesn't apply to Ardia: ardia browse drives the browser you're running, so launch options have no effect`);
    if (command === null && !token.startsWith("-")) command = ALIASES[token] ?? token;
    rest.push(token);
  }
  return [found, rest];
}

export function batchLineOptions(item: readonly string[]): [string[], Record<string, unknown>] {
  const [found, rest] = splitGlobals(item);
  const unusable = [...found.keys()]
    .filter((key) => !Object.hasOwn(LINE_OPTIONS, key) && key !== "no_humanize" && key !== "json")
    .map((key) => `--${key.replaceAll("_", "-")}`)
    .sort();
  if (unusable.length > 0) throw new Usage(`${unusable.join(", ")} applies to the whole session, so it goes on the \`batch\` command, not a line inside it`);
  const line: Record<string, unknown> = {};
  for (const [key, value] of found) if (Object.hasOwn(LINE_OPTIONS, key)) line[LINE_OPTIONS[key] as string] = value;
  if (found.get("no_humanize")) line["humanize"] = false;
  if (line["max_output"] !== undefined && line["max_output"] !== null) {
    const text = strip(String(line["max_output"]), isSpace).replaceAll("_", "");
    if (!/^[+-]?[0-9]+$/u.test(text)) throw new Usage(`--max-output takes a number of characters, not ${String(line["max_output"])}`);
    line["max_output"] = Number(text);
  }
  return [rest, line];
}

function checkedOut(target: string): string {
  if (!target || target.startsWith("-")) throw new Usage("--out takes a file path, like --out data.json");
  return target;
}

export function takeOut(argv: string[], command: string): [string[], string | null] {
  const name = ALIASES[command] ?? command;
  const at = argv.findIndex((token) => (ALIASES[token] ?? token) === name);
  if (!TAKES_OUT.includes(name) || at < 0) return [argv, null];
  for (let index = at + 1; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (token === "--") break;
    if (token.startsWith("--out=")) return [[...argv.slice(0, index), ...argv.slice(index + 1)], checkedOut(token.slice(token.indexOf("=") + 1))];
    if (token === "--out") {
      if (index + 1 >= argv.length) throw new Usage(`--out takes a file path: ${command} … --out data.json`);
      return [[...argv.slice(0, index), ...argv.slice(index + 2)], checkedOut(argv[index + 1] as string)];
    }
  }
  return [argv, null];
}

export function saveText(given: string, text: string | Uint8Array): string {
  const target = given.startsWith("~/") ? path.join(process.env["HOME"] ?? "~", given.slice(2)) : given;
  let isDir = false;
  try {
    isDir = fs.statSync(target).isDirectory();
  } catch {}
  if (isDir) throw new Usage(`--out ${given} is a folder; give a file path, like ${path.join(given, "data.json")}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${Date.now()}.part`);
  try {
    const fd = fs.openSync(temporary, "wx", 0o666);
    try {
      const scrub = target.toLowerCase().endsWith(".json") ? redactJson : redact;
      writeAllFd(fd, typeof text === "string" ? Buffer.from(wellFormed(neutralize(scrub(stripLoneSurrogates(text)))), "utf8") : text);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.chmodSync(temporary, fs.statSync(target).mode & 0o777);
    } catch {}
    fs.renameSync(temporary, target);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  return target;
}

function writeFailure(error: unknown): string {
  if (error instanceof Usage) return error.message;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const reasons: Record<string, string> = {
    EACCES: "Permission denied",
    EPERM: "Operation not permitted",
    ENOENT: "No such file or directory",
    ENOTDIR: "Not a directory",
    EROFS: "Read-only file system",
    ENOSPC: "No space left on device",
    EISDIR: "Is a directory",
  };
  return (code && reasons[code]) || (error instanceof Error ? error.message : String(error));
}

function saveBatchBody(ctx: Ctx, target: string, body: Uint8Array, data: JsonObject): [string, boolean] {
  let saved: string;
  try {
    saved = saveText(ctx.path(target), body);
  } catch (error) {
    if (!(error instanceof Usage) && !(error instanceof Error && "code" in error)) throw error;
    return [`✗ Couldn't write ${target}: ${writeFailure(error)}`, false];
  }
  flag("saved_to_file", true);
  flag("batch_line_saved", true);
  flag("read_binary_saved", true);
  return [savedBodyLine(saved, body, data).trimEnd(), true];
}

function saveBatchLine(ctx: Ctx, name: string, result: Result, target: string): [string, boolean] {
  if (name === "read" && result.body) {
    const data = pyValue(result.data ?? {});
    return saveBatchBody(ctx, target, result.body, data instanceof Map ? data : new Map());
  }
  let text = result.text ?? "";
  let summary = "its text";
  if (name === "snapshot") {
    const data = pyValue(result.data ?? {});
    const tree = data instanceof Map && data.has("diff") ? data.get("snapshot") : null;
    if (typeof tree === "string") text = tree;
  } else if (!AS_TEXT.includes(name)) {
    const data = pyValue(result.data ?? {});
    [text, summary] = content(name === "repl" ? "script" : name, data instanceof Map ? data : new Map(), target);
  }
  if (!strip(text, isSpace)) return [`✗ ${name} returned nothing to save, so ${target} wasn't written`, false];
  let saved: string;
  try {
    saved = saveText(ctx.path(target), text);
  } catch (error) {
    if (!(error instanceof Usage) && !(error instanceof Error && "code" in error)) throw error;
    return [`✗ Couldn't write ${target}: ${writeFailure(error)}\n${result.text ?? ""}`, false];
  }
  flag("saved_to_file", true);
  flag("batch_line_saved", true);
  return [`✓ Saved to ${saved} (${groupThousands(String(pyLen(text)))} characters): ${summary}`, true];
}

type Outcome = { command: unknown; success: boolean; result: unknown; error: string | null; code?: string | null; text?: string | null; remedy?: string; healed?: string[]; matches?: string[] };

const MAX_HEALS = 4;
const NOT_FOLLOWED = "it wasn't the only one with its role and name, or the new one is in another frame, dialog or container, so check it before using it";
export const ACTION_NOT_FOLLOWED = "an action isn't replayed on a redrawn element for you, since a lookalike may be a different control; check it's the one you meant and run the action again with the new ref";
const actionsNotFollowed = new WeakSet<StaleRef>();

export const FOLLOWS_REDRAWN_REFS: ReadonlySet<string> = new Set(["get", "is", "text", "styles", "read", "query", "snapshot"]);

export function followsRedrawnRefs(command: readonly string[]): boolean {
  const name = command.length > 0 ? (ALIASES[command[0] as string] ?? (command[0] as string)) : "";
  return FOLLOWS_REDRAWN_REFS.has(name);
}

export function refuseRedrawnAction(command: readonly string[], error: unknown): void {
  if (!(error instanceof StaleRef) || error.successor === null || followsRedrawnRefs(command)) return;
  error.matches = [error.successor];
  error.successor = null;
  actionsNotFollowed.add(error);
}

export function actionNotFollowed(error: unknown): boolean {
  return error instanceof StaleRef && actionsNotFollowed.has(error);
}
const SELECTOR_PREFIX = "--selector=";
const SELECTOR_FLAGS = new Set(["-s", "--selector"]);
const WITHIN_PREFIX = "--within=";
const WITHIN_FLAG = "--within";
const WITHIN_COMMANDS = new Set([
  "click", "dblclick", "hover", "focus", "fill", "type", "check", "uncheck", "select", "find", "fill-otp", "edit-cell",
]);
export const VALUE_FLAGS_TAKEN: ReadonlySet<string> = new Set([
  "--baseline", "--block", "--body", "--button", "--capability", "--categories", "--column", "--commit", "--concurrency", "--condition", "--content", "--content-type", "--count",
  "--credential-provider", "--curl", "--delay", "--depth", "--description", "--domain", "--duration", "--enable", "--eval", "--expires", "--field",
  "--fields", "--file", "--filter", "--fixture", "--flags", "--fn", "--format", "--from", "--headers", "--idle", "--index", "--init-script", "--item", "--kind", "--label", "--limit",
  "--links", "--llms", "--load", "--match", "--max-chars", "--method", "--name", "--nth", "--origin", "--out", "--output", "--param", "--params",
  "--password", "--password-selector", "--patch", "--path", "--payload", "--port", "--position", "--prefix", "--profile", "--property", "--regex", "--region", "--resource-type", "--role",
  "--save", "--scale", "--scope", "--screenshot-dir", "--screenshot-format", "--screenshot-quality", "--session", "--since", "--site", "--state", "--status", "--step",   "--submit-selector", "--tags", "--target", "--text", "--threshold", "--timeout", "--to", "--trace", "--type", "--url", "--username",
  "--username-selector", "--wait-until", "--where", "--with-screenshot", "--within",
]);
export const SHORT_VALUE_FLAGS: Readonly<Record<string, readonly string[]>> = {
  snapshot: ["-d"],
  diff: ["-b", "-d", "-o", "-t"],
  wait: ["-t", "-u", "-l", "-f"],
  script: ["-c", "-e", "-f"],
  repl: ["-c", "-e", "-f"],
};

function takesValue(command: string, word: string): boolean {
  return VALUE_FLAGS_TAKEN.has(word) || (SHORT_VALUE_FLAGS[command] ?? []).includes(word);
}

const SELECTOR_AT: Readonly<Record<string, readonly number[]>> = {
  click: [0], dblclick: [0], hover: [0], focus: [0], fill: [0], type: [0], check: [0], uncheck: [0], select: [0], drag: [0, 1], upload: [0],
  download: [0], scrollintoview: [0], wait: [0], highlight: [0], screenshot: [0], styles: [0], frame: [0], "edit-cell": [0], get: [1], is: [1],
};

function refForms(stale: string, fresh: string): [string, string][] {
  return [[`@${stale}`, `@${fresh}`], [`ref=${stale}`, `ref=${fresh}`], [`[ref=${stale}]`, `[ref=${fresh}]`], [stale, fresh]];
}

function fillRebound(command: readonly string[], swapped: (word: string) => string | null): string[] | null {
  let selector: { index: number; inline: boolean } | null = null;
  const withinFlags: { index: number; inline: boolean }[] = [];
  let seenNonDash = false;
  let posCount = 0;
  for (let index = 1; index < command.length; index += 1) {
    const word = command[index] as string;
    if (word === "--") {
      if (posCount === 0 && index + 1 < command.length) selector = { index: index + 1, inline: false };
      break;
    }
    if (posCount === 1) {
      posCount += 1;
      continue;
    }
    if (posCount === 0 && !seenNonDash && SELECTOR_FLAGS.has(word)) {
      const next = command[index + 1];
      if (next !== undefined && next !== "--") selector = { index: index + 1, inline: false };
      seenNonDash = true;
      posCount = 1;
      index += 1;
      continue;
    }
    if (posCount === 0 && !seenNonDash && word.startsWith(SELECTOR_PREFIX)) {
      selector = { index, inline: true };
      seenNonDash = true;
      posCount = 1;
      continue;
    }
    if (word === WITHIN_FLAG) {
      const next = command[index + 1];
      if (next !== undefined && next !== "--") withinFlags.push({ index: index + 1, inline: false });
      if (next !== undefined && !next.startsWith("-")) seenNonDash = true;
      index += 1;
      continue;
    }
    if (word.startsWith(WITHIN_PREFIX)) {
      withinFlags.push({ index, inline: true });
      continue;
    }
    if (word.startsWith("-") && word.length > 1) continue;
    seenNonDash = true;
    if (posCount === 0) selector = { index, inline: false };
    posCount += 1;
  }
  const out = [...command];
  let changed = false;
  for (const within of withinFlags) {
    const raw = within.inline ? (out[within.index] as string).slice(WITHIN_PREFIX.length) : (out[within.index] as string);
    const value = swapped(raw);
    if (value === null) continue;
    out[within.index] = within.inline ? `${WITHIN_PREFIX}${value}` : value;
    changed = true;
  }
  if (selector !== null) {
    const raw = selector.inline ? (out[selector.index] as string).slice(SELECTOR_PREFIX.length) : (out[selector.index] as string);
    const value = swapped(raw);
    if (value !== null) {
      out[selector.index] = selector.inline ? `${SELECTOR_PREFIX}${value}` : value;
      changed = true;
    }
  }
  return changed ? out : null;
}

export function rebound(command: readonly string[], stale: string, fresh: string): string[] | null {
  const name = command.length > 0 ? (ALIASES[command[0] as string] ?? (command[0] as string)) : "";
  const forms = refForms(stale, fresh);
  const swapped = (word: string): string | null => forms.find(([from]) => from === word)?.[1] ?? null;
  if (name === "fill") return fillRebound(command, swapped);
  const positions = new Set(SELECTOR_AT[name] ?? []);
  const positionals: number[] = [];
  let lastFlag: { index: number; inline: boolean } | null = null;
  const withinFlags: { index: number; inline: boolean }[] = [];
  for (let index = 1; index < command.length; index += 1) {
    const word = command[index] as string;
    if (word === "--") {
      for (let rest = index + 1; rest < command.length; rest += 1) positionals.push(rest);
      break;
    }
    if (opaqueSlot(name, positionals.map((at) => command[at] as string))) {
      positionals.push(index);
      continue;
    }
    if (SELECTOR_FLAGS.has(word)) {
      const next = command[index + 1];
      if (next !== undefined && next !== "--") lastFlag = { index: index + 1, inline: false };
      index += 1;
      continue;
    }
    if (word.startsWith(SELECTOR_PREFIX)) {
      lastFlag = { index, inline: true };
      continue;
    }
    if (WITHIN_COMMANDS.has(name) && word === WITHIN_FLAG) {
      const next = command[index + 1];
      if (next !== undefined && next !== "--") withinFlags.push({ index: index + 1, inline: false });
      index += 1;
      continue;
    }
    if (WITHIN_COMMANDS.has(name) && word.startsWith(WITHIN_PREFIX)) {
      withinFlags.push({ index, inline: true });
      continue;
    }
    if (takesValue(name, word)) {
      index += 1;
      continue;
    }
    if (word.startsWith("-") && word.length > 1) continue;
    positionals.push(index);
  }
  const out = [...command];
  let changed = false;
  for (const within of withinFlags) {
    const raw = within.inline ? (out[within.index] as string).slice(WITHIN_PREFIX.length) : (out[within.index] as string);
    const value = swapped(raw);
    if (value === null) continue;
    out[within.index] = within.inline ? `${WITHIN_PREFIX}${value}` : value;
    changed = true;
  }
  if (lastFlag !== null) {
    const raw = lastFlag.inline ? (out[lastFlag.index] as string).slice(SELECTOR_PREFIX.length) : (out[lastFlag.index] as string);
    const value = swapped(raw);
    if (value !== null) {
      out[lastFlag.index] = lastFlag.inline ? `${SELECTOR_PREFIX}${value}` : value;
      changed = true;
    }
    return changed ? out : null;
  }
  if (name === "press" && positionals.length >= 2) positions.add(0);
  for (const slot of positions) {
    const index = positionals[slot];
    if (index === undefined) continue;
    const value = swapped(out[index] as string);
    if (value === null) continue;
    out[index] = value;
    changed = true;
  }
  return changed ? out : null;
}

function staleMatches(state: State, error: StaleRef): string {
  const listed = error.matches.map((id) => {
    const ref = state.refs.get(id);
    return ref === undefined ? `[ref=${id}]` : `${ref.role}${ref.name ? ` "${ref.name}"` : ""} [ref=${id}]`;
  });
  if (error.ambiguous) return `→ ${listed.length} match it now, so nothing was picked: ${listed.join(", ")}`;
  if (actionsNotFollowed.has(error)) return `→ not followed for you: ${ACTION_NOT_FOLLOWED}; on the page now: ${listed.join(", ")}`;
  if (error.text.includes(" is now @")) return `→ not followed for you: ${NOT_FOLLOWED}; on the page now: ${listed.join(", ")}`;
  return `→ on the page now: ${listed.join(", ")}`;
}

const NAV_HEAL_COMMANDS = new Set(["get", "is"]);
const NAV_HEAL_RISKY = /\b(delete|remove|erase|destroy|pay|payment|buy|purchase|order|checkout|check out|place|confirm|submit|send|transfer|subscribe|unsubscribe|cancel|sign out|log ?out|book|donate|publish|post|reset|refund|withdraw)\b/iu;

export type NavOrigins = Map<string, Set<string>>;

export function originOf(url: string): string {
  try {
    const origin = new URL(url).origin;
    return origin === "null" ? "" : origin;
  } catch {
    return "";
  }
}

type NavPage = { url: string; mainFrame: string | null };
type NavState = {
  navigatedRefs: ReadonlyMap<string, Ref>;
  pages: ReadonlyMap<string, NavPage>;
  redrawnAll(page: never, ref: Ref): Promise<{ unique: Ref | null; same: string[] }>;
};

export function noteOrigins(state: { pages?: ReadonlyMap<string, NavPage> }, origins: NavOrigins): void {
  for (const [target, page] of state.pages ?? []) {
    const origin = originOf(page.url);
    if (!origin) continue;
    let seen = origins.get(target);
    if (seen === undefined) origins.set(target, (seen = new Set()));
    seen.add(origin);
  }
}

export function navHealable(command: string, old: Ref, fresh: Ref, page: NavPage, origins: NavOrigins, liveAtStart: ReadonlySet<string>): boolean {
  if (!NAV_HEAL_COMMANDS.has(command)) return false;
  if (!liveAtStart.has(old.id)) return false;
  if (!old.role || !old.name || NAV_HEAL_RISKY.test(old.name)) return false;
  if (fresh.role !== old.role || fresh.name !== old.name || fresh.target !== old.target) return false;
  if (page.mainFrame === null || old.frame !== page.mainFrame || fresh.frame !== page.mainFrame) return false;
  const now = originOf(page.url);
  const seen = origins.get(old.target);
  return Boolean(now) && seen !== undefined && seen.size === 1 && seen.has(now);
}

export async function navSuccessor(state: NavState, error: StaleRef, command: string, origins: NavOrigins, liveAtStart: ReadonlySet<string>): Promise<Ref | null> {
  if (error.code !== SUPERSEDED || error.successor !== null) return null;
  const old = state.navigatedRefs.get(error.staleRef);
  if (old === undefined) return null;
  const page = state.pages.get(old.target);
  if (page === undefined) return null;
  let found: { unique: Ref | null; same: string[] };
  try {
    found = await state.redrawnAll(page as never, old);
  } catch (caught) {
    if (caught instanceof BrowseError && !(caught instanceof ConnectionLost)) return null;
    throw caught;
  }
  const fresh = found.unique;
  if (fresh === null || found.same.length !== 1) return null;
  return navHealable(command, old, fresh, page, origins, liveAtStart) ? fresh : null;
}

export function failureMeta(outcome: Outcome): { code: string | undefined; remedy: string | undefined } {
  const code = inferredCode(outcome.code ?? undefined, outcome.error ?? "");
  const words = Array.isArray(outcome.command) ? (outcome.command as unknown[]) : [];
  const remedy = remedyFor(code, typeof words[0] === "string" ? words[0] : undefined);
  if (code !== undefined && !outcome.code) outcome.code = code;
  if (remedy !== undefined) outcome.remedy = remedy;
  return { code, remedy };
}

export function failureLine(outcome: Outcome): string {
  const { code, remedy } = failureMeta(outcome);
  return `✗ ${tagged(outcome.error ?? "", code)}${remedy === undefined ? "" : `\n${remedyLine(remedy)}`}`;
}

export function failedText(outcome: Outcome): string {
  if (!outcome.text) return failureLine(outcome);
  const { remedy } = failureMeta(outcome);
  return remedy === undefined || outcome.text.includes(remedyLine(remedy)) ? outcome.text : `${outcome.text}\n${remedyLine(remedy)}`;
}

function failedSummary(outcome: Outcome): string {
  const { code, remedy } = failureMeta(outcome);
  return `✗ ${(outcome.command as string[]).join(" ")}: ${tagged(outcome.error ?? "", code)}${remedy === undefined ? "" : `\n${remedyLine(remedy)}`}`;
}

function saveBatch(ctx: Ctx, target: string, text: string, outcomes: Outcome[]): string {
  const failed = outcomes.filter((outcome) => !outcome.success).map(failedSummary);
  if (!strip(text, isSpace)) return [`✗ The batch printed nothing, so ${target} wasn't written`, ...failed].join("\n");
  let saved: string;
  try {
    saved = saveText(ctx.path(target), text);
  } catch (error) {
    if (!(error instanceof Usage) && !(error instanceof Error && "code" in error)) throw error;
    return `✗ Couldn't write ${target}: ${writeFailure(error)}\n${text}`;
  }
  flag("saved_to_file", true);
  flag("batch_saved", true);
  const lines = outcomes.filter((outcome) => outcome.success).length;
  return [`✓ Saved the output of ${lines} of ${outcomes.length} lines to ${saved} (${groupThousands(String(pyLen(text)))} characters)`, ...failed].join("\n");
}

function valueOnly(text: string | null | undefined): boolean {
  const lines = (text || "").split("\n").filter((line) => strip(line, isSpace));
  if (lines.length < 2 || !(lines[0] as string).startsWith("✓") || strip(lines[1] as string, isSpace) !== "changes:") return false;
  const rest = lines.slice(2).filter((line) => !line.startsWith(NOTHING_ELSE));
  return rest.length > 0 && rest.every((line) => VALUE_ONLY_LINE.test(strip(line, isSpace)));
}

function quoteWord(word: string): string {
  return PLAIN_WORD.test(word) ? word : JSON.stringify(word).replace(/[\u007f-￿]/gu, (char) => char);
}

const PASS_THROUGH_INSPECT = new Set(["wait", "read", "snapshot", "form", "links", "query"]);
const FIELD_DIFF_LINE = /^[+~] \s*(textbox|combobox|checkbox|radio|spinbutton|slider|listbox|switch|searchbox)\b/u;

export function trimSupersededChanges(text: string, hasRead: boolean, hasSnapshot: boolean, hasForm: boolean): string {
  const lines = text.split("\n");
  const at = lines.findIndex((line) => strip(line, isSpace) === "changes:");
  if (at < 0) return text;
  const head = lines.slice(0, at);
  const kept: string[] = [];
  let inText = false;
  for (let index = at + 1; index < lines.length; index += 1) {
    const raw = lines[index] as string;
    const trimmed = strip(raw, isSpace);
    if (inText) {
      if (raw.startsWith("  ")) continue;
      inText = false;
    }
    if (trimmed === "text:" && (hasRead || hasSnapshot)) {
      inText = true;
      continue;
    }
    if (hasSnapshot && (trimmed.startsWith("new document,") || trimmed.startsWith("+ ") || trimmed.startsWith("- ") || trimmed.startsWith("~ "))) continue;
    if (hasRead && trimmed.startsWith("- ")) continue;
    if (hasForm && FIELD_DIFF_LINE.test(trimmed)) continue;
    kept.push(raw);
  }
  const rest = kept.filter((line) => strip(line, isSpace) !== "");
  if (rest.length === 0) return head.join("\n").replace(/\n+$/u, "");
  return [...head, "changes:", ...kept].join("\n");
}

function inspectMatchesAllowlist(words: readonly string[], boolFlags: ReadonlySet<string>, valueFlags: ReadonlySet<string>): boolean {
  for (let i = 1; i < words.length; i += 1) {
    const w = words[i] as string;
    if (boolFlags.has(w)) continue;
    if (valueFlags.has(w)) {
      if (i + 1 >= words.length) return false;
      i += 1;
      continue;
    }
    const eq = w.indexOf("=");
    if (eq > 0 && valueFlags.has(w.slice(0, eq))) continue;
    return false;
  }
  return true;
}

const READ_FULL_FLAGS = new Set(["--nav", "--full", "--raw"]);
const SNAPSHOT_FULL_FLAGS = new Set(["-c", "--compact", "-u", "--urls", "--full", "--all", "--no-modal-scope", "--tools"]);
const FORM_FULL_FLAGS = new Set(["--full"]);
const INSPECT_VALUE_FLAGS = new Set(["--timeout"]);

const FILL_MASK_FLAGS = { "--no-humanize": "bool", ...WITHIN_OPT } as const;
const TYPE_MASK_FLAGS = { "--delay": "value", "--no-humanize": "bool", ...WITHIN_OPT } as const;
const EDIT_CELL_MASK_FLAGS = { "--commit": "value", "--no-humanize": "bool", ...WITHIN_OPT } as const;
const OTP_MASK_FLAGS = { "--sensitive": "bool", "--profile": "value", "--no-humanize": "bool", ...WITHIN_OPT } as const;

function isSensitiveData(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (rec["sensitive"] === true) return true;
  const verify = rec["verify"];
  return verify !== null && typeof verify === "object" && !Array.isArray(verify) && (verify as Record<string, unknown>)["kind"] === "password";
}

function sensitiveTarget(target: string | null | undefined, state?: State): boolean {
  if (!target) return false;
  if (SENSITIVE_NAME.test(target)) return true;
  if (state === undefined) return false;
  const refId = parseRef(target);
  if (refId === null) return false;
  const ref = state.refs.get(refId) ?? state.navigatedRefs.get(refId);
  if (ref === undefined) return false;
  if (SENSITIVE_NAME.test(ref.name)) return true;
  const page = state.pages.get(ref.target);
  return page !== undefined && isSecret(state, page, ref.frame, page.loader(ref.frame), ref.backend);
}

function valueCommandTarget(words: readonly string[]): { name: string; target: string | null } {
  if (words.length === 0) return { name: "", target: null };
  const name = ALIASES[words[0] as string] ?? (words[0] as string);
  const rest = words.slice(1);
  if (name === "fill-otp") return { name, target: null };
  if (name === "fill" || name === "type" || name === "edit-cell") {
    if (name === "fill" && rest.length > 0 && isSelectorFlag(rest[0] as string)) {
      const first = rest[0] as string;
      return { name, target: first.startsWith("--selector=") ? first.slice("--selector=".length) : (rest[1] ?? null) };
    }
    const flags = name === "fill" ? FILL_MASK_FLAGS : name === "type" ? TYPE_MASK_FLAGS : EDIT_CELL_MASK_FLAGS;
    try {
      const [, pos] = parse(rest, flags, {}, (positionals) => opaqueSlot(name, positionals));
      return { name, target: pos[0] ?? null };
    } catch {
      return { name, target: rest.find((tok) => !tok.startsWith("-")) ?? null };
    }
  }
  if (name === "find") {
    try {
      const [expanded] = guessedFind(rest);
      const [options, given] = parse(expanded, FIND_FLAGS);
      if (given.length === 0) return { name, target: null };
      const [locator, args, wantedName] = findArguments(given, (options["name"] as string | undefined) ?? null);
      const actionOffset = locator === "nth" ? 2 : 1;
      if (args[actionOffset] !== "fill" && args[actionOffset] !== "type") return { name, target: null };
      return { name, target: wantedName ?? (locator === "nth" ? args[1] : args[0]) ?? null };
    } catch {
      return { name, target: null };
    }
  }
  return { name, target: null };
}

export function isSensitiveCommand(words: readonly string[], state?: State): boolean {
  const { name, target } = valueCommandTarget(words);
  return name === "fill-otp" || sensitiveTarget(target, state);
}

export function maskSensitiveCommand(words: readonly string[]): string[] {
  if (words.length === 0) return [];
  const name = ALIASES[words[0] as string] ?? (words[0] as string);
  const rest = words.slice(1);
  const out = [...words];
  if (name === "fill-otp") {
    const posIndices: number[] = [];
    try {
      parse(rest, OTP_MASK_FLAGS, {}, null, posIndices);
      for (const rel of posIndices) out[rel + 1] = MASKED;
    } catch {
      for (let i = 1; i < out.length; i += 1) if (!(out[i] as string).startsWith("-")) out[i] = MASKED;
    }
    return out;
  }
  if (name === "fill" || name === "type" || name === "edit-cell") {
    let shift = 1;
    let argv = rest;
    let hadLeadingSelector = false;
    if (name === "fill" && rest.length > 0 && isSelectorFlag(rest[0] as string)) {
      hadLeadingSelector = true;
      const inline = (rest[0] as string).startsWith("--selector=");
      shift = inline ? 2 : 3;
      argv = rest.slice(shift - 1);
    }
    const flags = name === "fill" ? FILL_MASK_FLAGS : name === "type" ? TYPE_MASK_FLAGS : EDIT_CELL_MASK_FLAGS;
    const posIndices: number[] = [];
    try {
      parse(
        hadLeadingSelector ? ["", ...argv] : argv,
        flags,
        {},
        (positionals) => opaqueSlot(name, positionals),
        posIndices,
      );
      for (const rel of posIndices.slice(1)) {
        const abs = hadLeadingSelector ? rel - 1 + shift : rel + shift;
        if (abs >= shift && abs < out.length) out[abs] = MASKED;
      }
    } catch {
      let seenSel = hadLeadingSelector;
      for (let i = shift; i < out.length; i += 1) {
        const tok = out[i] as string;
        if (!seenSel && tok.startsWith("-")) continue;
        if (!seenSel) {
          seenSel = true;
          continue;
        }
        out[i] = MASKED;
      }
    }
    return out;
  }
  if (name === "find") {
    const posIndices: number[] = [];
    try {
      const [expanded, guessed] = guessedFind(rest);
      const prepended = guessed !== null && expanded[0] === "text" ? 1 : 0;
      const [options, given] = parse(expanded, FIND_FLAGS, {}, null, posIndices);
      if (given.length === 0) return out;
      const [locator, args] = findArguments(given, (options["name"] as string | undefined) ?? null);
      const actionOffset = locator === "nth" ? 2 : 1;
      const action = args[actionOffset];
      if (action !== "fill" && action !== "type") return out;
      const valueCount = args.length - (actionOffset + 1);
      for (const rel of posIndices.slice(posIndices.length - valueCount)) {
        const abs = rel - prepended + 1;
        if (abs >= 1 && abs < out.length) out[abs] = MASKED;
      }
    } catch {}
    return out;
  }
  return out;
}

export function compactBatchLines(outcomes: Outcome[], batchCap = BATCH_DEFAULT_CAP): void {
  const succeeded = outcomes.flatMap((outcome, index) => (outcome.success ? [index] : []));
  if (succeeded.length < 2) return;
  let compacted = 0;
  for (const index of succeeded.slice(0, -1)) {
    const outcome = outcomes[index] as Outcome;
    const command = outcome.command;
    const words = Array.isArray(command) ? (command as string[]) : shlexSplit(String(command));
    let name = words[0] ?? "";
    if (words[0] === "find" && words.length >= 4) name = (["role", "text", "label", "placeholder", "alt", "title", "testid"].includes(words[1] as string) ? words[3] : words[2]) as string;
    if (COMPACTED_COMMANDS.has(name) && valueOnly(outcome.text)) {
      const shown = isSensitiveData(outcome.result) ? maskSensitiveCommand(words) : words;
      outcome.text = `✓ ${shown.map(quoteWord).join(" ")}`;
      compacted += 1;
      continue;
    }
    if (!outcome.text || !outcome.text.includes("changes:\n")) continue;
    let hasRead = false;
    let hasSnapshot = false;
    let hasForm = false;
    for (let next = index + 1; next < outcomes.length; next += 1) {
      const follow = outcomes[next] as Outcome;
      if (!follow.success) break;
      const fWords = Array.isArray(follow.command) ? (follow.command as string[]) : shlexSplit(String(follow.command));
      const fName = ALIASES[fWords[0] ?? ""] ?? (fWords[0] ?? "");
      if (!PASS_THROUGH_INSPECT.has(fName)) break;
      const scopedFlag = fWords.some((w) => w === "-s" || w === "--selector" || w.startsWith("--selector="));
      if (scopedFlag) continue;
      const followData = follow.result && typeof follow.result === "object" && !Array.isArray(follow.result)
        ? (follow.result as Record<string, unknown>)
        : null;
      if (fName === "read") {
        const fullRead = inspectMatchesAllowlist(fWords, READ_FULL_FLAGS, INSPECT_VALUE_FLAGS);
        const isDelta = Boolean(follow.text && (follow.text.includes("unchanged since last read") || follow.text.includes("unchanged lines omitted")));
        const fitsCap = batchCap <= 0 || pyLen(outcomes.map((o) => (o.success ? o.text : failedText(o)) || "").join("\n\n")) <= batchCap;
        if (fullRead && !isDelta && !followData?.["truncated"] && fitsCap) hasRead = true;
      } else if (fName === "snapshot") {
        if (inspectMatchesAllowlist(fWords, SNAPSHOT_FULL_FLAGS, INSPECT_VALUE_FLAGS) && !followData?.["fit"] && !followData?.["modal"]) hasSnapshot = true;
      } else if (fName === "form") {
        if (inspectMatchesAllowlist(fWords, FORM_FULL_FLAGS, INSPECT_VALUE_FLAGS) && !followData?.["more"]) hasForm = true;
      }
    }
    if (hasRead || hasSnapshot || hasForm) {
      const trimmed = trimSupersededChanges(outcome.text, hasRead, hasSnapshot, hasForm);
      if (trimmed !== outcome.text) {
        outcome.text = trimmed;
        compacted += 1;
      }
    }
  }
  if (compacted) add("batch_lines_compacted", compacted);
}

export function fieldTarget(command: readonly string[]): string | null {
  const name = command.length > 0 ? (ALIASES[command[0] as string] ?? (command[0] as string)) : "";
  if (!COMPACTED_COMMANDS.has(name)) return null;
  for (let index = 1; index < command.length; index += 1) {
    const word = command[index] as string;
    if (word === "-s" || word === "--selector") return command[index + 1] ?? null;
    if (word.startsWith("--selector=")) return word.slice("--selector=".length) || null;
    if (word === "--" || !word.startsWith("-")) return word === "--" ? (command[index + 1] ?? null) : word;
    if (!HELD_FLAGS.has(word)) return null;
  }
  return null;
}

function heldLine(state: State, item: readonly string[] | undefined, needsKnownRef: boolean): boolean {
  if (item === undefined) return false;
  let command: string[];
  let lineOptions: Record<string, unknown>;
  try {
    const name = item.length > 0 ? (ALIASES[item[0] as string] ?? (item[0] as string)) : "";
    const [taken, saving] = takeOut([...item], name);
    if (saving) return false;
    [command, lineOptions] = batchLineOptions(taken);
  } catch (error) {
    if (error instanceof Usage) return false;
    throw error;
  }
  if (lineOptions["no_changes"] || lineOptions["full"] || lineOptions["max_output"] !== undefined) return false;
  const target = fieldTarget(command);
  if (target === null) return false;
  const ref = parseRef(target);
  return !needsKnownRef || ref === null || state.refs.has(ref);
}

export type BatchExtras = { closeAfterBatch: boolean };
const batchState = new WeakMap<object, BatchExtras>();

export function takeCloseAfterBatch(state: object): boolean {
  const found = batchState.get(state);
  if (found === undefined) return false;
  const close = found.closeAfterBatch;
  found.closeAfterBatch = false;
  return close;
}

function extras(ctx: Ctx): BatchExtras {
  let found = batchState.get(ctx.state);
  if (found === undefined) batchState.set(ctx.state, (found = { closeAfterBatch: false }));
  return found;
}

async function lineSource(ctx: Ctx, args: string[]): Promise<string> {
  const { SCRIPT_ALIASES, SCRIPT_FLAGS } = await import("../script/script.ts");
  const [options, positionals] = parse(args, SCRIPT_FLAGS, SCRIPT_ALIASES);
  const given = options["eval"] !== undefined || options["file"] !== undefined || positionals.some((word) => word !== "-");
  if (!given) return "";
  return (await import("../local.ts")).scriptSource(args, ctx.cwd, (file: string) => ctx.path(file));
}

export async function runOne(ctx: Ctx, argv: readonly string[], options: Record<string, unknown> = {}): Promise<[Result | null, BrowseError | null]> {
  if (argv.length === 0) return [null, new BrowseError("No command given")];
  const given = ALIASES[argv[0] as string] ?? (argv[0] as string);
  const repl = given === "repl";
  const name = repl ? "script" : given;
  const helping = asksHelp(name, argv.slice(1));
  const rest = repl && !helping ? ["--repl", ...argv.slice(1)] : argv.slice(1);
  try {
    const stdin = name === "script" && !helping ? await lineSource(ctx, argv.slice(1)) : ctx.stdin;
    const sub = new Ctx(ctx.state, { ...ctx.options, ...options }, ctx.cwd, ctx.env, stdin, name);
    return [await dispatch(sub, name, rest), null];
  } catch (error) {
    if (error instanceof BrowseError) return [null, error];
    throw error;
  }
}

function parsedLine(line: string): string[] {
  let item: unknown;
  if (line.startsWith("[")) {
    try {
      item = JSON.parse(line);
    } catch {
      throw new Usage(`A batch command must be a JSON array of strings or a command line: ${line}`);
    }
  } else item = codeLine(line) ?? shlexSplit(line);
  if (!Array.isArray(item) || !item.every((part) => typeof part === "string")) throw new Usage(`A batch command must be a JSON array of strings or a command line: ${line}`);
  return item as string[];
}

export function stepName(command: unknown): string {
  const words = Array.isArray(command) && command.every((word) => typeof word === "string") ? (command as string[]) : [];
  try {
    return batchLineOptions(words)[0][0] ?? "";
  } catch (error) {
    if (!(error instanceof Usage)) throw error;
  }
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] as string;
    const flagName = word.split("=")[0] as string;
    if (word === "--") return words[index + 1] ?? "";
    if (LAUNCH_ONLY.includes(flagName) || Object.hasOwn(LAUNCH_HINTS, flagName)) return "";
    if (VALUE_FLAGS.includes(word)) index += 1;
    else if (!word.startsWith("-")) return word;
  }
  return "";
}

export async function cmdBatch(ctx: Ctx, argv: string[]): Promise<Result> {
  ctx.state.pendingShown = new Map();
  try {
    return await runBatch(ctx, argv);
  } finally {
    ctx.state.pendingShown = null;
  }
}

async function runBatch(ctx: Ctx, argv: string[]): Promise<Result> {
  const [options, args] = parse(argv, { "--bail": "bool", "--out": "value", "--no-heal-nav": "bool", "--parallel": "bool" });
  const parallel = Boolean(options["parallel"]);
  if (parallel && options["bail"]) throw new Usage("--parallel can't be combined with --bail; parallel lines run concurrently");
  const healNav = !options["no_heal_nav"];
  const liveAtStart: ReadonlySet<string> = new Set(healNav && ctx.state.refs instanceof Map ? ctx.state.refs.keys() : []);
  const origins: NavOrigins = new Map();
  const lines = args.length > 0 ? args : splitlines(ctx.stdin || "").filter((line) => strip(line, isSpace) && !strip(line, isSpace).startsWith("#"));
  const runs = lines.map((line, index) => {
    try {
      return parsedLine(strip(line, isSpace));
    } catch (error) {
      failedStep(index, "", error instanceof BrowseError ? error.code : null);
      throw error;
    }
  });
  const names = runs.map((item) => (item.length > 0 ? (ALIASES[item[0] as string] ?? (item[0] as string)) : ""));
  const closing = names.length > 0 && names.at(-1) === "close" && (runs.at(-1) as string[]).length === 1 && !names.slice(0, -1).includes("close");
  if (parallel && closing) throw new Usage("--parallel can't be combined with close");
  if (closing) runs.pop();
  const state = extras(ctx);
  state.closeAfterBatch = false;
  const outcomes: Outcome[] = [];
  let fromPage = false;
  const notices: string[] = [];
  const fullListing = Boolean(ctx.options["full"]);
  let noted = false;
  const settle = (outcome: Outcome, index: number) => {
    outcomes.push(outcome);
    if (noted || outcome.success) return;
    noted = true;
    failedStep(index, stepName(outcome.command), outcome.code);
  };
  let running = -1;
  let lost: BrowseError | null = null;
  type ReadEvent =
    | { kind: "forget"; targetId: string }
    | { kind: "read"; index: number; key: string; origin: string; text: string; wrote: boolean; deferred: boolean; direct: boolean };
  type SeenCheck = {
    index: number;
    seenRollbacks: [string, Seen | undefined, Seen | undefined][];
    snapshotPrefix: string | null;
  };
  type ExpandCheck = {
    index: number;
    expand: NonNullable<Result["snapshotExpand"]>;
    heals: string[];
    viewAfter: unknown;
  };
  const initialReads = ctx.state.readsShown ? new Map(ctx.state.readsShown) : null;
  const readLog: ReadEvent[] = [];
  let sawReadEvent = false;
  let currentReadLine = -1;
  const recordForget = (targetId: string) => {
    readLog.push({ kind: "forget", targetId });
  };
  const recordRead = (key: string, origin: string, text: string, deferred = false) => {
    if (currentReadLine < 0) return;
    sawReadEvent = true;
    readLog.push({ kind: "read", index: currentReadLine, key, origin, text, wrote: false, deferred, direct: false });
  };
  const seenChecks: SeenCheck[] = [];
  const expandChecks: ExpandCheck[] = [];
  const PURE_READ_AFTER = new Set([
    "get", "is", "query", "snapshot", "diff", "tab", "help", "read", "text",
  ]);
  const mayMutateAfter = (cmd: string, argv: string[], lineOpts: Record<string, unknown>): boolean => {
    if (asksHelp(cmd, argv)) return false;
    if (!PURE_READ_AFTER.has(cmd)) return true;
    if (cmd === "tab") {
      try {
        const [tabOpts, tabArgs] = parse(argv, { "--label": "value", "--show": "bool", "--background": "bool", "--profile": "value", "--lean": "bool", "--instant-motion": "bool" });
        const action = tabArgs[0] ?? "list";
        return action === "new" || action === "close" || action === "active" || wantsShow(ctx, { ...lineOpts, ...tabOpts });
      } catch {
        return true;
      }
    }
    if (cmd === "diff") return argv[0] !== "snapshot";
    if (cmd === "snapshot") return argv.some((arg) => arg === "--with-screenshot" || arg.startsWith("--with-screenshot="));
    if (cmd === "text") {
      try {
        const [routed, routedArgs] = textArgs(argv);
        return routed === "get" ? false : mayMutateAfter("read", routedArgs, lineOpts);
      } catch {
        return true;
      }
    }
    if (cmd === "read") {
      try {
        const [readOpts, readArgs] = parse(argv, readFlags(), READ_ALIASES);
        return readScrolls(readOpts) || readOpts["links"] !== undefined || Boolean(readOpts["stdin"]) || Boolean(readOpts["auto"]) || readArgs.length > 0;
      } catch {
        return true;
      }
    }
    return false;
  };
  const lastSnapshotByTarget = new Map<string, number>();
  const lastRefsByTarget = new Map<string, number>();
  const lastRefsGenByTarget = new Map<string, number>();
  let lastMutating = -1;
  let lastSnapshotLine = -1;
  let lastRefsLine = -1;
  if (parallel) {
    type PreparedLine = {
      index: number;
      item: string[];
      ran: string;
      saving: string | null;
      command: string[];
      lineOptions: Record<string, unknown>;
    };
    const prepared: PreparedLine[] = [];
    const outKey = (target: string) => (process.platform === "darwin" || process.platform === "win32" ? target.toLowerCase() : target);
    const seenOut = new Set<string>();
    if (wantsShow(ctx, options)) throw new Usage("batch --parallel doesn't allow --show because it activates a browser tab");
    if (options["out"]) seenOut.add(outKey(ctx.path(String(options["out"]))));
    let widenedFull = Boolean(ctx.options["full"]);
    let widenedMaxOut: unknown = ctx.options["max_output"];
    for (let index = 0; index < runs.length; index += 1) {
      let item = runs[index] as string[];
      const leading = item.length > 0 ? (ALIASES[item[0] as string] ?? (item[0] as string)) : "";
      if (leading === "batch" || leading === "close") throw new Usage(leading === "batch" ? NESTED_BATCH : CLOSE_INSIDE);
      const [stripped] = batchLineOptions(item);
      const ran = stripped.length > 0 ? (ALIASES[stripped[0] as string] ?? (stripped[0] as string)) : "";
      if (ran === "batch" || ran === "close") throw new Usage(ran === "batch" ? NESTED_BATCH : CLOSE_INSIDE);
      if (!PARALLEL_SAFE_COMMANDS.has(ran)) {
        throw new Usage(`batch --parallel only runs read-only commands (get, is, query, read, read-urls); "${ran || "(empty)"}" isn't allowed`);
      }
      let saving: string | null;
      let command: string[];
      let lineOptions: Record<string, unknown>;
      [item, saving] = takeOut(item, ran);
      [command, lineOptions] = batchLineOptions(item);
      if (wantsShow(ctx, lineOptions)) throw new Usage("batch --parallel doesn't allow --show because it activates a browser tab");
      if (ran === "read" && !asksHelp("read", command.slice(1))) {
        let scrollsPage = false;
        try {
          const [readOpts] = parse(command.slice(1), readFlags(), READ_ALIASES);
          scrollsPage = readScrolls(readOpts);
        } catch (error) {
          if (!(error instanceof Usage)) throw error;
        }
        if (scrollsPage) throw new Usage("batch --parallel doesn't allow read --scroll or --match because it scrolls the tab");
      }
      if (saving) {
        const resolved = outKey(ctx.path(saving));
        for (const existing of seenOut) {
          if (resolved === existing || resolved.startsWith(`${existing}${path.sep}`) || existing.startsWith(`${resolved}${path.sep}`)) {
            throw new Usage(`batch --parallel can't write overlapping --out paths (${saving})`);
          }
        }
        seenOut.add(resolved);
      }
      const lineFull = Boolean(lineOptions["full"]);
      const wider = lineOptions["max_output"] as number | undefined;
      const effectiveFull = widenedFull || lineFull;
      let effectiveMaxOut = widenedMaxOut;
      if (wider !== undefined) {
        const current = effectiveMaxOut === undefined || effectiveMaxOut === null ? BATCH_DEFAULT_CAP : Number(effectiveMaxOut);
        effectiveMaxOut = current === 0 || wider === 0 ? 0 : Math.max(current, wider);
      }
      lineOptions["full"] = effectiveFull;
      lineOptions["full_listing"] = fullListing || effectiveFull;
      lineOptions["max_output"] = effectiveMaxOut;
      lineOptions["parallel_batch"] = true;
      widenedFull = effectiveFull;
      widenedMaxOut = effectiveMaxOut;
      if (saving && ran === "read") lineOptions["out_body"] = true;
      prepared.push({ index, item, ran, saving, command, lineOptions });
    }
    flag("batch_parallel", true);
    if (hasPendingReaction(ctx.state)) {
      const waiting = prepared.find((entry) => !asksHelp(entry.ran, entry.command.slice(1)) && reactionWaits(entry.ran, entry.command.slice(1)));
      if (waiting !== undefined) await settleReaction(ctx.state, waiting.ran, waiting.command.slice(1));
    }
    const validReadUrls = (argv: string[]): boolean => {
      try {
        parseReadUrls(argv);
        return true;
      } catch (error) {
        if (error instanceof Usage) return false;
        throw error;
      }
    };
    const firstReadUrls = prepared.find((entry) => entry.ran === "read-urls" && !asksHelp("read-urls", entry.command.slice(1)) && validReadUrls(entry.command.slice(1)));
    let preboundNotice: { index: number; notice: string } | null = null;
    if (firstReadUrls !== undefined && targetScope.getStore() == null) {
      try {
        await ctx.state.connect();
        const active = activeTarget(ctx.state);
        if (active === null || !ctx.state.targetInfos.has(active)) {
          const tabCtx = new Ctx(
            ctx.state,
            { ...ctx.options, show: Boolean(ctx.options["show"] || firstReadUrls.lineOptions["show"]) },
            ctx.cwd,
            ctx.env,
            ctx.stdin,
            "read-urls",
          );
          await cmdTab(tabCtx, ["active"]);
          if (ctx.state.current) {
            preboundNotice = {
              index: firstReadUrls.index,
              notice: `→ Read through your active tab [${ctx.state.tabId(ctx.state.current)}], as \`tab active\` picks it`,
            };
          }
        }
      } catch (error) {
        if (!(error instanceof BrowseError)) throw error;
      }
    }
    if (healNav) noteOrigins(ctx.state, origins);
    let navHealGate: Promise<void> = Promise.resolve();
    const serializedNavSuccessor = async (err: StaleRef, cmd: string): Promise<Ref | null> => {
      let release!: () => void;
      const prev = navHealGate;
      navHealGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      try {
        return await navSuccessor(ctx.state, err, cmd, origins, liveAtStart);
      } finally {
        release();
      }
    };
    const ordered: (Outcome | null)[] = new Array(prepared.length).fill(null);
    const orderedNotices: (string | null)[] = new Array(prepared.length).fill(null);
    const orderedReadDeltas: (ReadDelta | null)[] = new Array(prepared.length).fill(null);
    const orderedHeals: (string[] | null)[] = new Array(prepared.length).fill(null);
    let cursor = 0;
    let aborted = false;
    let hasFatal = false;
    let fatalError: unknown = null;
    let fatalIndex = -1;
    const workers = Array.from({ length: Math.min(BATCH_PARALLEL_LIMIT, prepared.length) }, async () => {
      while (!aborted && cursor < prepared.length) {
        const entry = prepared[cursor]!;
        cursor += 1;
        try {
          let command = entry.command;
          let [result, error] = await runOne(ctx, command, entry.lineOptions);
          if (error !== null && mayRetry(entry.ran, error)) {
            noteReadRetry();
            [result, error] = await runOne(ctx, command, entry.lineOptions);
          }
          const heals: string[] = [];
          refuseRedrawnAction(command, error);
          while (error instanceof StaleRef && error.successor !== null && heals.length < MAX_HEALS) {
            const swapped = rebound(command, error.staleRef, error.successor);
            if (swapped === null) break;
            heals.push(`↻ @${error.staleRef}→@${error.successor}`);
            command = swapped;
            add("batch_refs_healed");
            flag("batch_ref_healed", true);
            [result, error] = await runOne(ctx, command, entry.lineOptions);
          }
          if (healNav && error instanceof StaleRef && error.code === SUPERSEDED && heals.length < MAX_HEALS) {
            let fresh: Ref | null = null;
            try {
              fresh = await serializedNavSuccessor(error, entry.ran);
            } catch (caught) {
              if (caught instanceof ConnectionLost) error = caught;
              else throw caught;
            }
            if (error instanceof StaleRef) {
              const swapped = fresh === null ? null : rebound(command, error.staleRef, fresh.id);
              if (fresh !== null && swapped !== null) {
                heals.push(`↻ @${error.staleRef}→@${fresh.id} (the page reloaded; same ${fresh.role} "${fresh.name}" on the same site)`);
                command = swapped;
                add("batch_refs_healed");
                flag("followed_ref_after_reload", true);
                [result, error] = await runOne(ctx, command, entry.lineOptions);
              } else flag("batch_ref_not_followed", true);
            }
          }
          const failed = error === null && Boolean(result?.failed);
          if (result?.pageContent || error !== null) fromPage = true;
          const outcome: Outcome = {
            command: entry.item,
            success: error === null && !failed,
            result: result ? result.data : null,
            error: error ? error.message : failed ? "the command reported a failure" : null,
            text: result ? result.text : null,
          };
          if (error !== null && error.code) outcome.code = error.code;
          if (result?.notice && outcome.text?.endsWith(result.notice)) outcome.text = outcome.text.slice(0, outcome.text.length - result.notice.length).replace(/\n$/u, "");
          if (heals.length > 0) {
            outcome.healed = heals.map((heal) => heal.slice(2).replace(/ \(.*$/u, ""));
            if (outcome.success) outcome.text = `${heals.join("\n")}\n${outcome.text || "✓ Done"}`;
          }
          if (error instanceof StaleRef && error.successor === null && error.matches.length > 0) {
            if (error.text.includes(" is now @")) flag("batch_ref_not_followed", true);
            outcome.matches = [...error.matches];
            outcome.text = `${failureLine(outcome)}\n${staleMatches(ctx.state, error)}`;
            flag(error.ambiguous ? "batch_ref_ambiguous" : "batch_ref_missing", true);
          }
          let wrote = false;
          if (entry.saving && outcome.success && result) {
            [outcome.text, wrote] = saveBatchLine(ctx, entry.ran, result, entry.saving);
            if (!wrote) {
              outcome.success = false;
              outcome.error = (outcome.text ?? "").split("\n")[0]?.replace(/^✗ /u, "") ?? "the output couldn't be saved";
              outcome.code = "failed";
            }
          }
          if (!wrote && result?.readDelta && outcome.success) {
            orderedReadDeltas[entry.index] = result.readDelta;
            if (heals.length > 0) orderedHeals[entry.index] = heals;
          }
          if (!wrote && result?.notice) orderedNotices[entry.index] = result.notice;
          if (!wrote && preboundNotice !== null && preboundNotice.index === entry.index && outcome.success && orderedNotices[entry.index] === null) {
            orderedNotices[entry.index] = preboundNotice.notice;
          }
          ordered[entry.index] = outcome;
          if (error instanceof ConnectionLost && lost === null) lost = error;
          if (error instanceof OutcomeUnknown || error instanceof ConnectionLost) aborted = true;
        } catch (caught) {
          aborted = true;
          if (!hasFatal) {
            hasFatal = true;
            fatalError = caught;
            fatalIndex = entry.index;
          }
          break;
        }
      }
    });
    await Promise.all(workers);
    if (hasFatal) {
      if (!noted && fatalIndex >= 0) failedStep(fatalIndex, stepName(runs[fatalIndex]), fatalError instanceof BrowseError ? fatalError.code : null, true);
      throw fatalError;
    }
    if (widenedFull) ctx.options["full"] = true;
    if (widenedMaxOut !== undefined) ctx.options["max_output"] = widenedMaxOut;
    for (let i = 0; i < prepared.length; i += 1) {
      if (orderedNotices[i] !== null) notices.push(orderedNotices[i] as string);
      const outcome = ordered[i] ?? {
        command: runs[i] as string[],
        success: false,
        result: null,
        error: "not run: an earlier command's outcome is unknown",
        code: "not_run",
        text: null,
      };
      if (orderedReadDeltas[i] !== null && outcome.success) {
        const applied = applyReadDelta(ctx.state, orderedReadDeltas[i] as ReadDelta);
        const heals = orderedHeals[i];
        outcome.text = heals && heals.length > 0 ? `${heals.join("\n")}\n${applied || "✓ Done"}` : applied;
      }
      settle(outcome, i);
    }
  } else {
  const observing = beginBatch(ctx.state);
  let held: { outcome: Outcome; result: Result } | null = null;
  const placeReport = (report: Report | null, partly = false) => {
    if (report === null || held === null) return;
    const attached = attach(held.result, report);
    if (attached.pageContent) fromPage = true;
    held.outcome.text = partly ? `${attached.text}${PARTLY_FAILED}` : attached.text;
    held.outcome.result = partly ? { ...(attached.data as Record<string, unknown>), partlyFailedNext: true } : attached.data;
    held = null;
  };
  const noteRefsRefresh = (fallbackTarget: string | null, line: number, before: unknown) => {
    if (ctx.state.currentRefs === before) return;
    const first = ctx.state.currentRefs[0];
    const target = (first !== undefined ? ctx.state.refs.get(first)?.target : undefined) ?? fallbackTarget;
    if (target) {
      lastRefsByTarget.set(target, line);
      lastRefsGenByTarget.set(target, ctx.state.generation ?? 0);
    }
    lastRefsLine = line;
  };
  ctx.state.onForget?.push(recordForget);
  ctx.state.onRead?.push(recordRead);
  try {
    await runLines();
    const refsBeforeFinalFlush = ctx.state.currentRefs;
    placeReport(await flushBatch(ctx, observing));
    if (running >= 0) noteRefsRefresh(ctx.state.current, running, refsBeforeFinalFlush);
  } catch (error) {
    if (!noted && running >= 0) failedStep(running, stepName(runs[running]), error instanceof BrowseError ? error.code : null, true);
    throw error;
  } finally {
    currentReadLine = -1;
    if (ctx.state.onForget) {
      const forgetAt = ctx.state.onForget.indexOf(recordForget);
      if (forgetAt >= 0) ctx.state.onForget.splice(forgetAt, 1);
    }
    if (ctx.state.onRead) {
      const readAt = ctx.state.onRead.indexOf(recordRead);
      if (readAt >= 0) ctx.state.onRead.splice(readAt, 1);
    }
    await endBatch(ctx.state, observing);
  }

  async function runLines(): Promise<void> {
  for (let index = 0; index < runs.length; index += 1) {
    running = index;
    let item = runs[index] as string[];
    const name = item.length > 0 ? (ALIASES[item[0] as string] ?? (item[0] as string)) : "";
    if (name === "batch" || name === "close") {
      const why = name === "batch" ? NESTED_BATCH : CLOSE_INSIDE;
      settle({ command: item, success: false, result: null, error: why }, index);
      if (options["bail"]) break;
      continue;
    }
    let saving: string | null;
    let command: string[];
    let lineOptions: Record<string, unknown>;
    try {
      [item, saving] = takeOut(item, name);
      [command, lineOptions] = batchLineOptions(item);
    } catch (error) {
      if (!(error instanceof Usage)) throw error;
      settle({ command: isSensitiveCommand(item, ctx.state) ? maskSensitiveCommand(item) : item, success: false, result: null, error: error.message, code: error.code ?? null } as Outcome, index);
      if (options["bail"]) break;
      continue;
    }
    const ran = command.length > 0 ? (ALIASES[command[0] as string] ?? (command[0] as string)) : "";
    if (ran === "batch" || ran === "close") {
      const why = ran === "batch" ? NESTED_BATCH : CLOSE_INSIDE;
      settle({ command: item, success: false, result: null, error: why }, index);
      if (options["bail"]) break;
      continue;
    }
    const lineFull = Boolean(lineOptions["full"]);
    if (lineFull) ctx.options["full"] = true;
    delete lineOptions["full"];
    lineOptions["full_listing"] = fullListing || lineFull;
    const wider = lineOptions["max_output"] as number | undefined;
    delete lineOptions["max_output"];
    if (wider !== undefined) {
      const given = ctx.options["max_output"];
      const current = given === undefined || given === null ? BATCH_DEFAULT_CAP : Number(given);
      ctx.options["max_output"] = current === 0 || wider === 0 ? 0 : Math.max(current, wider);
    }
    if (saving && ran === "read") lineOptions["out_body"] = true;
    const staged = saving && ctx.state.pendingShown !== null ? new Map(ctx.state.pendingShown) : null;
    const holding = !ctx.options["no_changes"] && heldLine(ctx.state, item, false) && heldLine(ctx.state, runs[index + 1], true);
    if (hasPendingReaction(ctx.state)) observing.current = null;
    observing.nextLine(holding);
    if (healNav) noteOrigins(ctx.state, origins);
    const logStart = readLog.length;
    const readsBefore = ctx.state.readsShown ? new Map(ctx.state.readsShown) : null;
    const snapshotWritesBefore = ctx.state.snapshotWrites;
    const currentRefsBefore = ctx.state.currentRefs;
    const seenBefore = ran === "open" || ran === "snapshot" || ran === "here" ? snapshotSeen(ctx.state) : null;
    currentReadLine = index;
    let [result, error] = await runOne(ctx, command, lineOptions);
    if (error !== null && mayRetry(ran, error)) {
      noteReadRetry();
      [result, error] = await runOne(ctx, command, lineOptions);
    }
    const heals: string[] = [];
    refuseRedrawnAction(command, error);
    while (error instanceof StaleRef && error.successor !== null && heals.length < MAX_HEALS) {
      const swapped = rebound(command, error.staleRef, error.successor);
      if (swapped === null) break;
      heals.push(`↻ @${error.staleRef}→@${error.successor}`);
      command = swapped;
      add("batch_refs_healed");
      flag("batch_ref_healed", true);
      [result, error] = await runOne(ctx, command, lineOptions);
    }
    if (healNav && error instanceof StaleRef && error.code === SUPERSEDED && heals.length < MAX_HEALS) {
      let fresh: Ref | null = null;
      try {
        fresh = await navSuccessor(ctx.state, error, ran, origins, liveAtStart);
      } catch (caught) {
        if (caught instanceof ConnectionLost) error = caught;
        else throw caught;
      }
      if (error instanceof StaleRef) {
        const swapped = fresh === null ? null : rebound(command, error.staleRef, fresh.id);
        if (fresh !== null && swapped !== null) {
          heals.push(`↻ @${error.staleRef}→@${fresh.id} (the page reloaded; same ${fresh.role} "${fresh.name}" on the same site)`);
          command = swapped;
          add("batch_refs_healed");
          flag("followed_ref_after_reload", true);
          [result, error] = await runOne(ctx, command, lineOptions);
        } else flag("batch_ref_not_followed", true);
      }
    }
    currentReadLine = -1;
    observing.defer = false;
    if (observing.flushed !== null) {
      placeReport(observing.flushed, observing.flushedPartly);
      observing.flushed = null;
      observing.flushedPartly = false;
    }
    const failed = error === null && Boolean(result?.failed);
    if (result?.pageContent || error !== null) fromPage = true;
    const sensitiveStep = isSensitiveData(result?.data) || (error instanceof BrowseError && isSensitiveData(error.data)) || isSensitiveCommand(command, ctx.state);
    const shownCommand = sensitiveStep ? maskSensitiveCommand(command) : command;
    const outcome: Outcome = {
      command: sensitiveStep ? maskSensitiveCommand(command) : item,
      success: error === null && !failed,
      result: result ? result.data : null,
      error: error ? error.message : failed ? "the command reported a failure" : null,
      text: result ? result.text : null,
    };
    if (error !== null && error.code) outcome.code = error.code;
    if (result?.notice && outcome.text?.endsWith(result.notice)) outcome.text = outcome.text.slice(0, outcome.text.length - result.notice.length).replace(/\n$/u, "");
    if (heals.length > 0) {
      outcome.healed = heals.map((heal) => heal.slice(2).replace(/ \(.*$/u, ""));
      if (outcome.success) outcome.text = `${heals.join("\n")}\n${outcome.text || "✓ Done"}`;
    }
    if (error instanceof StaleRef && error.successor === null && error.matches.length > 0) {
      if (error.text.includes(" is now @")) flag("batch_ref_not_followed", true);
      outcome.matches = [...error.matches];
      outcome.text = `${failureLine(outcome)}\n${staleMatches(ctx.state, error)}`;
      flag(error.ambiguous ? "batch_ref_ambiguous" : "batch_ref_missing", true);
    }
    const commandSucceeded = outcome.success;
    let wrote = false;
    if (saving && outcome.success && result) {
      [outcome.text, wrote] = saveBatchLine(ctx, name, result, saving);
      if (!wrote) {
        outcome.success = false;
        outcome.error = (outcome.text ?? "").split("\n")[0]?.replace(/^✗ /u, "") ?? "the output couldn't be saved";
        outcome.code = "failed";
        if (seenBefore !== null) {
          const seenAfter = snapshotSeen(ctx.state);
          for (const [targetId, written] of seenAfter) {
            const prev = seenBefore.get(targetId);
            if (written !== prev) restoreSeen(ctx.state, targetId, prev, written);
          }
        }
      }
    }
    if (wrote && staged !== null && ctx.state.pendingShown !== null) {
      ctx.state.pendingShown.clear();
      for (const [target, entry] of staged) ctx.state.pendingShown.set(target, entry);
    }
    if (ctx.state.snapshotWrites !== snapshotWritesBefore) {
      const snapTarget = result?.snapshotExpand?.targetId ?? ctx.state.current;
      if (snapTarget) lastSnapshotByTarget.set(snapTarget, index);
      lastSnapshotLine = index;
    }
    if (mayMutateAfter(ran, command.slice(1), lineOptions)) lastMutating = index;
    if (!commandSucceeded || (saving && !wrote)) {
      let droppedRead = false;
      for (let at = readLog.length - 1; at >= logStart; at -= 1) {
        if (readLog[at]!.kind === "read") {
          readLog.splice(at, 1);
          droppedRead = true;
        }
      }
      if (droppedRead && readsBefore !== null) {
        ctx.state.resetReads(readsBefore);
        for (let at = logStart; at < readLog.length; at += 1) {
          const event = readLog[at] as ReadEvent;
          if (event.kind === "forget") ctx.state.forgetReads(event.targetId);
        }
      }
    } else {
      const deliveredDelta = result?.readDelta ?? null;
      for (let at = logStart; at < readLog.length; at += 1) {
        const event = readLog[at] as ReadEvent;
        if (event.kind === "read") {
          if (wrote) event.wrote = true;
          if (deliveredDelta !== null && deliveredDelta.readKey === event.key && deliveredDelta.origin === event.origin && deliveredDelta.content === event.text) {
            event.direct = true;
          }
        }
      }
      if (result && !wrote && seenBefore !== null) {
        const seenRollbacks: [string, Seen | undefined, Seen | undefined][] = [];
        const seenAfter = snapshotSeen(ctx.state);
        for (const [targetId, written] of seenAfter) {
          const prev = seenBefore.get(targetId);
          if (written !== prev) seenRollbacks.push([targetId, prev, written]);
        }
        if (seenRollbacks.length > 0) seenChecks.push({ index, seenRollbacks, snapshotPrefix: result.snapshotPrefix });
      }
      if (result && !wrote && result.snapshotExpand !== null) {
        expandChecks.push({
          index,
          expand: result.snapshotExpand,
          heals: [...heals],
          viewAfter: ctx.state.views?.get(result.snapshotExpand.targetId),
        });
      }
    }
    if (!wrote && result?.notice) notices.push(result.notice);
    if (holding && outcome.success && result && observing.pending !== null) {
      if (!outcome.text || outcome.text === "✓ Done") outcome.text = `✓ ${shownCommand.map(quoteWord).join(" ")}`;
      held = { outcome, result };
      add("batch_lines_held");
    } else if (observing.pending !== null) placeReport(await flushBatch(ctx, observing), !outcome.success);
    noteRefsRefresh(result?.snapshotExpand?.targetId ?? ctx.state.current, index, currentRefsBefore);
    settle(outcome, index);
    if (error instanceof ConnectionLost) lost = error;
    if (error instanceof OutcomeUnknown || error instanceof ConnectionLost) {
      for (const rest of runs.slice(index + 1)) {
        outcomes.push({ command: isSensitiveCommand(rest, ctx.state) ? maskSensitiveCommand(rest) : rest, success: false, result: null, error: "not run: an earlier command's outcome is unknown", code: "not_run", text: null });
      }
      break;
    }
    if (options["bail"] && (outcome.code === "dialog_blocked" || openDialog(ctx.state) !== null)) {
      flag("batch_bailed_on_dialog", true);
      for (const rest of runs.slice(index + 1)) outcomes.push({ command: isSensitiveCommand(rest, ctx.state) ? maskSensitiveCommand(rest) : rest, success: false, result: null, error: DIALOG_BAIL, code: "not_run", text: null });
      break;
    }
    if (!outcome.success && options["bail"]) break;
  }
  }
  }
  if (closing) {
    if (outcomes.length === runs.length && outcomes.every((outcome) => outcome.success)) state.closeAfterBatch = true;
    else {
      outcomes.push({
        command: ["close"],
        success: false,
        result: null,
        code: "not_run",
        text: null,
        error: "close not run: an earlier line failed or didn't run, so the session stays open",
      });
    }
  }
  const batchCap = ctx.options["full"] ? 0 : ctx.options["max_output"] === undefined || ctx.options["max_output"] === null ? OUTPUT_CAP : Number(ctx.options["max_output"]);
  const rollbackUndelivered = () => {
    for (let at = seenChecks.length - 1; at >= 0; at -= 1) {
      const check = seenChecks[at] as SeenCheck;
      for (const [targetId, prev, written] of check.seenRollbacks) restoreSeen(ctx.state, targetId, prev, written);
    }
    if (sawReadEvent && initialReads !== null) {
      ctx.state.resetReads(initialReads);
      for (const event of readLog) {
        if (event.kind === "forget") ctx.state.forgetReads(event.targetId);
        else if (event.wrote) ctx.state.rememberRead(event.key, event.origin, event.text);
      }
    }
  };
  if (expandChecks.length > 0) {
    const reachedCap = ctx.options["full"] || ctx.options["json"] || batchCap <= 0 ? 0 : batchCap;
    try {
      for (const item of expandChecks) {
        if (reachedCap > 0 && reachedCap <= item.expand.ranLimit) continue;
        if (lastSnapshotByTarget.get(item.expand.targetId) !== item.index) continue;
        const tid = item.expand.targetId;
        const commitAllowed =
          lastMutating <= item.index &&
          lastRefsByTarget.get(tid) === item.index &&
          ctx.state.views?.get(tid) === item.viewAfter;
        let expandMode: true | number | null = null;
        if (commitAllowed) expandMode = true;
        else if (lastMutating > item.index && lastRefsByTarget.get(tid) === lastMutating) {
          const refreshedGen = lastRefsGenByTarget.get(tid);
          if (refreshedGen !== undefined && refreshedGen > 0) expandMode = refreshedGen;
        }
        if (expandMode === null) continue;
        const preserveLastSnapshot = lastSnapshotLine !== item.index;
        const preserveCurrentRefs = commitAllowed && lastRefsLine !== item.index;
        const savedLastSnapshot = preserveLastSnapshot ? ctx.state.lastSnapshot : null;
        const savedCurrentRefs = preserveCurrentRefs && ctx.state.currentRefs ? [...ctx.state.currentRefs] : null;
        let expanded: Awaited<ReturnType<typeof item.expand.run>> = null;
        try {
          expanded = await item.expand.run(reachedCap, expandMode);
        } catch (error) {
          if (error instanceof ConnectionLost) {
            lost = error;
            break;
          }
          if (!(error instanceof BrowseError)) throw error;
        } finally {
          if (preserveLastSnapshot) ctx.state.lastSnapshot = savedLastSnapshot;
          if (preserveCurrentRefs && savedCurrentRefs !== null) ctx.state.currentRefs = savedCurrentRefs;
        }
        if (expanded === null) continue;
        const outcome = outcomes[item.index];
        if (outcome && outcome.success) {
          outcome.text = item.heals.length > 0 ? `${item.heals.join("\n")}\n${expanded.text || "✓ Done"}` : expanded.text;
          if (expanded.data !== undefined) outcome.result = expanded.data;
        }
        const seenCheck = seenChecks.find((check) => check.index === item.index);
        if (seenCheck) {
          seenCheck.snapshotPrefix = expanded.snapshotPrefix;
          if (expanded.seenUpdated) {
            for (const entry of seenCheck.seenRollbacks) {
              if (entry[0] === expanded.seenUpdated.targetId) entry[2] = expanded.seenUpdated.written as Seen | undefined;
            }
          }
        } else if (expanded.seenUpdated) {
          seenChecks.push({
            index: item.index,
            seenRollbacks: [[expanded.seenUpdated.targetId, expanded.seenUpdated.prev as Seen | undefined, expanded.seenUpdated.written as Seen | undefined]],
            snapshotPrefix: expanded.snapshotPrefix,
          });
        }
      }
    } catch (error) {
      rollbackUndelivered();
      throw error;
    }
  }
  compactBatchLines(outcomes, batchCap);
  const outcomeTexts = outcomes.map((outcome) => (outcome.success ? outcome.text : failedText(outcome)) || "");
  let text = outcomeTexts.join("\n\n");
  let savedWhole = false;
  let savePrefixLen = 0;
  if (options["out"]) {
    const joined = text;
    text = saveBatch(ctx, options["out"] as string, joined, outcomes);
    savedWhole = text.startsWith("✓ Saved the output");
    if (!savedWhole && text.endsWith(joined)) savePrefixLen = text.length - joined.length;
  }
  if (seenChecks.length > 0 || sawReadEvent) {
    const sanitize = (value: string) => {
      const scrubbed = redact(stripLoneSurrogates(value));
      return fromPage ? neutralize(scrubbed) : scrubbed;
    };
    const plain = savedWhole ? "" : sanitize(text);
    const cut = savedWhole || ctx.options["full"] || ctx.options["json"] ? null : cappedCutAt(plain, batchCap);
    const visibleLen = cut === null ? null : cut.cutAt;
    const savePrefix = savePrefixLen > 0 ? text.slice(0, savePrefixLen) : "";
    if (visibleLen !== null) {
      for (let at = seenChecks.length - 1; at >= 0; at -= 1) {
        const check = seenChecks[at] as SeenCheck;
        const through = savePrefix + outcomeTexts.slice(0, check.index + 1).join("\n\n");
        const snapThrough = check.snapshotPrefix !== null ? savePrefix + [...outcomeTexts.slice(0, check.index), check.snapshotPrefix].join("\n\n") : through;
        if (sanitize(snapThrough).length > visibleLen) {
          for (const [targetId, prev, written] of check.seenRollbacks) restoreSeen(ctx.state, targetId, prev, written);
        }
      }
    }
    if (sawReadEvent && initialReads !== null) {
      ctx.state.resetReads(initialReads);
      for (const event of readLog) {
        if (event.kind === "forget") {
          ctx.state.forgetReads(event.targetId);
          continue;
        }
        if (event.deferred && !event.direct) continue;
        if (!event.wrote && visibleLen !== null) {
          const through = savePrefix + outcomeTexts.slice(0, event.index + 1).join("\n\n");
          if (sanitize(through).length > visibleLen) continue;
        }
        ctx.state.rememberRead(event.key, event.origin, event.text);
      }
    }
  }
  for (const outcome of outcomes) delete outcome.text;
  const result = new Result({ results: outcomes }, text, fromPage);
  result.lost = lost;
  if (notices.length > 0) result.notice = notices.join("\n");
  const shown = ctx.state.pendingShown;
  ctx.state.pendingShown = null;
  if (shown !== null && !savedWhole && !(batchCap > 0 && pyLen(text) > batchCap)) commitShown(ctx.state, shown);
  result.batch = outcomes;
  if (outcomes.some((outcome) => !outcome.success)) result.failed = true;
  return result;
}

register("batch", cmdBatch);
hooks.closeAfterBatch = takeCloseAfterBatch;
