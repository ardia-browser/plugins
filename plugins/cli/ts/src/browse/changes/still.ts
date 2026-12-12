import { BrowseError, ConnectionLost } from "../daemon-errors.ts";
import { CHANGES_STILL } from "../js/index.ts";
import { collectedIdentity } from "../snapshot/collect.ts";
import type { Node } from "../snapshot/tree.ts";
import type { Page } from "../state/page.ts";
import { secretVersion } from "../state/secrets.ts";
import type { State } from "../state/state.ts";
import type { View } from "./report.ts";
import { viewFrame } from "./views.ts";

const MAX_FRAMES = 12;
const PROBE_TIMEOUT = 0.5;

type Mark = { loader: string | null; session: string | null; token: string };
export type Marks = Map<string, Mark>;
type Still = { view: View; frame: string; marks: Marks; secrets: number };

const STILLS = new WeakMap<State, Map<string, Still>>();

async function marksOf(page: Page, frames: readonly string[]): Promise<Marks | null> {
  const marks: Marks = new Map();
  try {
    await Promise.all(
      frames.map(async (frame) => {
        const loader = page.loader(frame);
        const session = page.sessionFor(frame);
        const token = await page.call(CHANGES_STILL, [], { frame, read: true, timeout: PROBE_TIMEOUT });
        if (typeof token === "string") marks.set(frame, { loader, session, token });
      }),
    );
  } catch (error) {
    if (error instanceof ConnectionLost || !(error instanceof BrowseError)) throw error;
    return null;
  }
  return marks;
}

export async function markPage(page: Page): Promise<Marks | null> {
  const frames = [...page.frames.keys()];
  return frames.length > MAX_FRAMES ? null : marksOf(page, frames);
}

export function keepStill(state: State, page: Page, nodes: Node[], view: View, marks: Marks | null): void {
  let stills = STILLS.get(state);
  if (stills === undefined) {
    stills = new Map();
    STILLS.set(state, stills);
  }
  stills.delete(page.targetId);
  const read = collectedIdentity.get(nodes);
  if (marks === null || read === undefined) return;
  const seen: Marks = new Map();
  for (const [frame, { loader, session }] of read) {
    const mark = marks.get(frame);
    if (mark === undefined || mark.loader !== loader || mark.session !== session) return;
    seen.set(frame, mark);
  }
  stills.set(page.targetId, { view, frame: viewFrame(state, page), marks: seen, secrets: secretVersion(state) });
}

export async function stillView(state: State, page: Page): Promise<View | null> {
  const still = STILLS.get(state)?.get(page.targetId);
  if (still === undefined) return null;
  const current = () =>
    still.secrets === secretVersion(state) &&
    still.frame === viewFrame(state, page) &&
    still.view.url === page.url &&
    [...still.marks].every(([frame, mark]) => page.frames.has(frame) && page.loader(frame) === mark.loader && page.sessionFor(frame) === mark.session);
  await page.refreshFrames();
  if (!current()) return null;
  const now = await marksOf(page, [...still.marks.keys()]);
  if (now === null || !current()) return null;
  return [...still.marks].every(([frame, mark]) => now.get(frame)?.token === mark.token) ? still.view : null;
}
