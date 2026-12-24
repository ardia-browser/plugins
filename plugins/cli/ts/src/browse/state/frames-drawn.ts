import { BrowseError, ConnectionLost } from "../daemon-errors.ts";
import { PAGE_DRAWS, PAGE_FIRST_FRAME } from "../js/index.ts";
import type { Page } from "./page.ts";

const INPUT_HELD_MS = 4500;
const DRAW_PROBE_MS = 400;
export const NOT_DRAWING =
  "the page isn't drawing frames right now, and until a new page has drawn its first one the browser holds back clicks and keys. " +
  "On a Mac that can happen while the screen is locked or the display is asleep: unlock it or wake the display, then try again";

const ready = new WeakMap<Page, string>();

export async function firstFrame(page: Page): Promise<void> {
  const loader = page.loader(page.mainFrame);
  if (loader === null || ready.get(page) === loader) return;
  try {
    await page.call(PAGE_FIRST_FRAME, [INPUT_HELD_MS], { frame: page.mainFrame, read: true });
  } catch (error) {
    if (error instanceof BrowseError && !(error instanceof ConnectionLost)) return;
    throw error;
  }
  if (page.loader(page.mainFrame) === loader) ready.set(page, loader);
}

export const NO_FRAMES = "no_frames";

export async function notDrawing(page: Page): Promise<boolean> {
  try {
    return (await page.call(PAGE_DRAWS, [DRAW_PROBE_MS], { frame: page.mainFrame, read: true, timeout: 2 })) === "stopped";
  } catch (error) {
    if (error instanceof BrowseError && !(error instanceof ConnectionLost)) return false;
    throw error;
  }
}
