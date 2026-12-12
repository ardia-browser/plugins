import { sleep } from "../cdp/cancel.ts";
import { BrowseError, ConnectionLost } from "../daemon-errors.ts";
import { CHANGES_STILL } from "../js/index.ts";
import { collect, collectedIdentity } from "../snapshot/collect.ts";
import type { Node } from "../snapshot/tree.ts";
import type { Page } from "../state/page.ts";
import { secretVersion } from "../state/secrets.ts";
import type { State } from "../state/state.ts";
import type { View } from "./report.ts";
import { viewFrame } from "./views.ts";

const MAX_FRAMES = 12;
const PROBE_TIMEOUT = 0.5;

type Mark = { loader: string | null; session: string | null; content: string; focuses: number };
export type Marks = Map<string, Mark>;
type Still = { view: View; frame: string; marks: Marks; secrets: number };

const STILLS = new WeakMap<Page, Still>();

async function marksOf(page: Page, frames: readonly string[], flush = false): Promise<Marks | null> {
  const marks: Marks = new Map();
  const asked = Promise.all(
    frames.map(async (frame) => {
      const loader = page.loader(frame);
      const session = page.sessionFor(frame);
      const found = await page.call(CHANGES_STILL, [flush], { frame, read: true, timeout: PROBE_TIMEOUT });
      if (!Array.isArray(found)) return;
      const [content, focuses] = found as unknown[];
      if (typeof content === "string" && typeof focuses === "number") marks.set(frame, { loader, session, content, focuses });
    }),
  );
  try {
    if ((await Promise.race([asked, sleep(PROBE_TIMEOUT)])) === undefined) return null;
  } catch (error) {
    if (error instanceof ConnectionLost || !(error instanceof BrowseError)) throw error;
    return null;
  }
  return marks;
}

function unmoved(mark: Mark | undefined, later: Mark | undefined): boolean {
  return mark !== undefined && later !== undefined && mark.content === later.content && mark.focuses === later.focuses;
}

export async function markPage(page: Page): Promise<Marks | null> {
  const frames = [...page.frames.keys()];
  return frames.length > MAX_FRAMES ? null : marksOf(page, frames);
}

export function keepStill(state: State, page: Page, nodes: Node[], view: View, marks: Marks | null): void {
  STILLS.delete(page);
  const read = collectedIdentity.get(nodes);
  if (marks === null || read === undefined) return;
  const seen: Marks = new Map();
  for (const [frame, { loader, session }] of read) {
    const mark = marks.get(frame);
    if (mark === undefined || mark.loader !== loader || mark.session !== session) return;
    seen.set(frame, mark);
  }
  STILLS.set(page, { view, frame: viewFrame(state, page), marks: seen, secrets: secretVersion(state) });
}

export async function stillView(state: State, page: Page): Promise<View | null> {
  const still = STILLS.get(page);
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
  return [...still.marks].every(([frame, mark]) => unmoved(mark, now.get(frame))) ? still.view : null;
}

export type Read = { nodes: Node[]; marks: Marks | null };

export async function readPage(state: State, page: Page): Promise<Read> {
  const marks = await markPage(page);
  return { nodes: await collect(state, page), marks };
}

export async function contentWatch(page: Page): Promise<() => Promise<boolean>> {
  const before = await markPage(page);
  return async () => {
    if (before === null || before.size !== page.frames.size) return false;
    const now = await markPage(page);
    return now !== null && now.size === before.size && [...before].every(([frame, mark]) => now.get(frame)?.content === mark.content);
  };
}

const WASTED = new WeakSet<Page>();

export class ReadAhead {
  private early: Promise<Read | null> | null = null;
  private readonly allowed: boolean;

  constructor(
    private readonly state: State,
    private readonly page: Page,
    readonly after: number,
  ) {
    this.allowed = !WASTED.delete(page);
  }

  begin(): void {
    if (this.allowed) this.early ??= this.read().catch(() => null);
  }

  private async read(): Promise<Read | null> {
    const marks = await markPage(this.page);
    if (marks === null || marks.size !== this.page.frames.size) return null;
    return { nodes: await collect(this.state, this.page), marks };
  }

  async take(): Promise<Read | null> {
    if (this.early === null) return null;
    const read = await this.current(await this.early);
    if (read === null) WASTED.add(this.page);
    return read;
  }

  private async current(read: Read | null): Promise<Read | null> {
    if (!read?.marks) return null;
    const identity = collectedIdentity.get(read.nodes);
    if (identity === undefined) return null;
    const now = await marksOf(this.page, [...identity.keys()], true);
    const same = [...identity].every(([frame, { loader, session }]) => {
      const mark = read.marks?.get(frame);
      const later = now?.get(frame);
      return unmoved(mark, later) && [mark, later].every((at) => at?.loader === loader && at.session === session);
    });
    return same ? read : null;
  }
}
