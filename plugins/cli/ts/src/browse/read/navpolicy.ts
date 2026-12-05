import { currentSignal, shield, withSignal } from "../cdp/cancel.ts";
import { BrowseError, ConnectionLost } from "../daemon-errors.ts";
import { type Page, ROUTE_PATTERNS } from "../state/page.ts";
import { record } from "../state/records.ts";
import type { Listener } from "../state/state.ts";
import { type HopGuard, UnsafeAddress } from "./netguard.ts";

type Json = Record<string, unknown>;
type Landing = { url: string; address: string | null; cached: boolean; session: string | null };

const DOCUMENT_PATTERNS = [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }];
const CHECK_SECONDS = 5;
const ANSWER_SECONDS = 5;
const RELEASE_SECONDS = 1;
const CACHED_KEYS = ["fromServiceWorker", "fromDiskCache", "fromPrefetchCache", "fromEarlyHints"];

export class PeerRefused extends BrowseError {
  constructor(url: string, address: string | null) {
    super(
      address === null
        ? `Didn't keep ${url}: the browser didn't say which address it loaded it from, so read couldn't hold it to the private, local or link-local address policy`
        : `Didn't keep ${url}: the browser reached it at ${address}, a private, local or link-local address read wasn't pointed at`,
      null,
      "unsafe_address",
    );
  }
}

class Load {
  denied: BrowseError | null = null;
  readonly landings = new Map<string, Landing>();
  readonly pending = new Set<Promise<void>>();

  constructor(
    readonly guard: HopGuard,
    readonly stop: AbortController,
  ) {}

  deny(error: BrowseError): void {
    this.denied ??= error;
    this.stop.abort();
  }

  track(work: () => Promise<void>): void {
    const running = shield(work).catch(() => {});
    this.pending.add(running);
    void running.finally(() => this.pending.delete(running));
  }

  async settled(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  async allows(landing: Landing): Promise<boolean> {
    try {
      if (landing.address !== null) return await bounded(this.guard.admits(landing.url, landing.address), false);
      return landing.cached && (await bounded(this.guard.check(landing.url), null)) !== null;
    } catch {
      return false;
    }
  }
}

class Arm {
  load: Load | null = null;
  readonly sessions = new Set<string>();
  readonly listener: Listener;

  constructor(readonly page: Page) {
    this.listener = (eventPage, method, params, session) => {
      if (eventPage !== page) return;
      if (method === "Fetch.requestPaused" && this.owns(params)) this.paused(params);
      else if (method === "Network.responseReceived") this.responded(params, session ?? null);
    };
  }

  routed(): boolean {
    return this.page.state.claims.has(this.page.targetId, "route");
  }

  mainFrame(params: Json): boolean {
    const frame = params["frameId"];
    return typeof frame !== "string" || frame === "" || frame === this.page.targetId || frame === this.page.mainFrame;
  }

  mainDocument(params: Json): boolean {
    return params["resourceType"] === "Document" && this.mainFrame(params);
  }

  routeParams(): Json {
    return { patterns: ROUTE_PATTERNS, ...(this.page.state.credentials ? { handleAuthRequests: true } : {}) };
  }

  owns(params: Json): boolean {
    return this.mainDocument(params) || !this.routed();
  }

  answer(method: string, params: Json): Promise<void> {
    return shield(async () => {
      try {
        await this.page.send(method, params, { timeout: ANSWER_SECONDS });
      } catch (error) {
        if (!(error instanceof BrowseError)) throw error;
      }
    });
  }

  paused(params: Json): void {
    const requestId = params["requestId"];
    if (!this.mainDocument(params)) {
      void this.answer("Fetch.continueRequest", { requestId });
      return;
    }
    const url = String(record(params["request"])["url"] ?? "");
    const load = this.load;
    if (load === null) {
      void this.answer("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
      return;
    }
    load.track(async () => {
      let refusal: BrowseError | null = null;
      try {
        if ((await bounded(load.guard.check(url), null)) === null) refusal = new UnsafeAddress(url);
      } catch (error) {
        refusal = error instanceof BrowseError ? error : new UnsafeAddress(url);
      }
      if (refusal === null) {
        await this.answer("Fetch.continueRequest", { requestId });
        return;
      }
      load.deny(refusal);
      await this.answer("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
    });
  }

  responded(params: Json, session: string | null): void {
    const load = this.load;
    if (load === null || params["type"] !== "Document" || !this.mainFrame(params)) return;
    const response = record(params["response"]);
    const address = typeof response["remoteIPAddress"] === "string" && response["remoteIPAddress"] ? response["remoteIPAddress"] : null;
    const landing: Landing = { url: String(response["url"] ?? ""), address, cached: CACHED_KEYS.some((key) => response[key] === true), session };
    const loader = typeof params["loaderId"] === "string" ? params["loaderId"] : "";
    load.landings.set(loader, landing);
    load.track(async () => {
      if (!(await load.allows(landing))) load.deny(new PeerRefused(landing.url, landing.address));
    });
  }

  async ensure(): Promise<void> {
    const session = this.page.session;
    if (session !== null && this.sessions.has(session)) return;
    try {
      await this.page.send("Fetch.enable", this.routed() ? this.routeParams() : { patterns: DOCUMENT_PATTERNS });
    } catch (error) {
      if (!(error instanceof BrowseError) || error instanceof ConnectionLost) throw error;
      throw new BrowseError(
        `Couldn't hold the browser to read's private-network policy for this page (Fetch.enable: ${error.text}), so it wasn't loaded; read it without --auto`,
        null,
        "policy_refused",
      );
    }
    if (this.page.session !== null) this.sessions.add(this.page.session);
  }

  async verify(load: Load): Promise<void> {
    await load.settled();
    if (load.denied !== null) throw load.denied;
    const loader = this.page.loader(this.page.mainFrame);
    const landing = loader === null ? undefined : load.landings.get(loader);
    if (landing === undefined || landing.session === null || !this.sessions.has(landing.session)) throw new PeerRefused(this.page.url, null);
    if (!(await load.allows(landing))) throw new PeerRefused(landing.url, landing.address);
  }
}

const arms = new WeakMap<Page, Arm>();

async function bounded<T, F>(work: Promise<T>, fallback: F): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<F>((resolve) => {
    timer = setTimeout(() => resolve(fallback), CHECK_SECONDS * 1000);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

export function armed(page: Page): boolean {
  return arms.has(page);
}

export function ownsPaused(page: Page | null, params: Json): boolean {
  if (page === null) return false;
  return arms.get(page)?.owns(params) ?? false;
}

export async function ensureArmed(page: Page): Promise<void> {
  await arms.get(page)?.ensure();
}

export async function guardedLoad<T>(page: Page, guard: HopGuard, work: () => Promise<T>): Promise<T> {
  let arm = arms.get(page);
  if (arm === undefined) {
    arm = new Arm(page);
    arms.set(page, arm);
    page.state.listeners.push(arm.listener);
  }
  const outer = currentSignal();
  const stop = new AbortController();
  const forward = () => stop.abort();
  outer?.addEventListener("abort", forward, { once: true });
  if (outer?.aborted) stop.abort();
  const load = new Load(guard, stop);
  arm.load = load;
  try {
    await arm.ensure();
    let result: T;
    try {
      result = await withSignal(stop.signal, work);
    } catch (error) {
      await load.settled();
      if (load.denied !== null) throw load.denied;
      throw error;
    }
    await arm.verify(load);
    return result;
  } finally {
    if (arm.load === load) arm.load = null;
    outer?.removeEventListener("abort", forward);
  }
}

export async function release(pages: readonly Page[]): Promise<void> {
  await Promise.all(
    pages.map(async (page) => {
      const arm = arms.get(page);
      if (arm === undefined) return;
      arms.delete(page);
      if (page.session !== null && arm.sessions.has(page.session)) {
        const routed = arm.routed();
        await shield(() => page.send(routed ? "Fetch.enable" : "Fetch.disable", routed ? arm.routeParams() : null, { timeout: RELEASE_SECONDS })).catch(() => ({}));
      }
      const at = page.state.listeners.indexOf(arm.listener);
      if (at >= 0) page.state.listeners.splice(at, 1);
    }),
  );
}
