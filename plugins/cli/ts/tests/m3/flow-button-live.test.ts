import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { episodesFile } from "../../src/browse/flows/episodes.ts";
import { MAX_ROOTS } from "../../src/browse/state/pierce.ts";
import { PROGRAM } from "./daemon-helpers.ts";
import { CHROME_ENV, launchChrome, stop } from "./harness/infra.ts";

setDefaultTimeout(60_000);

describe.skipIf(!process.env[CHROME_ENV])("CSS button action flows in headless Chromium (plugins#378)", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-flow-button-"));
  const home = path.join(root, "home");
  const data = path.join(root, "data");
  const session = "flow-button";
  let chrome: ChildProcess | null = null;
  let port: number;
  let initialTabs: string[] = [];
  let loadCount = 0;
  const name = "Reveal details";
  const secret = "fixture-only-qvok339";
  let buttons = '<button id="details">Reveal details</button>';
  let coverShadowButton = false;
  const pin = "4321";
  const oldCLI = process.env["ARDIA_TEST_OLD_FLOW_CLI"];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/shadow-button") return new Response(`<!doctype html><title>Shadow button</title>
        <div id="host"></div><output id="count">0</output><script>
          const root = document.querySelector('#host').attachShadow({ mode: 'closed' });
          root.innerHTML = '<button id="details">Reveal details</button><button hidden>Reveal details</button>'
            + '<div aria-hidden="true"><button>Reveal details</button></div>';
          const button = root.querySelector('#details');
          button.onclick = () => document.querySelector('#count').textContent++;
          if (${coverShadowButton}) button.addEventListener('pointermove', () => {
            const cover = document.createElement('div');
            cover.style = 'position:fixed;inset:0;z-index:5';
            root.append(cover);
          }, { once: true });
        </script>`, { headers: { "Content-Type": "text/html", "Cache-Control": "no-store" } });
      if (pathname === "/secret") return new Response(`<!doctype html><title>Secrets</title>
        <input id="password" type="password" aria-label="Password"
          oninput="document.querySelector('#submit').textContent = 'Reveal ' + this.value">
        <button id="submit">Submit</button>`, { headers: { "Content-Type": "text/html", "Cache-Control": "no-store" } });
      if (pathname === "/prefilled") return new Response(`<!doctype html><title>Prefilled form</title>
        <input aria-label="PIN" value="${pin}"><button id="use-pin">Use ${pin}</button>`, { headers: { "Content-Type": "text/html" } });
      if (pathname === "/xhtml-password") return new Response(`<html xmlns="http://www.w3.org/1999/xhtml">
        <body><input type="password" style="display:none" value="${secret}" />
        <button id="xhtml-submit">Use ${secret}</button></body></html>`, {
        headers: { "Content-Type": "application/xhtml+xml" },
      });
      if (pathname === "/native-password") return new Response(`<!doctype html><title>Prefilled password</title>
        <input type="password" value="${secret}" aria-label="Password">
        <input id="short" type="password" aria-label="Short password">
        <button id="native-long">Use ${secret}</button><button id="native-short">Use xz</button>
        <script>document.querySelector('#short').value = 'xz'</script>`, { headers: { "Content-Type": "text/html" } });
      if (pathname === "/closed-password" || pathname === "/framed-password") {
        const container = pathname === "/closed-password" ? `<div id="host"></div><script>
          document.querySelector('#host').attachShadow({mode:'closed'}).innerHTML =
            '<input type="password" style="display:none" value="${secret}">';
        </script>` : '<iframe src="/password-field"></iframe>';
        return new Response(`<!doctype html>${container}<button id="echo">Use ${secret}</button>`,
          { headers: { "Content-Type": "text/html" } });
      }
      if (pathname === "/password-field") return new Response(`<!doctype html>
        <input type="password" style="display:none" value="${secret}">`, { headers: { "Content-Type": "text/html" } });
      if (pathname === "/framed") return new Response(`<!doctype html><title>Frames</title>
        <button id="outside" onclick="document.querySelector('#main-count').textContent++">${name}</button>
        <output id="main-count">0</output><iframe id="child" src="/child"></iframe>`, { headers: { "Content-Type": "text/html" } });
      if (pathname === "/child") return new Response(`<!doctype html><title>Child</title>
        <button id="inside" onclick="document.querySelector('#child-count').textContent++">${name}</button>
        <output id="child-count">0</output>`, { headers: { "Content-Type": "text/html" } });
      if (pathname !== "/") return new Response(null, { status: 404 });
      loadCount++;
      return new Response(`<!doctype html><title>Details</title><main>${buttons}<output id="count">0</output></main>
        <script>for (const button of document.querySelectorAll('button')) {
          button.onclick = () => document.querySelector('#count').textContent++;
        }
        document.addEventListener("keydown", event => {
          if (event.key === "Escape") document.querySelector("#cover")?.remove();
        });</script>`, { headers: { "Content-Type": "text/html", "Cache-Control": "no-store" } });
    },
  });
  const url = String(server.url);

  async function browseWith(program: string, clientSession: string, ...args: string[]) {
    const env = { PATH: process.env["PATH"], HOME: home, ARDIA_DATA_DIR: data, ARDIA_TELEMETRY: "off", AGENT_BROWSER_CONTENT_BOUNDARIES: "0" };
    const child = Bun.spawn([program, "browse", "--port", String(port), "--session", clientSession, "--json", ...args],
      { env, cwd: root, stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(15_000) });
    const [status, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    if (!stdout) throw new Error(`CLI did not return JSON for ${args[0]}: exit ${status}, ${stderr}`);
    return { status, answer: JSON.parse(stdout), output: stdout + stderr };
  }

  const browse = (...args: string[]) => browseWith(PROGRAM, session, ...args);

  async function ok(...args: string[]) {
    const result = await browse(...args);
    expect(result.status, result.output).toBe(0);
    return result.answer.data;
  }

  async function tabs(): Promise<string[]> {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    const list = await response.json() as { id: string; type: string }[];
    return list.filter((target) => target.type === "page").map((target) => target.id).sort();
  }

  beforeAll(async () => {
    fs.mkdirSync(home, { mode: 0o700 });
    fs.mkdirSync(data, { mode: 0o700 });
    const profile = path.join(root, "profile");
    chrome = await launchChrome(0, profile, [1024, 768]);
    port = Number(fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]);
    initialTabs = await tabs();
  });

  afterAll(async () => {
    try {
      if (chrome !== null) {
        await ok("close");
        expect(await tabs()).toEqual(initialTabs);
      }
    } finally {
      await stop(chrome);
      void server.stop(true);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("replays an ID change once and stops on ambiguous, missing or unconfirmed identities", async () => {
    await ok("open", url);
    await ok("click", "#details");
    expect((await ok("get", "text", "#count")).text).toBe("1");
    await ok("flow", "save", "details", "--actions");
    const { flow } = await ok("flow", "show", "details");
    const click = flow.steps.at(-1);

    let attemptError: string | undefined;
    const replay = async (markup: string) => {
      buttons = markup;
      const { answer, status } = await browse("flow", "run", "details", "--yes");
      const attempt = answer.data?.steps?.at(-1)?.attempts?.at(-1);
      attemptError = attempt?.error;
      return {
        status, code: attempt?.code ?? null, tier: attempt?.tier, clicks: (await ok("get", "text", "#count")).text,
        focusChanges: (await ok("eval", "Number(document.body.dataset.focusChanges || 0)")).result,
      };
    };
    const unchanged = await replay('<button id="details">Reveal details</button>');
    const lateName = await replay(`<button id="details" onpointermove="this.setAttribute('aria-label', 'Other action')">Reveal details</button>`);
    const moved = await replay(`<button id="details" style="position:fixed;left:10px;top:30px;z-index:1"
      onpointermove="this.style.left = '400px'">Reveal details</button>
      <button style="position:fixed;left:10px;top:30px;width:150px">Another action</button>`);
    const clipped = (attributes = "") => `<div style="overflow:hidden;width:100px;height:50px">
      <button id="details" style="margin-left:-500px;white-space:nowrap" ${attributes}>Reveal details</button></div>`;
    const offscreen = await replay(clipped());
    const renameOnFocus = `onfocus="this.setAttribute('aria-label', 'Other action'); document.body.dataset.focusChanges = 1"`;
    const renamedOnFocus = await replay(clipped(renameOnFocus));
    const renamedOnPointerFocus = await replay(`<button id="details" ${renameOnFocus}>Reveal details</button>`);
    const renamedOnDown = await replay(`<button id="details" onmousedown="this.setAttribute('aria-label', 'Other action')">Reveal details</button>`);
    const afterPressError = attemptError;
    const overlay = '<div id="cover" style="position:fixed;inset:0;z-index:5">Temporary overlay</div>';
    const blockedByOverlay = await replay('<button id="details">Reveal details</button>' + overlay);
    const blockedWithEscapeHandler = await replay('<button id="details">Reveal details</button><button id="copy">Another action</button>' + overlay +
      `<script>document.addEventListener("keydown", event => {
        if (event.key !== "Escape") return;
        document.querySelector("#details").remove();
        document.querySelector("#copy").textContent = "Reveal details";
      });</script>`);
    const otherSameName = await replay('<button id="another-record">Reveal details</button>');
    const renamed = await replay('<button id="details-new">Reveal details</button>');
    const ambiguous = await replay('<button id="details">Reveal details</button><button id="copy">Reveal details</button>');
    const missing = await replay('<button id="details" aria-label="A different action">Reveal details</button>');
    const disagreed = await replay('<button id="details">A different action</button><button id="copy">Reveal details</button>');
    const cssAmbiguous = await replay('<button id="details">Reveal details</button><button id="details">A different action</button>');
    const shadowAmbiguous = await replay(`<button id="details">Reveal details</button><div id="host"></div>
      <script>document.querySelector("#host").attachShadow({ mode: "closed" }).innerHTML =
        '<button id="details">Another action</button>';</script>`);
    const incompleteRoots = await replay(`<button id="details">Reveal details</button>
      <script>for (let index = 0; index <= ${MAX_ROOTS}; index++) {
        const host = document.body.appendChild(document.createElement("div"));
        const root = host.attachShadow({ mode: "closed" });
        if (index === ${MAX_ROOTS}) root.innerHTML = '<button id="details">Another action</button>';
      }</script>`);
    expect({ shadowAmbiguous, incompleteRoots, reportsPress: afterPressError?.includes("Pointer input may already have affected the page") }).toEqual({
      shadowAmbiguous: { status: 1, code: "ambiguous", tier: "fingerprint", clicks: "0", focusChanges: 0 },
      incompleteRoots: { status: 1, code: "ambiguous", tier: "fingerprint", clicks: "0", focusChanges: 0 },
      reportsPress: true,
    });

    await ok("open", url);
    const before = loadCount;
    const refused = await browse("flow", "run", "details");
    expect(refused.status).toBe(1);
    expect(refused.answer.error).toContain("Run it again with --yes once the user wants that done");
    expect({ loads: loadCount - before, clicks: (await ok("get", "text", "#count")).text })
      .toEqual({ loads: 0, clicks: "0" });

    expect({
      command: click.command, recorded: click.action.recorded_selector, fingerprint: click.action.fingerprint, candidates: click.action.candidates,
      unchanged, lateName, moved, offscreen, renamedOnFocus, renamedOnPointerFocus, renamedOnDown, blockedByOverlay, blockedWithEscapeHandler, otherSameName, renamed, ambiguous, missing, disagreed, cssAmbiguous,
    }).toEqual({
      command: ["click", "#details"], recorded: "#details", fingerprint: { role: "button", name, exact: true }, candidates: [],
      unchanged: { status: 0, code: null, tier: "fingerprint", clicks: "1", focusChanges: 0 },
      lateName: { status: 1, code: "not_found", tier: "fingerprint", clicks: "0", focusChanges: 0 },
      moved: { status: 1, code: "ambiguous", tier: "fingerprint", clicks: "0", focusChanges: 0 },
      offscreen: { status: 1, code: "outside_viewport", tier: "fingerprint", clicks: "0", focusChanges: 0 },
      renamedOnFocus: { status: 1, code: "outside_viewport", tier: "fingerprint", clicks: "0", focusChanges: 0 },
      renamedOnPointerFocus: { status: 1, code: "not_found", tier: "fingerprint", clicks: "0", focusChanges: 1 },
      renamedOnDown: { status: 1, code: "not_found", tier: "fingerprint", clicks: "0", focusChanges: 0 },
      blockedByOverlay: { status: 1, code: "covered", tier: "fingerprint", clicks: "0", focusChanges: 0 },
      blockedWithEscapeHandler: { status: 1, code: "covered", tier: "fingerprint", clicks: "0", focusChanges: 0 },
      otherSameName: { status: 0, code: null, tier: "fingerprint", clicks: "1", focusChanges: 0 },
      renamed: { status: 0, code: null, tier: "fingerprint", clicks: "1", focusChanges: 0 },
      ambiguous: { status: 1, code: "ambiguous", tier: "fingerprint", clicks: "0", focusChanges: 0 },
      missing: { status: 1, code: "not_found", tier: "fingerprint", clicks: "0", focusChanges: 0 },
      disagreed: { status: 1, code: "ambiguous", tier: "fingerprint", clicks: "0", focusChanges: 0 },
      cssAmbiguous: { status: 1, code: "ambiguous", tier: "fingerprint", clicks: "0", focusChanges: 0 },
    });
  });

  test("exact replay can click a closed shadow button and refuses an obstruction inside its root", async () => {
    await ok("open", new URL("/shadow-button", url).href);
    await ok("click", "#details");
    expect((await ok("get", "text", "#count")).text).toBe("1");
    await ok("flow", "save", "shadow-button", "--actions");
    const { flow } = await ok("flow", "show", "shadow-button");
    expect(flow.steps.at(-1).action.fingerprint).toEqual({ role: "button", name, exact: true });

    await ok("flow", "run", "shadow-button", "--yes");
    expect((await ok("get", "text", "#count")).text).toBe("1");
    coverShadowButton = true;
    try {
      const { answer, status } = await browse("flow", "run", "shadow-button", "--yes");
      expect(status).toBe(1);
      expect(answer.data.steps.at(-1).attempts.at(-1)).toMatchObject({ code: "ambiguous", tier: "fingerprint" });
      expect((await ok("get", "text", "#count")).text).toBe("0");
    } finally {
      coverShadowButton = false;
    }
  });

  test("exact replay leaves a consent overlay alone when the recorded button is covered", async () => {
    buttons = '<button id="details">Reveal details</button>';
    await ok("open", url);
    await ok("click", "#details");
    await ok("flow", "save", "consent-guard", "--actions");
    buttons = `<button id="details-new">Reveal details</button>
      <div id="cookie-consent" style="position:fixed;inset:0;z-index:5">Cookies
        <button id="reject">Reject all</button></div>
      <script>
        const inputs = { target: 0, overlay: 0, escape: 0 };
        document.querySelector("#details-new").addEventListener("click", () => inputs.target++);
        document.querySelector("#reject").addEventListener("click", () => {
          inputs.overlay++;
          document.querySelector("#details-new").setAttribute("aria-label", "Other action");
          document.querySelector("#cookie-consent").remove();
        });
        document.addEventListener("keydown", event => { if (event.key === "Escape") inputs.escape++; });
      </script>`;
    const { answer, status } = await browse("flow", "run", "consent-guard", "--yes");
    const guarded = {
      status,
      code: answer.data?.steps?.at(-1)?.attempts?.at(-1)?.code,
      inputs: (await ok("eval", "inputs")).result,
    };
    await ok("open", url);
    await ok("click", "#details-new");
    expect((await ok("eval", "inputs")).result).toEqual({ target: 1, overlay: 1, escape: 0 });
    expect(guarded).toEqual({ status: 1, code: "covered", inputs: { target: 0, overlay: 0, escape: 0 } });
    expect(answer.error).toContain("its recorded button is covered");
  });

  test("exact replay clicks a verified SVG button once", async () => {
    const svg = (id: string) => `<svg id="${id}" role="button" aria-label="${name}" width="100" height="40"
      onclick="document.querySelector('#count').textContent++"><rect width="100" height="40"/></svg>`;
    buttons = svg("svg-button");
    await ok("open", url);
    await ok("click", "#svg-button");
    await ok("flow", "save", "svg-button", "--actions");
    const { flow } = await ok("flow", "show", "svg-button");
    expect(flow.steps.at(-1).action.fingerprint).toEqual({ role: "button", name, exact: true });
    buttons = svg("svg-button-new");
    await ok("flow", "run", "svg-button", "--yes");
    expect((await ok("get", "text", "#count")).text).toBe("1");
  });

  test("an exact replay miss keeps live password echoes out of diagnostics and saved episodes", async () => {
    buttons = '<button id="details">Reveal details</button>';
    await ok("open", url);
    await ok("click", "#details");
    const saved = await ok("flow", "save", "private-miss", "--actions");
    buttons = `<input type="password" value="${secret}"><button id="details">Reveal ${secret}</button>`;
    const result = await browse("flow", "run", "private-miss", "--yes");
    expect(result.status).toBe(1);
    expect(result.answer.data.steps.at(-1).attempts).toEqual([
      expect.objectContaining({ tier: "fingerprint", code: "not_found" }),
    ]);
    expect((await ok("get", "text", "#count")).text).toBe("0");
    const episodes = fs.readFileSync(path.join(path.dirname(saved.path), episodesFile("private-miss")), "utf8");
    expect(result.output.includes(secret)).toBe(false);
    expect(episodes.includes(secret)).toBe(false);
  });

  test("a missing non-exact link keeps the generic replay error", async () => {
    buttons = '<button id="details">Reveal details</button>';
    await ok("open", url);
    await ok("click", "#details");
    const saved = await ok("flow", "save", "legacy-link-error", "--actions");
    const flow = JSON.parse(fs.readFileSync(saved.path, "utf8"));
    const step = flow.steps.at(-1);
    step.action.fingerprint = { role: "link", name: "More" };
    step.action.intent = 'click the "More" link';
    step.action.candidates = [];
    delete step.action.recorded_selector;
    fs.writeFileSync(saved.path, JSON.stringify(flow));

    const { answer, status } = await browse("flow", "run", "legacy-link-error", "--yes");
    expect(status).toBe(1);
    expect(answer.data.steps.at(-1).attempts).toEqual([
      expect.objectContaining({ tier: "fingerprint", code: "not_found" }),
    ]);
    expect(answer.error).toContain("its selectors, an Escape retry and its role and name all missed");
  });

  test.skipIf(!oldCLI)("older readers refuse new guarded actions and can replay earlier files loosely", async () => {
    const old = (...args: string[]) => browseWith(oldCLI as string, "flow-button-older", ...args);
    buttons = '<button id="details">Reveal details</button>';
    await ok("open", url);
    await ok("click", "#details");
    const saved = await ok("flow", "save", "reader-check", "--actions");
    const before = loadCount;
    const refused = await old("flow", "run", "reader-check", "--yes");
    expect(refused.status).toBe(1);
    expect(refused.answer.error).toContain("fields a flow doesn't have");
    expect(loadCount).toBe(before);

    const original = JSON.parse(fs.readFileSync(saved.path, "utf8"));
    delete original.steps.at(-1).action.recorded_selector;
    fs.writeFileSync(saved.path, JSON.stringify(original));
    buttons = '<button id="details" aria-label="A different action">Reveal details</button>';
    try {
      const previous = await old("flow", "run", "reader-check", "--yes");
      expect(previous.status, previous.output).toBe(0);
      expect((await old("get", "text", "#count")).answer.data.text).toBe("1");
      const current = await browse("flow", "run", "reader-check", "--yes");
      expect(current.status).toBe(1);
      expect((await ok("get", "text", "#count")).text).toBe("0");
    } finally {
      await old("close");
    }
  });

  test("the name of a button cannot save a prefilled PIN masked by the snapshot", async () => {
    await ok("open", new URL("/prefilled", url).href);
    const snapshot = await browse("snapshot");
    expect(snapshot.status).toBe(0);
    expect(snapshot.output).not.toContain(`Use ${pin}`);
    await ok("click", "#use-pin");
    const saved = await browse("flow", "save", "prefilled", "--actions");
    const shown = await browse("flow", "show", "prefilled");
    expect(saved.status).toBe(0);
    expect(shown.status).toBe(0);
    expect(saved.output + shown.output + fs.readFileSync(saved.answer.data.path, "utf8")).not.toContain(`Use ${pin}`);
    expect(shown.answer.data.flow.steps.at(-1).action.fingerprint).toBeNull();
  });

  test("a child frame click does not replay against a same-named button in the main frame", async () => {
    await ok("open", new URL("/framed", url).href);
    await ok("frame", "#child");
    await ok("click", "#inside");
    expect((await ok("get", "text", "#child-count")).text).toBe("1");
    await ok("flow", "save", "framed", "--actions");
    const { flow } = await ok("flow", "show", "framed");
    const replay = await browse("flow", "run", "framed", "--yes");
    expect({
      fingerprint: flow.steps.at(-1).action.fingerprint, status: replay.status,
      clicks: (await ok("get", "text", "#main-count")).text,
    }).toEqual({ fingerprint: null, status: 1, clicks: "0" });
  });

  test("a page-set native password echoed into a button name never becomes a saved fingerprint", async () => {
    await ok("open", new URL("/native-password", url).href);
    const { result } = await ok("cdp", "Accessibility.getFullAXTree");
    const fields = result.nodes.filter((node: { role?: { value: string } }) => node.role?.value === "textbox");
    expect(fields.map((node: { value?: { value: string } }) => node.value?.value)).toEqual([
      "•".repeat(secret.length), "••",
    ]);
    await ok("click", "#native-long");
    await ok("click", "#native-short");
    const saved = await ok("flow", "save", "native-password", "--actions");
    const { flow } = await ok("flow", "show", "native-password");
    const savedJson = fs.readFileSync(saved.path, "utf8");
    expect(savedJson).not.toContain(secret);
    expect(savedJson).not.toContain("Use xz");
    expect(flow.steps.slice(-2).map((step: { action: { fingerprint: unknown } }) => step.action.fingerprint)).toEqual([null, null]);
  });

  test("an explicit heal replaces the captured target and any old candidate", async () => {
    buttons = '<button id="details">Reveal details</button><button id="replacement">New target</button>';
    await ok("open", url);
    await ok("click", "#details");
    const saved = await ok("flow", "save", "heal-button", "--actions");
    const { flow } = await ok("flow", "show", "heal-button");
    const step = flow.steps.at(-1);
    step.action.candidates = [{ by: "role", value: "button", name: "Reveal details" }];
    fs.writeFileSync(saved.path, JSON.stringify(flow));

    const unchanged = await browse("flow", "heal", "heal-button", "--step", String(step.seq), "--role", "button", "--name", name);
    expect(unchanged.status).toBe(1);
    expect(unchanged.answer).toMatchObject({ data: { rejected: [{ seq: step.seq, why: expect.stringContaining("same captured role and name") }] } });
    expect(JSON.parse(fs.readFileSync(saved.path, "utf8"))).toEqual(flow);

    await ok("flow", "heal", "heal-button", "--step", String(step.seq), "--role", "button", "--name", "New target");
    const repaired = await ok("flow", "run", "heal-button", "--yes");
    expect(repaired.steps.at(-1).attempts.filter((attempt: { ok: boolean }) => attempt.ok)).toEqual([
      expect.objectContaining({ argv: ["find", "role", "button", "click", "--name", "New target", "--exact"] }),
    ]);

    fs.writeFileSync(saved.path, JSON.stringify(flow));
    await ok("flow", "heal", "heal-button", "--step", String(step.seq), "--selector", "#absent");
    const missing = await browse("flow", "run", "heal-button", "--yes");
    expect(missing.status).toBe(1);
    expect((await ok("get", "text", "#count")).text).toBe("0");
  });

  test("a typed password echoed into a button name is excluded from the saved flow", async () => {
    await ok("open", new URL("/secret", url).href);
    await ok("fill", "#password", secret);
    await ok("click", "#submit");
    const saved = await browse("flow", "save", "secret", "--actions");
    const shown = await browse("flow", "show", "secret");
    expect(saved.status).toBe(0);
    expect(shown.status).toBe(0);
    expect(saved.output + shown.output + fs.readFileSync(saved.answer.data.path, "utf8")).not.toContain(secret);
    expect(shown.answer.data.flow.params).toContainEqual({ name: "password", example: null, source: "secret" });
    expect(shown.answer.data.flow.steps.at(-1).action.fingerprint).toBeNull();
  });

  test("an XHTML password excludes the button name even when the field is outside the AX tree", async () => {
    await ok("open", new URL("/xhtml-password", url).href);
    await ok("click", "#xhtml-submit");
    const saved = await ok("flow", "save", "xhtml-password", "--actions");
    const { flow } = await ok("flow", "show", "xhtml-password");
    expect(flow.steps.at(-1).action.fingerprint).toBeNull();
    expect(fs.readFileSync(saved.path, "utf8")).not.toContain(secret);
  });

  for (const page of ["closed-password", "framed-password"]) {
    test(`a password on ${page} is excluded from the main-frame button fingerprint`, async () => {
      await ok("open", new URL(page, url).href);
      await ok("click", "#echo");
      const saved = await ok("flow", "save", page, "--actions");
      const { flow } = await ok("flow", "show", page);
      expect(flow.steps.at(-1).action.fingerprint).toBeNull();
      expect(fs.readFileSync(saved.path, "utf8").includes(secret)).toBe(false);
    });
  }
});
