import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PREPARE_ACTION } from "../src/browse/act/pointer.ts";
import { FIELD_FACTS } from "../src/browse/act/fields.ts";
import { background } from "../src/browse/changes/background.ts";
import { NetworkWatch } from "../src/browse/changes/observe.ts";
import * as raw from "../src/browse/cdp/raw.ts";
import { dispatch } from "../src/browse/commands/all.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import { begin } from "../src/browse/metrics.ts";
import { backendsOf, CLICKABLES, fieldValues } from "../src/browse/snapshot/collect.ts";
import { type Page } from "../src/browse/state/page.ts";
import { State } from "../src/browse/state/state.ts";

type Argument = { value?: unknown };

class PageBrowser {
  readonly alive = true;
  readonly closedByUs = false;
  readonly sent: string[] = [];
  unchanged = true;
  closedRoot = false;
  label = "Save";

  readonly probedRoots: string[] = [];

  async send(method: string, params: Record<string, unknown> | null = null): Promise<Record<string, unknown>> {
    this.sent.push(method);
    await new Promise((resolve) => setImmediate(resolve));
    const object = String(params?.["objectId"] ?? "");
    if (method === "Target.attachToTarget") return { sessionId: "S1" };
    if (method === "Runtime.getProperties" && object === "HOSTS") return { result: this.closedRoot ? [{ name: "0", value: { objectId: "host" } }] : [] };
    if (method === "DOM.describeNode" && object === "host") return { node: this.divWithChildrenAndClosedRoot() };
    if (method === "DOM.resolveNode" && params?.["backendNodeId"] === 40) return { object: { objectId: "ROOT" } };
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F", url: "https://shop.example/", loaderId: "L1", securityOrigin: "https://shop.example" } } };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
    if (method === "Runtime.evaluate" && params?.["expression"] === "globalThis") return { result: { type: "object", objectId: "WORLD" } };
    if (method === "Runtime.callFunctionOn") return { result: this.call(String(params?.["functionDeclaration"]), (params?.["arguments"] as Argument[]) ?? []) };
    if (method === "Runtime.getProperties" && object === "FRESH") return { result: Array.from({ length: 20 }, (_, at) => ({ name: String(at), value: { objectId: `fresh-${at}` } })) };
    if (method === "DOM.describeNode" && object.startsWith("fresh-")) return { node: { backendNodeId: 100 + Number(object.slice(6)) } };
    if (method === "DOM.describeNode") return { node: { backendNodeId: 15, nodeName: "BUTTON" } };
    if (method === "DOM.getDocument") return { root: { nodeId: 1, backendNodeId: 10, children: this.closedRoot ? [this.divWithChildrenAndClosedRoot()] : [] } };
    if (method === "DOM.getContentQuads") return { quads: [[10, 10, 110, 10, 110, 40, 10, 40]] };
    if (method === "Accessibility.getFullAXTree") return { nodes: this.tree() };
    return {};
  }

  divWithChildrenAndClosedRoot(): Record<string, unknown> {
    return { nodeId: 2, backendNodeId: 20, localName: "div", children: [{ nodeId: 3, backendNodeId: 30 }], shadowRoots: [{ nodeId: 4, backendNodeId: 40, shadowRootType: "closed" }] };
  }

  tree(): Record<string, unknown>[] {
    return [
      { nodeId: "1", ignored: false, role: { value: "RootWebArea" }, name: { value: "Shop" }, backendDOMNodeId: 1, childIds: ["2"] },
      { nodeId: "2", parentId: "1", ignored: false, role: { value: "button" }, name: { value: this.label }, backendDOMNodeId: 15, childIds: [] },
    ];
  }

  call(source: string, args: Argument[]): Record<string, unknown> {
    if (source.includes("mayHost")) return { type: "object", objectId: (args[0] as { objectId?: string } | undefined)?.objectId === undefined ? "HOSTS" : "NONE" };
    if (source.includes("closedHosts")) {
      const root = (args[0] as { objectId?: string } | undefined)?.objectId;
      if (root !== undefined) this.probedRoots.push(root);
      return { value: { modal: false, hits: 0, hidden: 0, closedHosts: this.closedRoot && root === undefined ? 1 : 0 } };
    }
    if (source.includes("ardiaBrowseViewWatch")) return { value: args[1]?.value === true || this.unchanged };
    if (source.includes("ardiaBrowse.query")) return { type: "object", subtype: "node", objectId: "#go" };
    if (source === CLICKABLES) return { value: { known: [], hints: [], fresh: 0, title: "Shop" } };
    if (source === FIELD_FACTS) return { value: { tag: "button", editable: false, disabled: false, kind: null, shown: true } };
    if (source === PREPARE_ACTION) return { value: { connected: true, shown: true, width: 1280, height: 800, box: true, cover: null, x: 60, y: 25, counts: { mousedown: 0, mouseup: 0, click: 0, mousemove: 0 } } };
    if (source.includes("ardiaBrowseInputWatch")) return { value: { mousedown: 1, mouseup: 1, click: 1, mousemove: 1, activeFrame: false } };
    if (source.includes("globalThis[name]")) return { value: Array.from({ length: 20 }, () => 0) };
    if (source.includes("getElementsByTagName")) return { value: { count: 20, keys: [] } };
    if (source === "() => globalThis.ardiaBrowseFresh || []") return { type: "object", objectId: "FRESH" };
    if (source.includes("isConnected")) return { value: true };
    if (source.includes("visibilityState")) return { value: false };
    if (source.includes("document.title")) return { value: "Shop" };
    return { value: null };
  }

  count(method: string): number {
    return this.sent.filter((sent) => sent === method).length;
  }
}

function setup(): { state: State; browser: PageBrowser } {
  const state = new State({ session: "reads", key: "", browseFd: null, noAutoDialog: false, pinTab: false }, () => Promise.reject(new Error("unused")));
  state.instance = "I";
  state.targetInfos = new Map([["T", { targetId: "T", url: "https://shop.example/", type: "page" }]]);
  state.current = "T";
  const browser = new PageBrowser();
  state.browser = browser as never;
  return { state, browser };
}

async function onPage<T>(state: State, run: (page: Page) => Promise<T>): Promise<T> {
  return begin({ argv: ["click"] }, async () => run(await state.page("T")));
}

async function click(state: State): Promise<string> {
  return onPage(state, async () => (await dispatch(new Ctx(state, {}, "/", {}, null, "click"), "click", ["#go"])).text ?? "");
}

describe("an action reads the page only when it has to", () => {
  test("two clicks on an unchanged page read the accessibility tree three times", async () => {
    const { state, browser } = setup();
    expect(await click(state)).toContain("changes: none");
    expect(await click(state)).toContain("changes: none");
    expect(browser.count("Accessibility.getFullAXTree")).toBe(3);
    expect(browser.count("DOM.getDocument")).toBe(0);
  });

  test("a page that changed since the last action is read again before the next one", async () => {
    const { state, browser } = setup();
    await click(state);
    browser.unchanged = false;
    browser.label = "Saved";
    expect(await click(state)).toContain("changes: none");
    expect(browser.count("Accessibility.getFullAXTree")).toBe(4);
  });

  test("a view the page moved under while it was read isn't reused, even if the page moves back", async () => {
    const { state, browser } = setup();
    browser.unchanged = false;
    await click(state);
    browser.unchanged = true;
    await click(state);
    expect(browser.count("Accessibility.getFullAXTree")).toBe(4);
  });

  test("a raw cdp call makes the next action read the page again", async () => {
    const { state, browser } = setup();
    await click(state);
    await onPage(state, () => raw.send(state, "T", "Runtime.evaluate", { expression: "document.styleSheets[0].deleteRule(0)" }, 5));
    await click(state);
    expect(browser.count("Accessibility.getFullAXTree")).toBe(4);
  });

  test("a closed shadow root makes the next action read the page again, without reading the whole document", async () => {
    const { state, browser } = setup();
    browser.closedRoot = true;
    await click(state);
    await click(state);
    expect(browser.count("Accessibility.getFullAXTree")).toBe(4);
    expect(browser.count("DOM.getDocument")).toBe(0);
  });
});

describe("a snapshot looks into closed shadow roots by asking only about their hosts", () => {
  test("the root is probed and the whole document is never read", async () => {
    const { state, browser } = setup();
    browser.closedRoot = true;
    await onPage(state, async () => dispatch(new Ctx(state, {}, "/", {}, null, "snapshot"), "snapshot", []));
    expect(browser.probedRoots).toEqual(["ROOT"]);
    expect(browser.count("DOM.getDocument")).toBe(0);
  });
});

function pageWorld(field: { value: string }) {
  const document = { title: "T", styleSheets: [], adoptedStyleSheets: [], getAnimations: () => [], addEventListener() {}, removeEventListener() {}, querySelectorAll: (selector: string) => (selector === "input,textarea,select" ? [field] : []) };
  const world = {};
  const script = (name: string) =>
    new Function("globalThis", "window", "document", "location", "matchMedia", "MutationObserver", `const { scrollX = 0, scrollY = 0, innerWidth = 1, innerHeight = 1, devicePixelRatio = 1 } = {}; return ${readFileSync(join(import.meta.dir, "../src/browse/js", name), "utf8")}`)(
      world,
      document,
      document,
      { href: "https://shop.example/" },
      () => ({ matches: false }),
      class { observe() {} disconnect() {} takeRecords() { return []; } },
    ) as (...args: unknown[]) => unknown;
  const page = {
    resolveBackend: async () => field,
    call: async (source: string, args: unknown[]) => (new Function("globalThis", `return (${source})`)(world) as (...found: unknown[]) => unknown)(...args),
  } as unknown as Page;
  const node = { backend: 1, frame: "F", value: "", children: [], props: new Map<string, unknown>([["inputType", "text"]]) };
  return {
    watch: script("changes.view-watch.js.txt"),
    readField: () => fieldValues(page, [node as never], true),
  };
}

describe("a view is reused only while the page holds what was read", () => {
  test("a field that changed for the read and changed back spoils the watch", async () => {
    const field = { value: "A", validity: { valid: true } };
    const page = pageWorld(field);
    expect(page.watch("t", true)).toBe(true);
    await page.readField();
    expect(page.watch("t", false)).toBe(true);

    expect(page.watch("u", true)).toBe(true);
    field.value = "B";
    await page.readField();
    field.value = "A";
    expect(page.watch("u", false)).toBe(false);
  });
});

describe("an element lookup asks only for the elements it needs", () => {
  test("finding the IDs of twenty new elements captures no DOM snapshot", async () => {
    const { state, browser } = setup();
    const ids = await onPage(state, (page) => backendsOf(page, "F", "ardiaBrowseScopeElements", 20));
    expect(ids).toEqual(Array.from({ length: 20 }, (_, at) => 100 + at));
    expect(browser.count("DOMSnapshot.captureSnapshot")).toBe(0);
  });
});

describe("a playing video doesn't hold an action up", () => {
  test("a pending segment or playlist fetch is background traffic", async () => {
    const page = { state: { listeners: [] as unknown[] }, networkOn: true, networkWatched: false } as unknown as Page;
    const watch = new NetworkWatch(page);
    await watch.start();
    watch.listener(page, "Network.requestWillBeSent", { requestId: "1", type: "Fetch", request: { url: "https://cdn.example/video/seg-12.m4s", method: "GET" } });
    watch.listener(page, "Network.requestWillBeSent", { requestId: "2", type: "XHR", request: { url: "https://cdn.example/video/live.m3u8?token=a", method: "GET" } });
    expect(watch.busy()).toBe(false);
    await watch.stop();
    expect(background("Fetch", "https://cdn.example/video/manifest.mpd")).toBe(true);
    expect(background("XHR", "https://cdn.example/hls/fileSequence12.ts")).toBe(true);
    expect(background("XHR", "https://cdn.example/hls/720p_003.ts")).toBe(true);
    expect(background("Fetch", "https://playground.example/src/vec3.ts")).toBe(false);
    expect(background("Fetch", "https://playground.example/src/vec-3.ts")).toBe(false);
    expect(background("Fetch", "https://playground.example/src/chunk.ts")).toBe(false);
    expect(background("XHR", "https://cdn.example/hls/seg-7.ts")).toBe(true);
    expect(background("XHR", "https://cdn.example/hls/0.ts")).toBe(true);
    expect(background("Fetch", "https://playground.example/lib/lib.es2015.d.ts")).toBe(false);
    expect(background("Fetch", "https://shop.example/api/upload.m4s", "POST")).toBe(false);
  });
});
