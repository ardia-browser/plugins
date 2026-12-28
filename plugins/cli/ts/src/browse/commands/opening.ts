import { shield } from "../cdp/cancel.ts";
import type { State } from "../state/state.ts";
import * as temptabs from "../state/temptabs.ts";

export type Opening = { activate: boolean; created?: (targetId: string) => void; closed?: (targetId: string) => void };

export async function openingTab<T>(state: State, opening: Opening, open: (created: (targetId: string) => void) => Promise<T>): Promise<T> {
  await state.connect();
  const now = () => ({ current: state.current, pinnedTarget: state.pinnedTarget, lostTab: state.lostTab });
  let before = now();
  let made: string | null = null;
  try {
    const value = await open((targetId) => {
      made = targetId;
      before = now();
      opening.created?.(targetId);
      state.tabOpening(targetId);
    });
    if (made !== null) state.tabOpened(made);
    return value;
  } catch (error) {
    const targetId = made as string | null;
    if (targetId === null) throw error;
    await shield(async () => {
      const app = state.appTabs.get(targetId);
      const closed = await temptabs.closeReserved(state, targetId).then((outcome) => outcome.closed, () => false);
      if (closed) {
        state.dropRecorded(app);
        state.forgetTarget(targetId);
        opening.closed?.(targetId);
      } else {
        temptabs.mustClose(state, targetId, true);
      }
      if (opening.activate) {
        const lostBefore = state.lostTab !== null && state.lostTab.target === before.current;
        if (state.current === targetId || (state.current === null && !lostBefore)) state.current = before.current;
        if (state.pinTab && (state.pinnedTarget === targetId || state.pinnedTarget === null)) state.pinnedTarget = before.pinnedTarget;
      }
      if (state.lostTab?.target === targetId) state.lostTab = before.lostTab;
      state.tabOpenFailed(targetId);
    });
    throw error;
  }
}
