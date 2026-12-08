import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { envSet, home, join, LINUX, purePath } from "./paths.ts";
import { SOCKET_FILE } from "./protocol.ts";

export function webuiDataDir(): string {
  const configHome = envSet("ARDIA_CONFIG_HOME");
  if (configHome !== undefined) return join(purePath(configHome), "ardia");
  const xdg = envSet("XDG_CONFIG_HOME");
  return join(xdg !== undefined ? purePath(xdg) : join(home(), ".config"), "ardia");
}

export function gpuiDataDir(): string {
  const xdg = envSet("XDG_DATA_HOME");
  return join(xdg !== undefined ? purePath(xdg) : join(home(), ".local", "share"), "ardia-gpui");
}

export function appSocket(root: string, linux: boolean = LINUX): string | undefined {
  return linux && root === webuiDataDir() ? join(gpuiDataDir(), SOCKET_FILE) : undefined;
}

function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

export function chooseSocket(candidates: readonly [string, ...string[]]): string {
  return candidates.find(present) ?? candidates.find((file) => present(dirname(file))) ?? candidates[0];
}
