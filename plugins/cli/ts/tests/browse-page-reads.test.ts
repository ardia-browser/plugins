import { describe, expect, test } from "bun:test";
import { PREPARE_ACTION } from "../src/browse/act/pointer.ts";
import { FIELD_FACTS } from "../src/browse/act/fields.ts";
import { background } from "../src/browse/changes/background.ts";
import { NetworkWatch } from "../src/browse/changes/observe.ts";
import { dispatch } from "../src/browse/commands/all.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import { begin } from "../src/browse/metrics.ts";
import { backendsOf, CLICKABLES } from "../src/browse/snapshot/collect.ts";
import { Prober } from "../src/browse/snapshot/probe.ts";
import { type Page } from "../src/browse/state/page.ts";
import { State } from "../src/browse/state/state.ts";

type Argument = { value?: unknown; objectId?: string };

class PageBrowser {
  readonly alive = true;
  readonly closedByUs = false;
  readonly sent: string[] = [];
  unchanged = true;
  label = "Save";

  async send(method: string, params: Record<string, unknown> | null = null): Promise<Record<string, unknown>> {
    this.sent.push(method);
    await new Promise((resolve) => setImmediate(resolve));
    const object = String(params?.["objectId"] ?? "");
    if (method === "Target.attachToTarget") return { sessionId: "S1" };
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F", url: "https://shop.example/", loaderId: "L1", securityOrigin: "https://shop.example" } } };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
    if (method === "Runtime.evaluate" && params?.["expression"] === "globalThis") return { result: { type: "object", objectId: "WORLD" } };
    if (method === "Runtime.callFunctionOn") return { result: this.call(String(params?.["functionDeclaration"]), (params?.["arguments"] as Argument[]) ?? []) };
    if (method === "Runtime.getProperties" && object === "FRESH") return { result: Array.from({ length: 20 }, (_, at) => ({ name: String(at), value: { objectId: `fresh-${at}` } })) };
    if (method === "Runtime.getProperties" && object.startsWith("hosts-in-")) return { result: [{ name: "0", value: { objectId: `host-in-${object.slice(9)}` } }] };
    if (method === "DOM.describeNode" && object.startsWith("fresh-")) return { node: { backendNodeId: 100 + Number(object.slice(6)) } };
    if (method === "DOM.describeNode" && object.startsWith("host-in-")) return { node: this.host(object.slice(8) === "document" ? 50 : 70) };
    if (method === "DOM.describeNode") return { node: { backendNodeId: 15, nodeName: "BUTTON" } };
    if (method === "DOM.resolveNode") return { object: { objectId: `root-${String(params?.["backendNodeId"])}` } };
    if (method === "DOM.getDocument") return { root: { nodeId: 1, backendNodeId: 10, children: [this.host(50, [this.host(70)])] } };
    if (method === "DOM.getContentQuads") return { quads: [[10, 10, 110, 10, 110, 40, 10, 40]] };
    if (method === "Accessibility.getFullAXTree") return { nodes: this.tree() };
    return {};
  }

  host(root: number, inside: Record<string, unknown>[] = []): Record<string, unknown> {
    return { nodeId: root - 1, backendNodeId: root - 1, shadowRoots: [{ nodeId: root, backendNodeId: root, shadowRootType: "closed", children: inside }] };
  }

  tree(): Record<string, unknown>[] {
    return [
      { nodeId: "1", ignored: false, role: { value: "RootWebArea" }, name: { value: "Shop" }, backendDOMNodeId: 1, childIds: ["2"] },
      { nodeId: "2", parentId: "1", ignored: false, role: { value: "button" }, name: { value: this.label }, backendDOMNodeId: 15, childIds: [] },
    ];
  }

  call(source: string, args: Argument[]): Record<string, unknown> {
    const scope = args[0]?.objectId ?? "";
    if (source.includes("ardiaBrowseViewWatch")) return { value: this.unchanged ? 0 : -1 };
    if (source.includes("ardiaBrowse.query")) return { type: "object", subtype: "node", objectId: "#go" };
    if (source === CLICKABLES) return { value: { known: [], hints: [], fresh: 0, title: "Shop" } };
    if (source === FIELD_FACTS) return { value: { tag: "button", editable: false, disabled: false, kind: null, shown: true } };
    if (source === PREPARE_ACTION) return { value: { connected: true, shown: true, width: 1280, height: 800, box: true, cover: null, x: 60, y: 25, counts: { mousedown: 0, mouseup: 0, click: 0, mousemove: 0 } } };
    if (source.includes("ardiaBrowseInputWatch")) return { value: { mousedown: 1, mouseup: 1, click: 1, mousemove: 1, activeFrame: false } };
    if (source.includes("ardiaBrowseScopeElements") && source.includes("closedHosts")) return { value: { modal: false, hits: 0, hidden: 0, closedHosts: scope === "root-70" ? 0 : 1, hosts: scope || "document" } };
    if (source.includes("globalThis.ardiaBrowseClosedHosts")) return { type: "object", objectId: `hosts-in-${this.scopes.shift()}` };
    if (source.includes("globalThis[name]")) return { value: Array.from({ length: 20 }, () => 0) };
    if (source.includes("getElementsByTagName")) return { value: { count: 20, keys: [] } };
    if (source === "() => globalThis.ardiaBrowseFresh || []") return { type: "object", objectId: "FRESH" };
    if (source.includes("isConnected")) return { value: true };
    if (source.includes("visibilityState")) return { value: false };
    if (source.includes("document.title")) return { value: "Shop" };
    return { value: null };
  }

  scopes: string[] = ["document", "root-50"];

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
  });

  test("a page that changed since the last action is read again before the next one", async () => {
    const { state, browser } = setup();
    await click(state);
    browser.unchanged = false;
    browser.label = "Saved";
    expect(await click(state)).toContain("changes: none");
    expect(browser.count("Accessibility.getFullAXTree")).toBe(4);
  });
});

describe("a snapshot looks up only the elements it needs", () => {
  test("finding the IDs of twenty new elements captures no DOM snapshot", async () => {
    const { state, browser } = setup();
    const ids = await onPage(state, (page) => backendsOf(page, "F", "ardiaBrowseScopeElements", 20));
    expect(ids).toEqual(Array.from({ length: 20 }, (_, at) => 100 + at));
    expect(browser.count("DOMSnapshot.captureSnapshot")).toBe(0);
  });

  test("closed shadow roots, one inside another, are found without reading the whole DOM", async () => {
    const { state, browser } = setup();
    const probed = await onPage(state, (page) => new Prober(page, backendsOf).frame("F"));
    expect(probed.closedRoots).toBe(2);
    expect(browser.count("DOM.getDocument")).toBe(0);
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
    expect(background("Fetch", "https://playground.example/lib/lib.es2015.d.ts")).toBe(false);
    expect(background("Fetch", "https://shop.example/api/upload.m4s", "POST")).toBe(false);
  });
});
