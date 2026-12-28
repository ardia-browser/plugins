import { randomUUID } from "node:crypto";
import { withSignal } from "../cdp/cancel.ts";
import { SNAPSHOT_CLOSED_HOSTS } from "../js/index.ts";
import { type Page, quiet } from "../state/page.ts";
import { record } from "../state/records.ts";

export const MAX_CLOSED_ROOTS = 32;
const DESCRIBE_CHUNK = 256;

export type ClosedRoot = { backend: number; frame: string };

function closedRootsOfHost(node: unknown): number[] {
  const roots = record(node)["shadowRoots"];
  return (Array.isArray(roots) ? roots : []).map(record).filter((root) => root["shadowRootType"] === "closed").map((root) => Number(root["backendNodeId"]));
}

async function closedRootsWithin(page: Page, frame: string, within: unknown, limit: number): Promise<number[]> {
  const session = page.sessionFor(frame);
  const objectGroup = `ardia-closed-hosts-${randomUUID()}`;
  const list = record(await page.call(SNAPSHOT_CLOSED_HOSTS, [within], { frame, byValue: false, read: true, objectGroup }))["objectId"];
  if (typeof list !== "string") return [];
  try {
    const props = (await page.send("Runtime.getProperties", { objectId: list, ownProperties: true }, { session }))["result"];
    const hosts = (Array.isArray(props) ? props : []).map(record).filter((prop) => /^[0-9]+$/u.test(String(prop["name"]))).map((prop) => record(prop["value"])["objectId"]);
    const found: number[] = [];
    for (let start = 0; start < hosts.length && found.length < limit; start += DESCRIBE_CHUNK) {
      const described = await Promise.all(hosts.slice(start, start + DESCRIBE_CHUNK).map((objectId) => page.send("DOM.describeNode", { objectId }, { session })));
      for (const answer of described) found.push(...closedRootsOfHost(answer["node"]));
    }
    return found.slice(0, limit);
  } finally {
    void withSignal(null, () => page.send("Runtime.releaseObjectGroup", { objectGroup }, { session, timeout: 1, markBusy: false })).catch(() => {});
  }
}

export async function noClosedRoot(page: Page, frame: string): Promise<boolean> {
  return (await closedRootsWithin(page, frame, null, 1)).length === 0;
}

export async function findClosedRoots(page: Page, frame: string): Promise<ClosedRoot[]> {
  const found: ClosedRoot[] = [];
  const unsearched: unknown[] = [null];
  try {
    while (unsearched.length > 0 && found.length < MAX_CLOSED_ROOTS) {
      for (const backend of await closedRootsWithin(page, frame, unsearched.shift(), MAX_CLOSED_ROOTS - found.length)) {
        found.push({ backend, frame });
        const root = await page.resolveBackend(backend, frame, "shadow root");
        if (root !== null) unsearched.push(root);
      }
    }
  } catch (error) {
    if (!quiet(error)) throw error;
  }
  return found;
}
