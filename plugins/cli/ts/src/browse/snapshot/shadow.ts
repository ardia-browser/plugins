import { withSignal } from "../cdp/cancel.ts";
import { SNAPSHOT_CLOSED_HOSTS } from "../js/index.ts";
import { type Page, quiet } from "../state/page.ts";
import { record } from "../state/records.ts";
import { replayableName } from "../tokens.ts";

export const MAX_CLOSED_ROOTS = 32;
const DESCRIBE_CHUNK = 256;

export type ClosedRoot = { backend: number; frame: string };
type Looked = { roots: number[]; slots: number };

function closedRootsOfHost(node: unknown): number[] {
  const roots = record(node)["shadowRoots"];
  return (Array.isArray(roots) ? roots : []).map(record).filter((root) => root["shadowRootType"] === "closed").map((root) => Number(root["backendNodeId"]));
}

export async function withListed<T>(page: Page, frame: string, source: string, args: unknown[], use: (elements: unknown[], props: Record<string, unknown>[]) => Promise<T>): Promise<T | null> {
  const session = page.sessionFor(frame);
  const objectGroup = `ardia-listed-${replayableName()}`;
  const list = record(await page.call(source, args, { frame, byValue: false, read: true, objectGroup }))["objectId"];
  if (typeof list !== "string") return null;
  try {
    const answer = (await page.send("Runtime.getProperties", { objectId: list, ownProperties: true }, { session }))["result"];
    const props = (Array.isArray(answer) ? answer : []).map(record);
    return await use(props.filter((prop) => /^[0-9]+$/u.test(String(prop["name"]))).map((prop) => record(prop["value"])["objectId"]), props);
  } finally {
    void withSignal(null, () => page.send("Runtime.releaseObjectGroup", { objectGroup }, { session, timeout: 1, markBusy: false })).catch(() => {});
  }
}

async function closedRootsWithin(page: Page, frame: string, within: unknown, every: boolean, limit: number): Promise<Looked> {
  const session = page.sessionFor(frame);
  const seen = await withListed(page, frame, SNAPSHOT_CLOSED_HOSTS, [within, every], async (hosts, props) => {
    const slots = Number(record(props.find((prop) => prop["name"] === "slots")?.["value"])["value"] ?? 0);
    const roots: number[] = [];
    for (let start = 0; start < hosts.length && roots.length < limit; start += DESCRIBE_CHUNK) {
      const described = await Promise.all(hosts.slice(start, start + DESCRIBE_CHUNK).map((objectId) => page.send("DOM.describeNode", { objectId }, { session })));
      for (const host of described) roots.push(...closedRootsOfHost(host["node"]));
    }
    return { roots: roots.slice(0, limit), slots };
  });
  return seen ?? { roots: [], slots: 0 };
}

async function slotMatches(page: Page, frame: string): Promise<number> {
  const session = page.sessionFor(frame);
  await page.send("DOM.enable", { includeWhitespace: "none" }, { session });
  const search = await page.send("DOM.performSearch", { query: "<slot>" }, { session });
  await page.send("DOM.discardSearchResults", { searchId: search["searchId"] }, { session });
  return Number(search["resultCount"]);
}

export async function noClosedRoot(page: Page, frame: string): Promise<boolean> {
  const seen = await closedRootsWithin(page, frame, null, false, 1);
  return seen.roots.length === 0 && (await slotMatches(page, frame)) <= seen.slots;
}

async function collectClosedRoots(page: Page, frame: string, every: boolean, found: ClosedRoot[]): Promise<number> {
  const unsearched: unknown[] = [null];
  let slots = 0;
  while (unsearched.length > 0 && found.length < MAX_CLOSED_ROOTS) {
    const seen = await closedRootsWithin(page, frame, unsearched.shift(), every, MAX_CLOSED_ROOTS - found.length);
    slots += seen.slots;
    for (const backend of seen.roots) {
      found.push({ backend, frame });
      const root = await page.resolveBackend(backend, frame, "shadow root");
      if (root !== null) unsearched.push(root);
    }
  }
  return slots;
}

export async function findClosedRoots(page: Page, frame: string): Promise<ClosedRoot[]> {
  const likely: ClosedRoot[] = [];
  try {
    const slots = await collectClosedRoots(page, frame, false, likely);
    if (likely.length >= MAX_CLOSED_ROOTS || (await slotMatches(page, frame)) <= slots) return likely;
    const all: ClosedRoot[] = [];
    await collectClosedRoots(page, frame, true, all);
    return all;
  } catch (error) {
    if (!quiet(error)) throw error;
    return likely;
  }
}
