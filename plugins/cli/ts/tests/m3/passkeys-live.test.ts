import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PROGRAM } from "./daemon-helpers.ts";

setDefaultTimeout(60_000);

const CHROME = process.env["ARDIA_M3_CHROME"];
const PORT = Number(process.env["ARDIA_M3_PORT_BASE"] ?? "9400") + 11;
const SIGN_IN = `<!doctype html><meta charset="utf-8"><title>Sign in</title><button id="passkey">Sign in with a passkey</button>`;

const REQUEST_GET = `navigator.credentials.get({ signal: AbortSignal.timeout(1500), publicKey: { challenge: new Uint8Array(32), rpId: "localhost", timeout: 60000 } }).then(() => "resolved", (error) => error.name + ": " + error.message)`;
const REQUEST_CREATE = `navigator.credentials.create({ signal: AbortSignal.timeout(1500), publicKey: { challenge: new Uint8Array(32), rp: { id: "localhost", name: "Test" }, user: { id: new Uint8Array(8), name: "ana", displayName: "Ana" }, pubKeyCredParams: [{ type: "public-key", alg: -7 }] } }).then(() => "created", (error) => error.name + ": " + error.message)`;

let root = "";
let chrome: ChildProcess | null = null;
let site: ChildProcess | null = null;
let page = "";

function answers(): Promise<boolean> {
  return new Promise((resolve) => {
    const request = http.get({ host: "127.0.0.1", port: PORT, path: "/json/version", timeout: 500, agent: false }, (response) => {
      response.resume();
      resolve(response.statusCode === 200);
    });
    request.on("error", () => resolve(false));
    request.on("timeout", () => request.destroy());
  });
}

function browse(session: string, env: Record<string, string>, ...args: string[]): { status: number | null; out: string; err: string } {
  const merged: Record<string, string | undefined> = { ...process.env, HOME: path.join(root, "home"), ARDIA_DATA_DIR: path.join(root, "data"), ARDIA_TELEMETRY: "off", ...env };
  if (!Object.hasOwn(env, "AGENT_BROWSER_ENABLE")) delete merged["AGENT_BROWSER_ENABLE"];
  const done = spawnSync(PROGRAM, ["browse", "--port", String(PORT), "--session", session, ...args], { env: merged, cwd: root, encoding: "utf8", timeout: 45_000 });
  return { status: done.status, out: done.stdout, err: done.stderr };
}

describe.skipIf(!CHROME)("open --enable block-passkeys against headless Chrome", () => {
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-passkeys-"));
    fs.mkdirSync(path.join(root, "home"));
    fs.mkdirSync(path.join(root, "data"), { mode: 0o700 });
    const serve = `const page = ${JSON.stringify(SIGN_IN)}; const server = require("node:http").createServer((_q, r) => r.writeHead(200, { "content-type": "text/html" }).end(page)); server.listen(0, "127.0.0.1", () => console.log(server.address().port));`;
    site = spawn(process.execPath, ["-e", serve], { stdio: ["ignore", "pipe", "ignore"] });
    const port = await new Promise<string>((resolve) => site?.stdout?.once("data", (chunk: Buffer) => resolve(chunk.toString().trim())));
    page = `http://localhost:${port}/`;
    chrome = spawn(CHROME as string, ["--headless", "--no-first-run", `--remote-debugging-port=${PORT}`, `--user-data-dir=${path.join(root, "profile")}`, "about:blank"], {
      stdio: "ignore",
      detached: true,
    });
    const deadline = performance.now() + 30_000;
    while (performance.now() < deadline && !(await answers())) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await answers()).toBe(true);
  }, 60_000);

  afterAll(() => {
    if (root) for (const session of ["plain", "blocked", "fromenv", "existing"]) browse(session, {}, "close");
    if (chrome?.pid) {
      try {
        process.kill(-chrome.pid, "SIGKILL");
      } catch {}
    }
    site?.kill();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  test("without the flag the page's passkey requests go to the browser untouched", () => {
    expect(browse("plain", {}, "open", page).status).toBe(0);
    expect(browse("plain", {}, "eval", "String(window.__ardiaPasskeysBlocked)").out).toContain('"undefined"');
    const untouched = browse("plain", {}, "eval", REQUEST_GET);
    expect(untouched.status).toBe(0);
    expect(untouched.out).not.toContain("Passkeys are blocked");
  });

  test("with the flag get and create are refused at once with NotAllowedError and logged", () => {
    expect(browse("blocked", {}, "open", "--enable", "block-passkeys", page).status).toBe(0);
    const get = browse("blocked", {}, "eval", REQUEST_GET);
    expect(get.out).toContain("NotAllowedError: Passkeys are blocked in this ardia browse tab");
    const create = browse("blocked", {}, "eval", REQUEST_CREATE);
    expect(create.out).toContain("NotAllowedError: Passkeys are blocked in this ardia browse tab");
    const console = browse("blocked", {}, "console");
    expect(console.out).toContain('[ardia-passkey-blocked] {"kind":"get","mediation":"optional","rp":"localhost"}');
    expect(console.out).toContain('[ardia-passkey-blocked] {"kind":"create","mediation":"optional","rp":"localhost"}');
  });

  test("a later wrapper, as a password manager extension installs, can't take the requests back", () => {
    const wrapped = browse(
      "blocked",
      {},
      "eval",
      `(() => { try { Object.defineProperty(navigator, "credentials", { value: { get: () => Promise.resolve("taken"), create: () => Promise.resolve("taken") } }); } catch {} try { navigator.credentials.get = () => Promise.resolve("taken"); } catch {} try { Object.getPrototypeOf(navigator.credentials).get = () => Promise.resolve("taken"); } catch {} return ${REQUEST_GET}; })()`,
    );
    expect(wrapped.out).toContain("NotAllowedError");
    expect(wrapped.out).not.toContain("taken");
  });

  test("sites are told no passkey UI is available, and requests without publicKey still reach the browser", () => {
    const told = browse(
      "blocked",
      {},
      "eval",
      `Promise.all([PublicKeyCredential.isConditionalMediationAvailable(), PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(), typeof PublicKeyCredential.getClientCapabilities === "function" ? PublicKeyCredential.getClientCapabilities().then((caps) => [caps.conditionalCreate, caps.conditionalGet, caps.hybridTransport, caps.passkeyPlatformAuthenticator, caps.userVerifyingPlatformAuthenticator].join(",")) : "false,false,false,false,false"]).then(String)`,
    );
    expect(told.out).toContain("false,false,false,false,false,false,false");
    const password = browse("blocked", {}, "eval", `navigator.credentials.get({ password: true, mediation: "silent" }).then((found) => "passed: " + found, (error) => error.name + ": " + error.message)`);
    expect(password.status).toBe(0);
    expect(password.out).not.toContain("Passkeys are blocked");
    expect(browse("blocked", {}, "console").out).not.toContain('"kind":"get","mediation":"silent"');
  });

  test("open --enable block-passkeys without a URL applies to the already-loaded document", () => {
    expect(browse("existing", {}, "open", page).status).toBe(0);
    expect(browse("existing", {}, "eval", "String(window.__ardiaPasskeysBlocked)").out).toContain('"undefined"');
    expect(browse("existing", {}, "open", "--enable", "block-passkeys").status).toBe(0);
    expect(browse("existing", {}, "eval", REQUEST_GET).out).toContain("NotAllowedError: Passkeys are blocked in this ardia browse tab");
  });

  test("the flag survives navigation and AGENT_BROWSER_ENABLE turns it on for a session", () => {
    expect(browse("blocked", {}, "open", `${page}?again=1`).status).toBe(0);
    expect(browse("blocked", {}, "eval", REQUEST_GET).out).toContain("NotAllowedError");
    expect(browse("fromenv", { AGENT_BROWSER_ENABLE: "block-passkeys" }, "open", page).status).toBe(0);
    expect(browse("fromenv", {}, "eval", REQUEST_GET).out).toContain("NotAllowedError");
  });

  test("an unknown --enable feature names every feature there is", () => {
    const unknown = browse("plain", {}, "open", "--enable", "no-such-thing", page);
    expect(unknown.status).toBe(1);
    expect(unknown.err).toContain("Unknown --enable feature: no-such-thing (react-devtools, block-passkeys)");
  });
});
