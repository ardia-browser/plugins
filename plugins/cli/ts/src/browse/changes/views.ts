import { BrowseError, CdpTimeout, ConnectionLost } from "../daemon-errors.ts";
import { CHANGES_VIEW_WATCH } from "../js/index.ts";
import { collect, collectedTitles } from "../snapshot/collect.ts";
import { noClosedRoot, withListed } from "../snapshot/shadow.ts";
import type { Node } from "../snapshot/tree.ts";
import type { Page } from "../state/page.ts";
import { quiet } from "../state/page.ts";
import { secretVersion } from "../state/secrets.ts";
import type { State } from "../state/state.ts";
import { replayableName } from "../tokens.ts";
import { containersOf, entriesOf, type Report, type View } from "./report.ts";

const SHOWN = new WeakMap<State, Map<string, string>>();

export function shownOf(state: State): Map<string, string> {
  let shown = SHOWN.get(state);
  if (shown === undefined) {
    shown = new Map();
    SHOWN.set(state, shown);
  }
  return shown;
}

export function viewFrame(state: State, page: Page): string {
  return (state.frameFor(page) || page.mainFrame) as string;
}

export type ViewWatch = { token: string; session: string | null; mutationSends: number; rawSends: number; secrets: number; internals: string };

const DEFINED_ELEMENTS = "(most) => { const roots = [document]; const found = []; for (let at = 0; at < roots.length; at += 1) for (const el of roots[at].querySelectorAll('*')) { if (el.shadowRoot) roots.push(el.shadowRoot); if (el.localName.includes('-') && el.matches(':defined') && found.push(el) > most) return null; } return found; }";
const AX_CHUNK = 256;
const MAX_ASKED_ELEMENTS = 2000;

async function elementSemantics(page: Page, frame: string): Promise<string | null> {
  const session = page.sessionFor(frame);
  return withListed(page, frame, DEFINED_ELEMENTS, [MAX_ASKED_ELEMENTS], async (elements) => {
    const shown: unknown[] = [];
    for (let start = 0; start < elements.length; start += AX_CHUNK) {
      const chunk = elements.slice(start, start + AX_CHUNK);
      shown.push(...(await Promise.all(chunk.map((objectId) => page.send("Accessibility.getPartialAXTree", { objectId, fetchRelatives: false }, { session })))));
    }
    return JSON.stringify(shown);
  });
}

async function optional<T>(work: () => Promise<T>): Promise<T | null> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ConnectionLost || error instanceof CdpTimeout || !(error instanceof BrowseError)) throw error;
    return null;
  }
}

async function watched(page: Page, frame: string, token: string, arm: boolean): Promise<boolean> {
  return (await page.call(CHANGES_VIEW_WATCH, [token, arm], { frame, read: true })) === true;
}

export async function watchView(state: State, page: Page): Promise<ViewWatch | null> {
  if (page.frames.size > 1) return null;
  const watch = { token: replayableName(), session: page.session, mutationSends: page.mutationSends, rawSends: state.rawSends, secrets: secretVersion(state) };
  const frame = viewFrame(state, page);
  const internals = await optional(async () => ((await watched(page, frame, watch.token, true)) ? elementSemantics(page, frame) : null));
  return internals === null ? null : { ...watch, internals };
}

export async function heldWhileRead(state: State, page: Page, watch: ViewWatch | null): Promise<ViewWatch | null> {
  if (watch === null) return null;
  try {
    return (await watched(page, viewFrame(state, page), watch.token, false)) ? watch : null;
  } catch (error) {
    if (!quiet(error)) throw error;
    return null;
  }
}

export async function viewUnchanged(state: State, page: Page, watch: ViewWatch): Promise<boolean> {
  if (page.frames.size > 1 || page.session !== watch.session) return false;
  if (page.mutationSends !== watch.mutationSends || state.rawSends !== watch.rawSends || secretVersion(state) !== watch.secrets) return false;
  const frame = viewFrame(state, page);
  return (await optional(async () => (await watched(page, frame, watch.token, false)) && (await noClosedRoot(page, frame)) && (await elementSemantics(page, frame)) === watch.internals)) === true;
}

export async function titleOf(page: Page): Promise<string> {
  let title: unknown;
  try {
    title = await page.call("() => document.title", [], { frame: page.mainFrame, read: true });
  } catch (error) {
    if (!quiet(error)) throw error;
    return "";
  }
  return typeof title === "string" ? title : "";
}

export async function view(state: State, page: Page, nodes: Node[] | null = null): Promise<View> {
  const seen = nodes ?? (await collect(state, page));
  return {
    target: page.targetId,
    loader: page.loader(viewFrame(state, page)) || "",
    url: page.url,
    title: collectedTitles.get(seen) ?? (await titleOf(page)),
    entries: entriesOf(seen),
    containers: containersOf(seen),
  };
}

export async function remember(state: State, page: Page, nodes: Node[]): Promise<View> {
  const seen = await view(state, page, nodes);
  state.views.set(page.targetId, seen);
  return seen;
}

export function viewOf(state: State, page: Page, nodes: Node[], title: string): View {
  return {
    target: page.targetId,
    loader: page.loader(viewFrame(state, page)) || "",
    url: page.url,
    title,
    entries: entriesOf(nodes),
    containers: containersOf(nodes),
  };
}

export function noteShown(state: State, seen: View): void {
  const shown = shownOf(state);
  for (const row of seen.entries) shown.set(row.ref, row.line);
}

function exposedRows(report: Report): { exposed: Report["added"]; exposedSet: Set<string> | null } {
  const chromePrefix = report.chromePrefix ?? 0;
  const chromeSuffix = report.chromeSuffix ?? 0;
  const chromeCount = chromePrefix + chromeSuffix;
  const folded = chromeCount > 0 && chromeCount < report.added.length;
  const exposed = folded ? report.added.slice(chromePrefix, report.added.length - chromeSuffix) : report.added;
  return { exposed, exposedSet: folded ? new Set(exposed.map((row) => row.ref)) : null };
}

export function markBack(state: State, report: Report): void {
  const shown = shownOf(state);
  report.back = exposedRows(report).exposed.filter((row) => shown.get(row.ref) === row.line).map((row) => row.ref);
}

export function noteShownRows(state: State, report: Report, after: View): void {
  const shown = shownOf(state);
  const { exposedSet } = exposedRows(report);
  for (const row of after.entries) {
    if (exposedSet === null || exposedSet.has(row.ref)) shown.set(row.ref, row.line);
  }
}

export function markShown(state: State, report: Report, after: View): void {
  markBack(state, report);
  noteShownRows(state, report, after);
}

export function previous(state: State, page: Page): View | null {
  const seen = state.views.get(page.targetId) as View | undefined;
  if (seen === undefined || seen.loader !== (page.loader(viewFrame(state, page)) || "")) return null;
  return seen;
}
