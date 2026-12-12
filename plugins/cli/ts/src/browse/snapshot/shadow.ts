import { CdpError } from "../daemon-errors.ts";
import type { Page } from "../state/page.ts";
import { record } from "../state/records.ts";
import { tokenHex } from "../tokens.ts";

export const MAX_CLOSED_ROOTS = 32;
const HOSTS_AT_ONCE = 200;
const CLOSED_HOSTS = "() => { const hosts = globalThis.ardiaBrowseClosedHosts || []; globalThis.ardiaBrowseClosedHosts = null; return hosts; }";

export function closedRootOf(host: Record<string, unknown>): number | null {
  for (const item of Array.isArray(host["shadowRoots"]) ? host["shadowRoots"] : []) {
    const root = record(item);
    if (root["shadowRootType"] === "closed" && typeof root["backendNodeId"] === "number") return root["backendNodeId"];
  }
  return null;
}

export async function probedClosedRoots(page: Page, frame: string): Promise<number[]> {
  const session = page.sessionFor(frame);
  const objectGroup = `ardia-closed-hosts-${tokenHex(6)}`;
  try {
    const hosts = record(await page.call(CLOSED_HOSTS, [], { frame, byValue: false, read: true, objectGroup }));
    if (typeof hosts["objectId"] !== "string") return [];
    const props = await page.send("Runtime.getProperties", { objectId: hosts["objectId"], ownProperties: true }, { session });
    const objectIds: string[] = [];
    for (const item of Array.isArray(props["result"]) ? props["result"] : []) {
      const prop = record(item);
      const objectId = record(prop["value"])["objectId"];
      if (/^[0-9]+$/u.test(String(prop["name"] ?? "")) && typeof objectId === "string") objectIds.push(objectId);
    }
    const roots: number[] = [];
    for (let at = 0; at < objectIds.length && roots.length < MAX_CLOSED_ROOTS; at += HOSTS_AT_ONCE) {
      const found = await Promise.all(
        objectIds.slice(at, at + HOSTS_AT_ONCE).map(async (objectId) => {
          try {
            return closedRootOf(record((await page.send("DOM.describeNode", { objectId }, { session }))["node"]));
          } catch (error) {
            if (error instanceof CdpError) return null;
            throw error;
          }
        }),
      );
      roots.push(...found.filter((backend) => backend !== null));
    }
    return roots.slice(0, MAX_CLOSED_ROOTS);
  } finally {
    page.send("Runtime.releaseObjectGroup", { objectGroup }, { session }).catch(() => {});
  }
}
