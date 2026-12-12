import { spawnSync } from "node:child_process";
import { readlinkSync } from "node:fs";
import { uid } from "./paths.ts";

export function browserProcess(listing: string, platform: NodeJS.Platform, executable = (pid: string) => readlinkSync(`/proc/${pid}/exe`)): boolean {
  for (const line of listing.split(/\r?\n/u)) {
    if (platform === "win32") {
      const match = /^"Ardia\.exe","(\d+)",/iu.exec(line);
      if (match && Number(match[1]) !== process.pid) return true;
      continue;
    }
    const row = /^\s*(\d+)\s+(\S+)\s+(.+)$/u.exec(line);
    if (!row?.[1] || Number(row[1]) === process.pid || row[2]?.startsWith("Z")) continue;
    const command = row[3] ?? "";
    if (platform === "darwin" && /\.app\/Contents\/MacOS\/[Aa]rdia$/u.test(command)) return true;
    if (platform === "linux" && command === "chrome") {
      try {
        if (executable(row[1]).replace(/ \(deleted\)$/u, "").endsWith("/lib/ardia/chrome")) return true;
      } catch {}
    }
  }
  return false;
}

export function browserRunning(): boolean {
  try {
    const windows = process.platform === "win32";
    const command = windows ? "C:\\Windows\\System32\\tasklist.exe" : "/bin/ps";
    const args = windows ? ["/FI", "IMAGENAME eq Ardia.exe", "/FO", "CSV", "/NH"] : ["-U", String(uid()), "-o", "pid=,stat=,comm="];
    const result = spawnSync(command, args, { encoding: "utf8", timeout: 500, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    return result.status === 0 && browserProcess(result.stdout, process.platform);
  } catch {
    return false;
  }
}
