import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { envSet, home, join, LINUX, purePath } from "./paths.ts";
import { SOCKET_FILE } from "./protocol.ts";

// Chromium's user data dir on Linux, which the retired WebUI app used as its whole data folder: ArdiaControl.json and
// ArdiaControl.sock sit in it. An Ardia that adopts that profile keeps ArdiaControl.json there too.
export function webuiDataDir(): string {
  const configHome = envSet("ARDIA_CONFIG_HOME");
  if (configHome !== undefined) return join(purePath(configHome), "ardia");
  const xdg = envSet("XDG_CONFIG_HOME");
  return join(xdg !== undefined ? purePath(xdg) : join(home(), ".config"), "ardia");
}

// The data folder the Linux app binds ArdiaControl.sock in: default_data_dir in ardia crates/ardia-app/src/cli.rs,
// which takes any non-empty XDG_DATA_HOME.
export function gpuiDataDir(): string {
  const xdg = envSet("XDG_DATA_HOME");
  return join(xdg !== undefined ? purePath(xdg) : join(home(), ".local", "share"), "ardia-gpui");
}

// Where the app that wrote an ArdiaControl.json in `root` binds its socket when that isn't beside it: only for the
// installed Linux profile folder, which the current app adopts as its Chromium profile while it keeps its own data
// folder, and so its socket, apart. Browse follows the control file it read, whichever way that folder was chosen;
// the socket commands (control.ts socketFile) know whether the folder was named and don't use this.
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

// The first candidate with a socket. With none, the first whose folder exists, so a line about a missing socket names
// the folder of the Ardia that is installed, and else the first.
export function chooseSocket(candidates: readonly [string, ...string[]]): string {
  return candidates.find(present) ?? candidates.find((file) => present(dirname(file))) ?? candidates[0];
}
