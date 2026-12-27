import fs from "node:fs";
import { constants } from "node:os";
import { basename, join, resolve, toNamespacedPath } from "node:path";
import { dlopen, ptr, toArrayBuffer, type Pointer } from "bun:ffi";

export const INVALID_HANDLE = 0xffffffffffffffffn;
const { errno } = constants;
const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const SHARE_ALL = 7;
const OPEN_EXISTING = 3;
const OPEN_ALWAYS = 4;
const OPEN_REPARSE_POINT = 0x00200000;

function loadKernel() {
  return dlopen("kernel32.dll", {
    CloseHandle: { args: ["u64"], returns: "bool" },
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" },
    GetLastError: { args: [], returns: "u32" },
    MoveFileExW: { args: ["ptr", "ptr", "u32"], returns: "bool" },
    LockFileEx: { args: ["u64", "u32", "u32", "u32", "u32", "ptr"], returns: "bool" },
    OpenProcess: { args: ["u32", "bool", "u32"], returns: "u64" },
    CreateJobObjectW: { args: ["ptr", "ptr"], returns: "u64" },
    SetInformationJobObject: { args: ["u64", "i32", "ptr", "u32"], returns: "bool" },
    AssignProcessToJobObject: { args: ["u64", "u64"], returns: "bool" },
    QueryInformationJobObject: { args: ["u64", "i32", "ptr", "u32", "ptr"], returns: "bool" },
    TerminateJobObject: { args: ["u64", "u32"], returns: "bool" },
    QueryFullProcessImageNameW: { args: ["u64", "u32", "ptr", "ptr"], returns: "bool" },
    K32GetProcessMemoryInfo: { args: ["u64", "ptr", "u32"], returns: "bool" },
    GetProcessTimes: { args: ["u64", "ptr", "ptr", "ptr", "ptr"], returns: "bool" },
    CreateToolhelp32Snapshot: { args: ["u32", "u32"], returns: "u64" },
    Process32FirstW: { args: ["u64", "ptr"], returns: "bool" },
    Process32NextW: { args: ["u64", "ptr"], returns: "bool" },
    CreateNamedPipeW: { args: ["ptr", "u32", "u32", "u32", "u32", "u32", "u32", "ptr"], returns: "u64" },
    ConnectNamedPipe: { args: ["u64", "ptr"], returns: "bool" },
    GetNamedPipeClientProcessId: { args: ["u64", "ptr"], returns: "bool" },
    GetNamedPipeServerProcessId: { args: ["u64", "ptr"], returns: "bool" },
    ReadFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "bool" },
    WriteFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "bool" },
    GetOverlappedResult: { args: ["u64", "ptr", "ptr", "bool"], returns: "bool" },
    CancelIoEx: { args: ["u64", "ptr"], returns: "bool" },
    CreateEventW: { args: ["ptr", "bool", "bool", "ptr"], returns: "u64" },
    LocalFree: { args: ["u64"], returns: "u64" },
  }).symbols;
}

function loadSecurity() {
  return dlopen("advapi32.dll", {
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "bool" },
    OpenProcessToken: { args: ["u64", "u32", "ptr"], returns: "bool" },
    GetTokenInformation: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "bool" },
    ConvertSidToStringSidW: { args: ["u64", "ptr"], returns: "bool" },
  }).symbols;
}

let kernel: ReturnType<typeof loadKernel> | undefined;
let security: ReturnType<typeof loadSecurity> | undefined;
export function win32Api() {
  return kernel ??= loadKernel();
}

const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION = 1;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;

export class WindowsJob {
  private constructor(private readonly handle: bigint) {}

  static create(): WindowsJob | undefined {
    const api = win32Api();
    const handle = api.CreateJobObjectW(null, null);
    if (handle === 0n) return undefined;
    const job = new WindowsJob(handle);
    if (job.limit(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)) return job;
    job.close();
    return undefined;
  }

  private limit(flags: number): boolean {
    const limits = Buffer.alloc(144);
    limits.writeUInt32LE(flags, 16);
    return win32Api().SetInformationJobObject(this.handle, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, ptr(limits), limits.length);
  }

  outlive(): boolean {
    return this.limit(0);
  }

  assign(pid: number): boolean {
    const api = win32Api();
    const child = api.OpenProcess(PROCESS_TERMINATE | PROCESS_SET_QUOTA, false, pid);
    if (child === 0n) return false;
    try {
      return api.AssignProcessToJobObject(this.handle, child);
    } finally {
      api.CloseHandle(child);
    }
  }

  alive(): boolean {
    const counts = Buffer.alloc(48);
    return !win32Api().QueryInformationJobObject(this.handle, JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION, ptr(counts), counts.length, null)
      || counts.readUInt32LE(40) > 0;
  }

  terminate(): boolean {
    return win32Api().TerminateJobObject(this.handle, 1);
  }

  close(): void {
    win32Api().CloseHandle(this.handle);
  }
}

export function wide(value: string): Buffer {
  return Buffer.from(value + "\0", "utf16le");
}

function winError(code: string, number: number, path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code + ": " + path), { code, errno: -number, path });
}

type Opened = { path: string; lock?: bigint; dev: bigint; ino: bigint };
const descriptors = new Map<number, Opened>();
export const directoryFlag = fs.constants.O_DIRECTORY ?? 0x40000000;

export function openWindows(path: string, flags: number, mode = 0o600): number {
  const folder = (flags & directoryFlag) !== 0;
  const filename = resolve(path);
  const before = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
  if (before?.isSymbolicLink()) throw winError("ELOOP", errno.ELOOP, path);
  if (folder && !before?.isDirectory()) throw before ? winError("ENOTDIR", errno.ENOTDIR, path) : winError("ENOENT", errno.ENOENT, path);
  if (!folder && before && !before.isFile() && !before.isDirectory()) throw winError("EINVAL", errno.EINVAL, path);
  if (before?.isDirectory() && flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) throw winError("EISDIR", errno.EISDIR, path);
  const fd = fs.openSync(filename, flags & ~(directoryFlag | fs.constants.O_TRUNC), mode);
  try {
    const held = fs.fstatSync(fd, { bigint: true });
    const current = fs.lstatSync(filename, { bigint: true });
    if (current.isSymbolicLink() || current.dev !== held.dev || current.ino !== held.ino) throw winError("ELOOP", errno.ELOOP, path);
    if (flags & fs.constants.O_TRUNC) fs.ftruncateSync(fd, 0);
    descriptors.set(fd, { path: filename, dev: held.dev, ino: held.ino });
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

export function windowsPathAt(fd: number, name?: string | Buffer): string {
  const entry = descriptors.get(fd);
  if (!entry) throw winError("EBADF", errno.EBADF, "directory descriptor");
  const current = fs.lstatSync(entry.path, { bigint: true });
  if (current.isSymbolicLink() || current.dev !== entry.dev || current.ino !== entry.ino) throw winError("ELOOP", errno.ELOOP, entry.path);
  if (name === undefined) return entry.path;
  const child = name.toString();
  if (child === ".") return entry.path;
  if (!child || child === ".." || /[\\/:\0]/u.test(child) || /[. ]$/u.test(child) || /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu.test(child)) {
    throw winError("EINVAL", errno.EINVAL, child);
  }
  return join(entry.path, child);
}

export function closeWindows(fd: number): void {
  const entry = descriptors.get(fd);
  descriptors.delete(fd);
  if (entry?.lock !== undefined) win32Api().CloseHandle(entry.lock);
  fs.closeSync(fd);
}

export function renameWindows(from: string, to: string): number {
  const api = win32Api();
  if (api.MoveFileExW(ptr(wide(toNamespacedPath(resolve(from)))), ptr(wide(toNamespacedPath(resolve(to)))), 0)) return 0;
  switch (api.GetLastError()) {
    case 2:
    case 3: return errno.ENOENT;
    case 5: return errno.EACCES;
    case 17: return errno.EXDEV;
    case 80:
    case 183: return errno.EEXIST;
    default: return errno.EIO;
  }
}

export function lockWindows(fd: number, exclusive: boolean, wait: boolean): boolean {
  const entry = descriptors.get(fd);
  if (entry?.lock !== undefined) return true;
  const file = windowsPathAt(fd);
  const directory = fs.fstatSync(fd).isDirectory();
  const target = directory ? join(file, ".ardia-directory.lock") : file;
  const api = win32Api();
  const handle = api.CreateFileW(ptr(wide(toNamespacedPath(target))), (GENERIC_READ | (exclusive || directory ? GENERIC_WRITE : 0)) >>> 0, SHARE_ALL, null, directory ? OPEN_ALWAYS : OPEN_EXISTING, OPEN_REPARSE_POINT, 0n);
  if (handle === INVALID_HANDLE) throw winError("EACCES", errno.EACCES, target);
  const position = Buffer.alloc(32);
  if (api.LockFileEx(handle, (exclusive ? 2 : 0) | (wait ? 0 : 1), 0, 0xffffffff, 0xffffffff, ptr(position))) {
    if (entry) entry.lock = handle;
    return true;
  }
  const problem = api.GetLastError();
  api.CloseHandle(handle);
  if (problem === 33 && !wait) return false;
  throw winError("EIO", errno.EIO, target);
}

let selfSid: string | undefined;

export function processSid(pid: number): string | undefined {
  const api = win32Api();
  const advapi = security ??= loadSecurity();
  const processHandle = api.OpenProcess(0x1000, false, pid);
  if (processHandle === 0n) return undefined;
  const token = Buffer.alloc(8);
  try {
    if (!advapi.OpenProcessToken(processHandle, 8, ptr(token))) return undefined;
    const handle = token.readBigUInt64LE();
    try {
      const size = Buffer.alloc(4);
      const user = Buffer.alloc(128);
      if (!advapi.GetTokenInformation(handle, 1, ptr(user), user.length, ptr(size))) return undefined;
      const sid = Buffer.alloc(8);
      if (!advapi.ConvertSidToStringSidW(user.readBigUInt64LE(), ptr(sid))) return undefined;
      const address = sid.readBigUInt64LE();
      try {
        let text = "";
        for (let i = 0; i < 184; i += 1) {
          const ch = new DataView(toArrayBuffer(Number(address) as Pointer, i * 2, 2)).getUint16(0, true);
          if (!ch) return text;
          text += String.fromCharCode(ch);
        }
        return undefined;
      } finally {
        api.LocalFree(address);
      }
    } finally {
      api.CloseHandle(handle);
    }
  } finally {
    api.CloseHandle(processHandle);
  }
}

export function ownerOnlyPipe(file: string, first: boolean): bigint {
  const api = win32Api();
  const advapi = security ??= loadSecurity();
  const sddl = wide("D:P(A;;GA;;;" + windowsSid() + ")");
  const descriptor = Buffer.alloc(8);
  if (!advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW(ptr(sddl), 1, ptr(descriptor), null)) return INVALID_HANDLE;
  const address = descriptor.readBigUInt64LE();
  const attributes = Buffer.alloc(24);
  attributes.writeUInt32LE(attributes.length);
  attributes.writeBigUInt64LE(address, 8);
  try {
    return api.CreateNamedPipeW(ptr(wide(file)), 0x40000003 | (first ? 0x80000 : 0), 8, 255, 65536, 65536, 0, ptr(attributes));
  } finally {
    api.LocalFree(address);
  }
}

export function windowsSid(): string {
  const sid = selfSid ??= processSid(process.pid);
  if (!sid) throw new Error("couldn't determine the current Windows user SID");
  return sid;
}

export function windowsFootprint(pid: number): number | null {
  const api = win32Api();
  const handle = api.OpenProcess(0x1000, false, pid);
  if (handle === 0n) return null;
  const memory = Buffer.alloc(72);
  memory.writeUInt32LE(memory.length);
  try {
    return api.K32GetProcessMemoryInfo(handle, ptr(memory), memory.length) ? Number(memory.readBigUInt64LE(16)) : null;
  } finally {
    api.CloseHandle(handle);
  }
}

function processRow(pid: number): { ppid: number; name: string } | undefined {
  const api = win32Api();
  const snapshot = api.CreateToolhelp32Snapshot(2, 0);
  if (snapshot === INVALID_HANDLE) return undefined;
  const entry = Buffer.alloc(568);
  entry.writeUInt32LE(entry.length);
  try {
    for (let ok = api.Process32FirstW(snapshot, ptr(entry)); ok; ok = api.Process32NextW(snapshot, ptr(entry))) {
      if (entry.readUInt32LE(8) === pid) {
        const name = entry.toString("utf16le", 44).split("\0")[0] ?? "";
        return { ppid: entry.readUInt32LE(32), name };
      }
    }
    return undefined;
  } finally {
    api.CloseHandle(snapshot);
  }
}

export function windowsProcess(pid: number): { ppid: number; started: string; name: string; path: string } | null {
  const api = win32Api();
  const handle = api.OpenProcess(0x1000, false, pid);
  if (handle === 0n) return null;
  try {
    const row = processRow(pid);
    if (!row) return null;
    const times = Buffer.alloc(32);
    const file = Buffer.alloc(65536);
    const length = Buffer.alloc(4);
    length.writeUInt32LE(file.length / 2);
    if (!api.GetProcessTimes(handle, ptr(times), ptr(times, 8), ptr(times, 16), ptr(times, 24))) return null;
    const path = api.QueryFullProcessImageNameW(handle, 0, ptr(file), ptr(length)) ? file.toString("utf16le", 0, length.readUInt32LE() * 2) : "";
    return { ppid: row.ppid, started: times.readBigUInt64LE().toString(), name: row.name || basename(path), path };
  } finally {
    api.CloseHandle(handle);
  }
}
