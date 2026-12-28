import { dataRoot } from "./control.ts";
import { controlFilePath, EndpointError, type ControlRecord, readControlFile } from "./browse/endpoint.ts";
import { dirname } from "node:path";
import { envSet, expandUser, join, LINUX, purePath } from "./paths.ts";
import { CONTROL_FILE, gpuiDataDir, present, webuiDataDir } from "./socket-folder.ts";

export { controlFilePath, dataRoot, EndpointError };

export function chromiumDir(root: string, linux = LINUX, named = false): string {
  return dirname(controlFilePath(root, linux, named));
}

export function explicitDataRoot(dataDir: string | undefined): string | null {
  const root = dataDir || envSet("ARDIA_DATA_DIR");
  return root ? purePath(expandUser(root)) : null;
}

export function appDataRoot(dataDir: string | undefined, linux = LINUX): string {
  const named = explicitDataRoot(dataDir);
  if (named !== null || !linux) return named ?? dataRoot(undefined);
  const [old, current] = [webuiDataDir(), gpuiDataDir()];
  return present(join(old, CONTROL_FILE)) && !present(join(current, "Chromium", CONTROL_FILE)) ? old : current;
}

export function requireControl(root: string, named = false): ControlRecord {
  return readControlFile(controlFilePath(root, LINUX, named), undefined, true, named ? root : undefined);
}
