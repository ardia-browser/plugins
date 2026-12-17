import { expect, spyOn, test } from "bun:test";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { hopGuard } from "../src/browse/read/netguard.ts";
import { downloadPlugin, pluginSource, unpackPlugin, withPluginArchive } from "../src/plugin-source.ts";
import { FakeArdia } from "./fake-ardia.ts";
import { PROGRAM, scratch } from "./m3/daemon-helpers.ts";

const manifest = JSON.stringify({ manifest: 3, id: "reader", name: "Reader", main: "main.js", capabilities: { state: true } });

function fixture() {
  const t = scratch();
  const env = { HOME: t.root, ARDIA_DATA_DIR: t.data, ARDIA_TELEMETRY: "off", PATH: process.env.PATH };
  const install = (...args: string[]) => promisify(execFile)(PROGRAM, ["plugins", "install", ...args], { cwd: t.root, env });
  const folder = path.join(t.root, "reader");
  const target = path.join(t.data, "config/plugins/reader");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "plugin.json"), manifest);
  fs.writeFileSync(path.join(folder, "main.js"), "export {};");
  return { ...t, install, folder, target };
}

test("official names go to Ardia and existing local folders still install offline", async () => {
  const t = fixture();
  const app = await new FakeArdia(path.join(t.data, "ArdiaControl.sock")).start();
  try {
    expect((await t.install("--help")).stdout).toContain("official name, HTTPS URL, ZIP, tar.gz");
    app.replies.set("plugins.installOfficial", (params) => params);
    expect((await t.install("cli")).stdout).toContain("Installed cli");
    expect(app.of("plugins.installOfficial")).toEqual([{ method: "plugins.installOfficial", params: { name: "cli" } }]);
    expect(fs.existsSync(t.target)).toBe(false);
    await t.install("reader");
    expect(fs.readFileSync(path.join(t.target, "plugin.json"), "utf8")).toBe(manifest);
    expect(app.of("plugins.enable")).toHaveLength(0);
  } finally {
    await app.stop();
    t.done();
  }
});

test("GitHub links resolve to archives and other HTTPS URLs keep their query", () => {
  for (const [input, url] of [
    ["https://github.com/example/reader.git", "https://codeload.github.com/example/reader/zip/HEAD"],
    ["https://gist.github.com/user/abc123", "https://gist.github.com/user/abc123/archive/HEAD.zip"],
    ["https://gist.github.com/user/abc123/def456", "https://gist.github.com/user/abc123/archive/def456.zip"],
    ["https://host.test/plugin.zip?v=2", "https://host.test/plugin.zip?v=2"],
  ] as const) {
    const source = pluginSource(input);
    expect(source.kind === "url" && source.url.href).toBe(url);
  }
  for (const input of ["http://host.test", "https://user:pass@host.test", "file:///tmp/plugin"]) {
    expect(() => pluginSource(input)).toThrow("HTTPS");
  }
});

test("each redirect must still use public HTTPS", async () => {
  for (const location of ["http://example.org/a", "https://127.0.0.1/private", "https://user:pass@example.org"]) {
    const guard = hopGuard("", async () => ["93.184.216.34"]);
    let calls = 0;
    guard.request = async () => {
      calls++;
      return new Response(null, { status: 302, headers: { location } });
    };
    await expect(downloadPlugin(new URL("https://example.org"), guard)).rejects.toThrow();
    expect(calls).toBe(1);
  }
});

for (const format of ["zip", "tar.gz"]) {
  test(`install a wrapped ${format} without replacing or enabling anything`, async () => {
    const t = fixture();
    try {
      const archive = path.join(t.root, "download." + format);
      if (format === "zip") execFileSync("zip", ["-qr", archive, "reader"], { cwd: t.root, timeout: 10000 });
      else execFileSync("tar", ["-czf", archive, "reader"], { cwd: t.root, timeout: 10000, env: { ...process.env, COPYFILE_DISABLE: "1" } });
      expect((await t.install(archive)).stdout).toContain("It's off");
      expect(fs.readFileSync(path.join(t.target, "main.js"), "utf8")).toBe("export {};");
      fs.writeFileSync(path.join(t.target, "main.js"), "keep");
      await expect(t.install("--force", archive)).rejects.toThrow("already installed");
      expect(fs.readFileSync(path.join(t.target, "main.js"), "utf8")).toBe("keep");
    } finally {
      t.done();
    }
  });
}

test("archive installs cannot inherit a previous grant or impersonate the CLI", async () => {
  const t = fixture();
  try {
    fs.mkdirSync(path.join(t.data, "PluginsV3"));
    fs.writeFileSync(path.join(t.data, "PluginsV3/grants.json"), JSON.stringify({ plugins: { reader: { enabled: true } } }));
    for (const id of ["reader", "cli"]) {
      fs.writeFileSync(path.join(t.folder, "plugin.json"), manifest.replace("reader", id));
      execFileSync("zip", ["-q", path.join(t.root, id + ".zip"), "plugin.json", "main.js"], { cwd: t.folder, timeout: 10000 });
      await expect(t.install(id + ".zip")).rejects.toThrow(id === "cli" ? "reserved" : "turn off");
    }
    expect(fs.existsSync(t.target)).toBe(false);
  } finally {
    t.done();
  }
});

test("links, traversal, broken and ambiguous archives never publish", async () => {
  const t = fixture();
  try {
    fs.symlinkSync("main.js", path.join(t.folder, "link"));
    execFileSync("zip", ["-qry", "links.zip", "reader"], { cwd: t.root, timeout: 10000 });
    await expect(t.install("links.zip")).rejects.toThrow("links");
    fs.writeFileSync(path.join(t.root, "other"), "test");
    execFileSync("zip", ["-q", "../escape.zip", "../other", "plugin.json"], { cwd: t.folder, timeout: 10000 });
    await expect(t.install("escape.zip")).rejects.toThrow("unpack");
    const packed = new Bun.Archive({ "one/plugin.json": manifest, "two/plugin.json": manifest }, { compress: "gzip" });
    const root = path.join(t.root, "out");
    fs.mkdirSync(root);
    await expect(unpackPlugin(Buffer.from(await packed.bytes()), root)).rejects.toThrow("single folder");
    await expect(unpackPlugin(Buffer.from("broken"), root)).rejects.toThrow("unpack");
    expect(fs.existsSync(t.target)).toBe(false);
  } finally {
    t.done();
  }
});

test("an existing directory with a colon installs offline", async () => {
  const t = fixture();
  try {
    fs.renameSync(t.folder, path.join(t.root, "foo:bar"));
    await t.install("foo:bar");
    expect(fs.readFileSync(path.join(t.target, "plugin.json"), "utf8")).toBe(manifest);
  } finally {
    t.done();
  }
});

test("cleanup failure warns without changing the install result", async () => {
  const t = fixture();
  const warnings: string[] = [];
  const file = path.join(t.root, "reader.tgz");
  const archive = new Bun.Archive({ "plugin.json": manifest }, { compress: "gzip" });
  fs.writeFileSync(file, await archive.bytes());
  const remove = fs.rmSync;
  const cleanup = spyOn(fs, "rmSync").mockImplementation((...args: Parameters<typeof fs.rmSync>) => {
    remove(...args);
    throw new Error("cleanup failed");
  });
  try {
    const status = await withPluginArchive({ kind: "archive", file }, async (folder) => {
      fs.cpSync(folder, t.target, { recursive: true });
      return 0;
    }, (warning) => warnings.push(warning));
    expect(status).toBe(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("ardia-plugin-");
    expect(fs.readFileSync(path.join(t.target, "plugin.json"), "utf8")).toBe(manifest);
  } finally {
    cleanup.mockRestore();
    t.done();
  }
});

test("Ctrl-C aborts a plugin download and prevents installation", async () => {
  const probe = path.join(import.meta.dir, "plugin-interrupt-probe.ts");
  await expect(promisify(execFile)(process.execPath, [probe], { timeout: 10000 })).rejects.toMatchObject({
    code: 130,
    stderr: "ardia plugins install: interrupted\n",
  });
});
