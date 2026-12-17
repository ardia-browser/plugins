import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { crc32, gunzipSync } from "node:zlib";
import { fromBufferPromise } from "yauzl";
import { hopGuard, type HopGuard } from "./browse/read/netguard.ts";
import { ConfigError } from "./config-files.ts";
import { expandUser, purePath } from "./paths.ts";
import { isPluginName, MANIFEST } from "./plugin-rules.ts";
import { readTar } from "./tar.ts";

const MAX_DOWNLOAD = 64 << 20;
const MAX_EXPANDED = 200 << 20;
const MAX_ENTRIES = 4096;
const ARCHIVE = /\.(?:zip|tar\.gz|tgz)$/iu;

export function pluginSource(input: string) {
  if (/^[a-z][a-z0-9+.-]*:/iu.test(input)) return { kind: "url", url: downloadUrl(input) } as const;
  if (isPluginName(input) && !input.includes("\n") && !fs.lstatSync(input, { throwIfNoEntry: false })) return { kind: "official", name: input } as const;
  const file = purePath(expandUser(input));
  if (ARCHIVE.test(file) && fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    return { kind: "archive", file } as const;
  }
  return { kind: "local", file } as const;
}

function secureUrl(input: string, base?: URL): URL {
  let url: URL;
  try {
    url = new URL(input, base);
  } catch {
    throw new ConfigError("invalid plugin URL");
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new ConfigError("use an HTTPS plugin URL without credentials");
  }
  return url;
}

function downloadUrl(input: string): URL {
  const url = secureUrl(input);
  const repo = /^\/([\w.-]+)\/([\w.-]+?)\/?$/u.exec(url.pathname);
  if (url.host === "github.com" && repo) {
    return new URL(`https://codeload.github.com/${repo[1]}/${repo[2]?.replace(/\.git$/u, "")}/zip/HEAD`);
  }
  const gist = /^\/([\w-]+)\/([a-f0-9]+)(?:\/([a-f0-9]+))?\/?$/iu.exec(url.pathname);
  if (url.host === "gist.github.com" && gist) {
    return new URL(`https://gist.github.com/${gist[1]}/${gist[2]}/archive/${gist[3] ?? "HEAD"}.zip`);
  }
  return url;
}

export async function downloadPlugin(url: URL, guard: HopGuard = hopGuard("")): Promise<Buffer> {
  const signal = AbortSignal.timeout(60000);
  try {
    for (let hop = 0; hop <= 5; hop++) {
      const pinned = await guard.check(url.href);
      if (!pinned) throw new ConfigError("plugin download requires a reachable public HTTPS host");
      const response = await guard.request(pinned, {
        signal, maxBytes: MAX_DOWNLOAD + 1, headers: { "User-Agent": "Ardia-CLI", "Accept-Encoding": "identity" },
      });
      if (response.status === 200) {
        const data = Buffer.from(await response.arrayBuffer());
        if (data.length > MAX_DOWNLOAD) throw new ConfigError("plugin download exceeds 64 MB");
        return data;
      }
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
        throw new ConfigError(`plugin download failed (HTTP ${response.status})`);
      }
      url = secureUrl(location, url);
    }
    throw new ConfigError("too many plugin download redirects");
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError("couldn't download the plugin over HTTPS");
  }
}

function readArchive(file: string): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_DOWNLOAD) throw new ConfigError("expected a plugin archive up to 64 MB");
    const data = Buffer.alloc(stat.size);
    let at = 0;
    while (at < data.length) {
      const count = fs.readSync(fd, data, at, data.length - at, null);
      if (!count) throw new ConfigError("incomplete plugin archive");
      at += count;
    }
    return data;
  } finally {
    fs.closeSync(fd);
  }
}

async function* entries(data: Buffer) {
  if (data[0] === 0x1f && data[1] === 0x8b) {
    yield* readTar(gunzipSync(data, { maxOutputLength: MAX_EXPANDED }), MAX_ENTRIES);
    return;
  }
  const zip = await fromBufferPromise(data, { strictFileNames: true });
  try {
    if (zip.entryCount > MAX_ENTRIES) throw new ConfigError("too many plugin archive entries");
    let remaining = MAX_EXPANDED;
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      const mode = entry.externalFileAttributes >>> 16;
      const kind = mode & 0o170000;
      const dir = name.endsWith("/");
      if (kind && kind !== (dir ? 0o040000 : 0o100000)) throw new ConfigError("plugin archives cannot contain links or special files");
      if (dir) continue;
      remaining -= entry.uncompressedSize;
      if (remaining < 0) throw new ConfigError("expanded plugin exceeds 200 MB");
      const chunks: Buffer[] = [];
      const stream = await zip.openReadStreamPromise(entry);
      for await (const chunk of stream) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      if (crc32(bytes) !== entry.crc32) throw new ConfigError("invalid plugin ZIP checksum");
      yield { name, mode, type: "file", data: bytes };
    }
  } finally {
    zip.close();
  }
}

export async function unpackPlugin(data: Buffer, root: string): Promise<string> {
  try {
    for await (const entry of entries(data)) {
      if (entry.type === "dir") continue;
      const name = entry.name.replace(/^(?:\.\/)+/u, "");
      const parts = name.split("/");
      if (entry.type !== "file" || /[\\:\0]/u.test(name) || parts.length > 64 ||
          parts.some((part) => !part || part === "." || part === "..")) {
        throw new ConfigError("unsafe plugin archive entry");
      }
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, entry.data, { flag: "wx", mode: entry.mode & 0o100 ? 0o700 : 0o600 });
    }
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError("couldn't unpack plugin (expected a valid ZIP or tar.gz within size limits)");
  }
  const children = fs.readdirSync(root);
  const folder = children.length === 1 && children[0] !== MANIFEST ? path.join(root, children[0]!) : root;
  if (!fs.statSync(path.join(folder, MANIFEST), { throwIfNoEntry: false })?.isFile()) {
    throw new ConfigError("expected plugin.json at the archive root or inside a single folder");
  }
  return folder;
}

export async function withPluginArchive(
  source: Extract<ReturnType<typeof pluginSource>, { kind: "archive" | "url" }>,
  install: (folder: string) => Promise<number>,
): Promise<number> {
  const bytes = source.kind === "url" ? await downloadPlugin(source.url) : readArchive(source.file);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-plugin-"));
  try {
    return await install(await unpackPlugin(bytes, root));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
