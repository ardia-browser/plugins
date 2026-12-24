import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import vm from "node:vm";
import { expectInput } from "../src/browse/act/common.ts";
import { BrowseError } from "../src/browse/daemon-errors.ts";
import { PAGE_DRAWS, PAGE_FIRST_FRAME } from "../src/browse/js/index.ts";
import { FakeRenderer } from "./m3/act-fakes.ts";

type Doc = { paints: number; age: number; responseStart?: number };

function pageScript(source: string, doc: Doc, globals: Record<string, unknown> = {}) {
  const observers = new Set<() => void>();
  const started = performance.now();
  const context = vm.createContext({
    setTimeout,
    clearTimeout,
    performance: {
      now: () => doc.age + performance.now() - started,
      getEntriesByType: (type: string) => (type === "paint" ? Array.from({ length: doc.paints }, () => ({})) : [{ responseStart: doc.responseStart ?? 0 }]),
    },
    PerformanceObserver: class {
      constructor(readonly seen: () => void) {}
      observe() {
        observers.add(this.seen);
      }
      disconnect() {
        observers.delete(this.seen);
      }
    },
    ...globals,
  });
  const run = vm.runInContext(`(${source})`, context) as (limit: number) => Promise<unknown>;
  const paint = () => {
    doc.paints += 1;
    for (const seen of [...observers]) seen();
  };
  return { run, paint, observers };
}

class HeldPage extends FakeRenderer {
  asked = 0;
  drawing = "drawing";
  delivers = true;
  draw: () => void = () => {};
  private readonly drawn = new Promise<void>((resolve) => {
    this.draw = resolve;
  });

  override async call(fn: string, args: unknown[] = []): Promise<unknown> {
    if (fn === PAGE_FIRST_FRAME) {
      this.asked += 1;
      await this.drawn;
      return true;
    }
    if (fn === PAGE_DRAWS) return this.drawing;
    return super.call(fn, args);
  }

  override async send(method: string, given: Record<string, unknown> | null = null): Promise<Record<string, unknown>> {
    const before = { ...this.counts };
    const answer = await super.send(method, given);
    if (!this.delivers) Object.assign(this.counts, before);
    return answer;
  }

  press() {
    return expectInput(this.page, "F", () => this.input.gesture("press", () => this.input.pressCombo("Enter", false, false, false, false)), { keydown: 1 }, "The key press");
  }
}

describe("input waits for a new page's first frame", () => {
  test("a key isn't sent until the page has drawn, and each document is asked once", async () => {
    const page = new HeldPage();
    const pressed = page.press();
    await Bun.sleep(30);
    expect(page.asked).toBe(1);
    expect(page.calls()).toEqual([]);
    page.draw();
    await pressed;
    expect(page.calls().map(([, kind]) => kind)).toEqual(["keyDown", "keyUp"]);
    await page.press();
    expect(page.asked).toBe(1);
    (page.frames.get("F") as { loader: string }).loader = "L2";
    await page.press();
    expect(page.asked).toBe(2);
  });

  test("lost input on a page that draws no frames keeps its code and names the reason", async () => {
    const page = new HeldPage();
    page.draw();
    page.delivers = false;
    const drawing = (await page.press().catch((error: unknown) => error)) as BrowseError;
    expect(drawing.code).toBe("input_not_delivered");
    expect(drawing.data).toEqual({ missing: ["keydown"] });
    expect(drawing.message).toContain("an overlay");
    page.drawing = "stopped";
    const stopped = (await page.press().catch((error: unknown) => error)) as BrowseError;
    expect(stopped.code).toBe("input_not_delivered");
    expect(stopped.data).toEqual({ missing: ["keydown"], reason: "no_frames" });
    expect(stopped.message).toContain("isn't drawing frames");
    expect(stopped.message).not.toContain("overlay");
  });
});

describe("the page's side of the wait", () => {
  test("a page that has drawn answers at once", async () => {
    const { run, observers } = pageScript(PAGE_FIRST_FRAME, { paints: 1, age: 10 });
    expect(await run(60_000)).toBe(true);
    expect(observers.size).toBe(0);
  });

  test("a new page answers when its first frame is shown", async () => {
    const { run, paint, observers } = pageScript(PAGE_FIRST_FRAME, { paints: 0, age: 10 });
    let answer: unknown = "waiting";
    const asked = run(60_000).then((value) => (answer = value));
    await Bun.sleep(20);
    expect(answer).toBe("waiting");
    paint();
    await asked;
    expect(answer).toBe(true);
    expect(observers.size).toBe(0);
  });

  test("the wait ends with the browser's own limit, counted from the answer to the navigation", async () => {
    expect(await pageScript(PAGE_FIRST_FRAME, { paints: 0, age: 5000 }).run(4500)).toBe(false);
    const slow = pageScript(PAGE_FIRST_FRAME, { paints: 0, age: 5000, responseStart: 4950 });
    const started = performance.now();
    expect(await slow.run(100)).toBe(false);
    expect(performance.now() - started).toBeGreaterThanOrEqual(40);
    expect(slow.observers.size).toBe(0);
  });

  test("the frame probe tells a drawing page from one that stands still", async () => {
    const doc = { paints: 1, age: 10 };
    expect(await pageScript(PAGE_DRAWS, doc, { requestAnimationFrame: (frame: () => void) => setTimeout(frame, 1) }).run(60_000)).toBe("drawing");
    expect(await pageScript(PAGE_DRAWS, doc, { requestAnimationFrame: () => 0 }).run(10)).toBe("stopped");
  });
});
