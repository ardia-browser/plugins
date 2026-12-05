import "./libc-loaded.ts";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { untilCancelled } from "../src/browse/cdp/cancel.ts";
import type { Ctx } from "../src/browse/commands/ctx.ts";
import { BrowseError } from "../src/browse/daemon-errors.ts";
import { renderPlain, Result } from "../src/browse/daemon/render.ts";
import { PDFTEXT_FETCH, READPAGES_EXTRACT, READPAGES_LINKS, READPAGES_SETTLE_PROBE } from "../src/browse/js/index.ts";
import { EXACT_TRUST, type HopGuard, hopGuard, type Pinned, type PinnedInit } from "../src/browse/read/netguard.ts";
import * as pages from "../src/browse/read/pages.ts";
import { type PageRecord, readAuto, readers, readIn } from "../src/browse/read/pages.ts";
import * as pdftext from "../src/browse/read/pdftext.ts";
import type { Page } from "../src/browse/state/page.ts";
import { State } from "../src/browse/state/state.ts";
import { monotonic } from "../src/browse/state/wait.ts";
import { cleanup, emit, type Rig, rig } from "./m3/capture-helpers.ts";
import { MAIN, LOADER } from "./m3/core-helpers.ts";

const origReadIn = readers.readIn;
const origReadHttpOne = readers.readHttpOne;
const origMakePage = readers.makePage;
const origLinksIn = readers.linksIn;
const origOsascript = pdftext.tools.osascript;
const origRequest = http.request;
const servers: { stop: (force?: boolean) => void }[] = [];
const temps: string[] = [];

afterEach(() => {
  readers.readIn = origReadIn;
  readers.readHttpOne = origReadHttpOne;
  readers.makePage = origMakePage;
  readers.linksIn = origLinksIn;
  pdftext.tools.osascript = origOsascript;
  http.request = origRequest;
  cleanup();
});

afterAll(() => {
  for (const server of servers) server.stop(true);
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function serve(handler: (request: Request) => Response): { port: number; hits: string[] } {
  const hits: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => {
      hits.push(new URL(request.url).pathname);
      return handler(request);
    },
  });
  servers.push(server);
  return { port: server.port as number, hits };
}

function scratch(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-r2-")));
  temps.push(dir);
  return dir;
}

function fakeReaderCtx(): Ctx {
  const fakePage = {
    targetId: "T_TMP",
    sessionId: "S_TMP",
    navigationsSent: 0,
    attach: async () => {},
    keepAwake: async () => {},
    enableNetwork: async () => {},
    detach: () => {},
    state: { targetInfos: new Map() },
  } as unknown as Page;
  const state = new State({} as never, {} as never);
  (state as unknown as { registry: Record<string, unknown> }).registry = {
    claimOrphans: () => [],
    reserveTemporary: () => "slot-1",
    noteTemporary: () => {},
    dropTemporary: () => {},
    reserveClose: () => false,
    nonces: () => new Map(),
  };
  const fakeBrowser = {
    closed: false,
    send: async (method: string) => {
      if (method === "Target.createTarget") return { targetId: "T_TMP" };
      if (method === "Target.getTargets") return { targetInfos: [] };
      return {};
    },
    sendToTarget: async () => ({}),
  };
  state.browser = fakeBrowser as never;
  state.connect = async () => fakeBrowser as never;
  readers.makePage = () => fakePage;
  return { state, options: {}, stdin: null } as unknown as Ctx;
}

const LONG = "Static documentation body that reads fine over HTTP. ".repeat(6);
const SHELL = "Please enable JavaScript to run this app.";
const PUBLIC_APP = "https://93.184.216.34/app";
const PRIVATE_ADMIN = "http://10.0.0.5/admin";

type Browsed = { rig: Rig; page: Page; answered: (requestId: string) => Promise<string | null> };

type Navigation = (browsed: Browsed) => Promise<Record<string, unknown>>;

async function browsing(navigate: Navigation, extract: () => unknown = () => ({ title: "Doc", text: LONG, status: 200, matched: true }), contentType = "text/html"): Promise<Browsed> {
  let browsed: Browsed | null = null;
  const made = rig((method, params) => {
    if (method === "Page.navigate") return () => navigate(browsed as Browsed);
    if (method !== "Runtime.callFunctionOn") return undefined;
    const fn = String(params["functionDeclaration"]);
    if (fn === READPAGES_SETTLE_PROBE) return { result: { type: "object", value: ["complete", "fp", false, true, 0] } };
    if (fn === "() => document.readyState") return { result: { type: "string", value: "complete" } };
    if (fn === "() => document.contentType") return { result: { type: "string", value: contentType } };
    if (fn === READPAGES_EXTRACT) {
      const answer = extract();
      return answer instanceof Promise ? () => answer as Promise<Record<string, unknown>> : { result: { type: "object", value: answer } };
    }
    if (fn === READPAGES_LINKS) return { result: { type: "object", value: ["http://10.0.0.5/internal-page"] } };
    if (fn === PDFTEXT_FETCH) return { result: { type: "object", value: { data: Buffer.from("%PDF-1.4\n").toString("base64") } } };
    return undefined;
  });
  const page = await made.ctx.state.page();
  const answered = async (requestId: string): Promise<string | null> => {
    for (let turn = 0; turn < 60; turn += 1) {
      const found = made.browser.sent.find((entry) => (entry.method === "Fetch.continueRequest" || entry.method === "Fetch.failRequest") && entry.params["requestId"] === requestId);
      if (found) return found.method;
      await Bun.sleep(5);
    }
    return null;
  };
  browsed = { rig: made, page, answered };
  return browsed;
}

function paused(browsed: Browsed, requestId: string, url: string): void {
  emit(browsed.rig.state, browsed.page, "Fetch.requestPaused", { requestId, request: { url, method: "GET" }, resourceType: "Document", frameId: MAIN });
}

function responded(browsed: Browsed, requestId: string, url: string, address: string): void {
  emit(browsed.rig.state, browsed.page, "Network.responseReceived", {
    requestId,
    loaderId: LOADER,
    type: "Document",
    frameId: MAIN,
    response: { url, status: 200, mimeType: "text/html", remoteIPAddress: address },
  });
}

const redirectToPrivate: Navigation = async (browsed) => {
  paused(browsed, "R1", PUBLIC_APP);
  await browsed.answered("R1");
  paused(browsed, "R2", PRIVATE_ADMIN);
  if ((await browsed.answered("R2")) === "Fetch.failRequest") return { frameId: MAIN, loaderId: LOADER, errorText: "net::ERR_BLOCKED_BY_CLIENT" };
  responded(browsed, "R2", PRIVATE_ADMIN, "10.0.0.5");
  return { frameId: MAIN, loaderId: LOADER };
};

function landsAt(address: string): Navigation {
  return async (browsed) => {
    paused(browsed, "R1", PUBLIC_APP);
    await browsed.answered("R1");
    responded(browsed, "R1", PUBLIC_APP, address);
    return { frameId: MAIN, loaderId: LOADER };
  };
}

describe("P1-1 a policy-bound browser load is checked before Chromium sends it", () => {
  test("a redirect to a private address during the --auto browser fallback is failed before the request goes out", async () => {
    const browsed = await browsing(redirectToPrivate, () => ({ title: "Admin", text: `SECRET internal admin data. ${LONG}`, status: 200, matched: true }));
    const got = await readIn(browsed.page, PUBLIC_APP, null, 3, {}, monotonic() + 3, hopGuard(PUBLIC_APP, undefined, EXACT_TRUST));
    const methods = browsed.rig.browser.sent.map((entry) => entry.method);
    expect(methods.indexOf("Fetch.enable")).toBeGreaterThanOrEqual(0);
    expect(methods.indexOf("Fetch.enable")).toBeLessThan(methods.indexOf("Page.navigate"));
    expect(await browsed.answered("R2")).toBe("Fetch.failRequest");
    expect(await browsed.answered("R1")).toBe("Fetch.continueRequest");
    expect(String(got["text"] ?? "")).not.toContain("SECRET");
    expect(String(got["error"] ?? "")).toContain("private, local or link-local");
  });

  test("a same-origin landing whose Chromium peer address is private is refused", async () => {
    const browsed = await browsing(landsAt("10.0.0.5"), () => ({ title: "Internal", text: `INTERNAL ONLY. ${LONG}`, status: 200, matched: true }));
    const got = await readIn(browsed.page, PUBLIC_APP, null, 3, {}, monotonic() + 3, hopGuard(PUBLIC_APP, undefined, EXACT_TRUST));
    expect(String(got["text"] ?? "")).not.toContain("INTERNAL ONLY");
    expect(String(got["error"] ?? "")).toContain("10.0.0.5");
  });

  test("the same landing from its public address is read normally", async () => {
    const browsed = await browsing(landsAt("93.184.216.34"));
    const got = await readIn(browsed.page, PUBLIC_APP, null, 3, {}, monotonic() + 3, hopGuard(PUBLIC_APP, undefined, EXACT_TRUST));
    expect(got["error"]).toBeUndefined();
    expect(String(got["text"])).toContain("Static documentation body");
  });

  test("a named --links listing that redirects to a private address is refused before that request goes out", async () => {
    const browsed = await browsing(redirectToPrivate);
    const listing = PUBLIC_APP;
    const error = await readers
      .linksIn(browsed.page, listing, "*", 3, () => true, false, hopGuard(listing, undefined, EXACT_TRUST))
      .then(() => null)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BrowseError);
    expect((error as BrowseError).code).toBe("unsafe_address");
    expect(await browsed.answered("R2")).toBe("Fetch.failRequest");
  });

  test("listings collected for --auto or --http are loaded under the named URL's guard", async () => {
    const ctx = fakeReaderCtx();
    const seen: (HopGuard | null | undefined)[] = [];
    readers.linksIn = async (_page, _listing, _pattern, _timeout, _wanted, _lean, guard?: HopGuard | null) => {
      seen.push(guard);
      return ["https://93.184.216.34/next"];
    };
    await pages.collectLinksFrom(ctx, [PUBLIC_APP], "*", 3, new Map(), false, true);
    expect(seen.length).toBe(1);
    expect(seen[0]).toBeTruthy();
    expect(await (seen[0] as HopGuard).check(PRIVATE_ADMIN)).toBeNull();
    expect(await (seen[0] as HopGuard).check(PUBLIC_APP)).not.toBeNull();
  });
});

describe("P1-2 --links --http keeps the links' source-bound guard", () => {
  function linkedCtx(link: string, extraOptions: Record<string, unknown> = {}): Ctx {
    const ctx = fakeReaderCtx();
    (ctx as unknown as { options: Record<string, unknown> }).options = extraOptions;
    readers.linksIn = async () => [link];
    return ctx;
  }

  test("the batch path refuses a private link found on a public listing without fetching it", async () => {
    const site = serve(() => new Response(`<html><body><main><p>${"INTERNAL link body. ".repeat(20)}</p></main></body></html>`, { headers: { "content-type": "text/html" } }));
    const link = `http://127.0.0.1:${site.port}/internal`;
    const result = await pages.run(linkedCtx(link), { http: true, links: "*" }, [PUBLIC_APP]);
    const records = (result.data as { pages: PageRecord[] }).pages;
    expect(site.hits).toEqual([]);
    expect(String(records[0]?.["error"] ?? "")).toContain("private, local or link-local");
  });

  test("the single --out path refuses a private link found on a public listing without fetching it", async () => {
    const site = serve(() => new Response("INTERNAL", { headers: { "content-type": "text/plain" } }));
    const link = `http://127.0.0.1:${site.port}/internal.txt`;
    const result = await pages.run(linkedCtx(link, { out_body: "saved.txt" }), { http: true, links: "*", limit: "1" }, [PUBLIC_APP]);
    expect(site.hits).toEqual([]);
    expect(JSON.stringify(result.data)).toContain("private, local or link-local");
  });

  test("a link on a listing that was verified at a private peer is still fetched", async () => {
    const site = serve(() => new Response(`<html><body><main><p>${"Intranet wiki page body. ".repeat(20)}</p></main></body></html>`, { headers: { "content-type": "text/html" } }));
    const base = `http://127.0.0.1:${site.port}`;
    const guardFor = pages.sourceGuards(new Map([[`${base}/page`, { url: `${base}/list`, address: "127.0.0.1" }]]));
    const records = await pages.readHttp([`${base}/page`], { http: true }, guardFor);
    expect(String(records[0]?.["text"] ?? "")).toContain("Intranet wiki page body");
  });
});

describe("P1-3 --auto never extracts a PDF", () => {
  test("a PDF found by the speculative probe is terminal and never opened in the browser", async () => {
    pdftext.tools.osascript = "/nonexistent/should-not-run";
    const site = serve(() => new Response(Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n"), { headers: { "content-type": "application/pdf" } }));
    const tabs: string[] = [];
    readers.readIn = async (_page, url) => {
      tabs.push(url);
      return { url, finalUrl: url, source: "pdf", title: "doc.pdf", text: "PDF TEXT" };
    };
    const url = `http://127.0.0.1:${site.port}/doc.pdf`;
    const out = await readAuto(fakeReaderCtx(), [url], null, 5, {});
    expect(tabs).toEqual([]);
    expect(String(out[0]?.["error"] ?? "")).toContain("--auto doesn't extract PDFs");
    expect(out[0]?.["text"]).toBeUndefined();
  });

  test("a policy-bound browser read that lands on a PDF never runs the PDF extraction", async () => {
    const browsed = await browsing(landsAt("93.184.216.34"), undefined, "application/pdf");
    const got = await readIn(browsed.page, PUBLIC_APP, null, 3, {}, monotonic() + 3, hopGuard(PUBLIC_APP, undefined, EXACT_TRUST));
    const fetchedPdf = browsed.rig.browser.sent.some((entry) => entry.method === "Runtime.callFunctionOn" && entry.params["functionDeclaration"] === PDFTEXT_FETCH);
    expect(fetchedPdf).toBe(false);
    expect(String(got["error"] ?? "")).toContain("--auto doesn't extract PDFs");
  });
});

describe("P2-6 one failing fallback lane keeps the other lanes' reads", () => {
  test("a BrowseError in one lane keeps finished records and reports only unfinished entries, in input order", async () => {
    const a = "https://a.example/";
    const b = "https://b.example/";
    const c = "https://c.example/";
    let aDone = false;
    readers.readHttpOne = async (url) => ({ url, finalUrl: url, source: "http", title: "App", text: SHELL });
    readers.readIn = async (_page, url) => {
      if (url === a) {
        aDone = true;
        return { url, finalUrl: url, source: "browser", title: "A", text: LONG };
      }
      if (url === b) {
        for (let turn = 0; turn < 200 && !aDone; turn += 1) await new Promise((resolve) => setImmediate(resolve));
        throw new BrowseError("the reader tab went away", null, "tab_gone");
      }
      return untilCancelled(new Promise<PageRecord>(() => {}));
    };
    const out = await readAuto(fakeReaderCtx(), [a, b, c], null, 5, {});
    expect(out.map((record) => record["url"])).toEqual([a, b, c]);
    expect(String(out[0]?.["text"])).toContain("Static documentation body");
    expect(out[0]?.["error"]).toBeUndefined();
    expect(String(out[1]?.["error"])).toContain("the reader tab went away");
    expect(String(out[2]?.["error"])).toContain("browser fallback failed");
  });
});

describe("P2-7 spill files carry no terminal control sequences", () => {
  function savedPath(text: string): string {
    const found = /full output: ([^)\]\s]+)/u.exec(text);
    expect(found).not.toBeNull();
    return (found as RegExpExecArray)[1] as string;
  }

  test("CSI and OSC sequences in page text are escaped in the spilled artifact", () => {
    const previous = process.env["TMPDIR"];
    process.env["TMPDIR"] = scratch();
    try {
      const hostile = "\x1b[2J\x1b[31mred\x1b]0;owned title\x07 \x9b31m \x9d8;;https://evil.example\x9c link";
      const records: PageRecord[] = [{ url: "https://a.example/", title: "A", text: `${hostile}\n${"line of page text\n".repeat(2000)}` }];
      const saved = fs.readFileSync(savedPath(pages.render(records, {})), "utf8");
      expect(saved).not.toMatch(/[\x1b\x07\x9b\x9c\x9d]/u);
      expect(saved).toContain("\\u001b[2J");
      const [, out, err] = renderPlain({ max_output: 200 }, new Result({}, `${hostile}\n${"page text line\n".repeat(200)}`, true), null, "read");
      const plain = fs.readFileSync(savedPath(out + err), "utf8");
      expect(plain).not.toMatch(/[\x1b\x07\x9b\x9c\x9d]/u);
    } finally {
      if (previous === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = previous;
    }
  });
});

describe("R-A guarded requests never reuse a pooled socket", () => {
  test("every guarded request opts out of the keep-alive agent and connects to its own pin", async () => {
    const site = serve(() => new Response("hi"));
    const agents: unknown[] = [];
    http.request = ((url: unknown, options: Record<string, unknown>, callback: unknown) => {
      agents.push(options["agent"]);
      return (origRequest as unknown as (...args: unknown[]) => http.ClientRequest)(url, options, callback);
    }) as typeof http.request;
    const url = `http://pinned.test:${site.port}/`;
    const guard = hopGuard(url, async () => ["127.0.0.1"]);
    const init = (): PinnedInit => ({ headers: {}, signal: AbortSignal.timeout(3000) });
    const first = await guard.request({ url, address: "127.0.0.1" } as Pinned, init());
    await first.arrayBuffer();
    const second = await guard
      .request({ url, address: "::1" } as Pinned, init())
      .then((response) => response.status)
      .catch((error: unknown) => String((error as { code?: string }).code ?? error));
    expect(agents).toEqual([false, false]);
    expect(second).toBe("ECONNREFUSED");
  });
});

describe("R-B the shared deadline bounds browser extraction", () => {
  test("an extraction that never answers ends at the shared deadline, not the default call timeout", async () => {
    const browsed = await browsing(async () => ({ frameId: MAIN, loaderId: LOADER }), () => new Promise(() => {}));
    const started = monotonic();
    const got = await readIn(browsed.page, PUBLIC_APP, null, 0.6, {}, monotonic() + 0.6);
    expect(monotonic() - started).toBeLessThan(3);
    expect(String(got["error"])).toContain("timeout ran out");
  }, 10000);
});
