import "./libc-loaded.ts";
import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Ctx } from "../src/browse/commands/ctx.ts";
import { OutcomeUnknown } from "../src/browse/daemon-errors.ts";
import { type Step } from "../src/browse/flows/flowlog.ts";
import { buildFlow, cmdFlow, save, siteOf, validate } from "../src/browse/flows/flows.ts";
import type { State } from "../src/browse/state/state.ts";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-flow-get-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test("a scheduled GET-only call keeps request results but refuses action replay before connecting", async () => {
  const hits: string[] = [];
  let unavailable = false;
  let interrupted = false;
  let connections = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      hits.push(request.method);
      return Response.json({ items: [{ value: "Gamma" }] }, { status: unavailable ? 503 : 200 });
    },
  });
  try {
    const url = server.url.href;
    const site = siteOf(url);
    if (site === null) throw new Error("Expected a loopback flow site");
    const text = '{"items":[{"value":"Beta"}]}';
    const steps: Step[] = [{
      seq: 1, before: url, url, command: ["click", "#load"], replay: ["click", "#load"], ok: true, origins: [], unkept: [],
      requests: [{ id: "s1r1", method: "GET", url, type: "Fetch", status: 200, mime: "application/json", headers: {}, strippedAuth: false, kind: "json", bytes: text.length, text }],
    }];
    const [requests] = buildFlow("lookup", steps, {}, null, null, "", [], true);
    const [legacy] = buildFlow("old-lookup", steps);
    const [actions] = buildFlow("button", [{ ...steps[0]!, requests: [] }], {}, null, null, "", [], true);
    for (const flow of [requests, legacy, actions]) save(root, validate(flow));
    const page = {
      targetId: "reader", url, mainFrame: "frame", dialog: null, sessionId: "session",
      async call(_fn: string, [target]: [string]) {
        const response = await fetch(target, { redirect: "manual" });
        if (interrupted) throw new OutcomeUnknown("GET", "the page navigated");
        return { status: response.status, text: await response.text(), mime: response.headers.get("content-type") };
      },
    };
    const state = {
      dataRoot: root, current: "reader", opened: new Set(["reader"]), pages: new Map([["reader", page]]),
      connect: async () => { connections += 1; },
    } as unknown as State;
    const ctx = new Ctx(state, {}, root, {}, null, "flow");
    const run = (name: string, ...flags: string[]) => cmdFlow(ctx, ["run", name, "--site", site, "--get-only", ...flags]);

    await expect(run("button", "--yes")).rejects.toMatchObject({ code: "flow_not_get" });
    await expect(run("lookup", "--replay", "--yes")).rejects.toMatchObject({ code: "flow_not_get" });
    expect(connections).toBe(0);
    expect(hits).toEqual([]);

    expect((await run("lookup")).data).toMatchObject({ result: { items: [{ value: "Gamma" }] } });
    expect((await run("old-lookup")).data).toMatchObject({ result: { items: [{ value: "Gamma" }] } });
    unavailable = true;
    await expect(run("lookup")).rejects.toMatchObject({
      code: "http_error", data: { httpStatus: 503 }, message: expect.stringContaining("Retry only an eligible saved GET with --get-only"),
    });
    const unguarded = () => cmdFlow(ctx, ["run", "lookup", "--site", site]);
    await expect(unguarded()).rejects.toMatchObject({ code: "http_error", message: expect.stringContaining("Drive the page yourself") });
    interrupted = true;
    await expect(run("lookup")).rejects.toMatchObject({
      code: "fetch_interrupted", message: expect.stringContaining("Check whether it reached the site before retrying"),
    });
    await expect(unguarded()).rejects.toMatchObject({ code: "fetch_interrupted", message: expect.stringContaining("Drive the page yourself") });
    expect(hits).toEqual(["GET", "GET", "GET", "GET", "GET", "GET"]);
  } finally {
    server.stop(true);
  }
});
