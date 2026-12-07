import type { JsonObject, Value } from "./json.ts";
import { isDict, isList } from "./pyvalue.ts";

const ID_V3 = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const PROGRAM_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/u;
const ENTRY_EXTS = new Set(["ts", "tsx", "js", "jsx", "mjs"]);
const KNOWN_CAPS = new Set([
  "process",
  "fs",
  "net",
  "tabs",
  "browser",
  "cdp",
  "storage",
  "theme",
  "secrets",
  "clipboard",
  "worker",
  "shortcuts",
  "chrome",
  "uiOverrides",
  "windowRoot",
  "tabViewport",
  "webview",
  "privateWindows",
  "extensions",
  "scripts",
  "programs",
]);
const BOOL_CAPS = new Set([
  "tabs",
  "browser",
  "cdp",
  "storage",
  "theme",
  "secrets",
  "clipboard",
  "worker",
  "shortcuts",
  "chrome",
  "uiOverrides",
  "windowRoot",
  "tabViewport",
  "privateWindows",
  "extensions",
  "programs",
]);

const DETAIL_CAPS = new Set(["process", "fs", "net", "scripts"]);
const DISALLOWED_TEXT = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

function hasControl(text: string): boolean {
  return DISALLOWED_TEXT.test(text);
}

function checkDetailList(key: string, value: Value, allowBoolOrNull: boolean, problems: string[]): void {
  if (allowBoolOrNull && (typeof value === "boolean" || value === null)) return;
  if (!isList(value)) {
    problems.push(
      allowBoolOrNull
        ? `capabilities.${key} must be true, false or a list of what it uses`
        : `capabilities.${key} must be a list of origins or patterns`,
    );
    return;
  }
  if (value.length > 32) {
    problems.push(`capabilities.${key} lists at most 32 items`);
    return;
  }
  if (value.some((item) => !cleanText(item, 256) || !item)) {
    problems.push(`capabilities.${key} items must be short text with no control characters`);
  }
}

function cleanText(value: Value | undefined, max: number): value is string {
  return typeof value === "string" && Buffer.byteLength(value, "utf8") <= max && !hasControl(value);
}

function validRelative(value: Value | undefined): value is string {
  if (typeof value !== "string" || !value || Buffer.byteLength(value, "utf8") > 256) return false;
  if (value.startsWith("/") || hasControl(value)) return false;
  return value
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== ".." && !part.startsWith("~") && !/[\\:\0?]/.test(part));
}

function validEntry(value: Value | undefined): value is string {
  if (!validRelative(value)) return false;
  const dot = value.lastIndexOf(".");
  return dot > 0 && ENTRY_EXTS.has(value.slice(dot + 1));
}

export function isV3Id(value: string): boolean {
  return ID_V3.test(value);
}

export function v3Problems(doc: JsonObject): string[] {
  const problems: string[] = [];
  const id = doc.get("id");
  if (!cleanText(id, 64) || !id || !isV3Id(id)) {
    problems.push("id must be 1 to 64 lowercase letters, digits and dashes");
  }
  const name = doc.get("name");
  if (!cleanText(name, 80) || !name) {
    problems.push("name must be 1 to 80 bytes with no control characters");
  }
  const version = doc.get("version");
  if (version !== undefined && !cleanText(version, 32)) {
    problems.push("version must be at most 32 bytes with no control characters");
  }
  const description = doc.get("description");
  if (description !== undefined && !cleanText(description, 300)) {
    problems.push("description must be at most 300 bytes with no control characters");
  }
  const main = doc.get("main");
  if (main !== undefined && !validEntry(main)) {
    problems.push("main must be a relative .ts, .tsx, .js, .jsx or .mjs path inside the plugin");
  }
  for (const flag of ["official", "alwaysOn"]) {
    const value = doc.get(flag);
    if (value !== undefined && typeof value !== "boolean") {
      problems.push(`${flag} must be true or false`);
    }
  }
  const telemetry = doc.get("telemetry");
  if (telemetry !== undefined) {
    if (!isDict(telemetry)) {
      problems.push("telemetry must be an object");
    } else {
      const title = telemetry.get("title");
      const items = telemetry.get("items");
      if (!cleanText(title, 120) || !title) problems.push("telemetry.title must be 1 to 120 bytes");
      if (!isList(items) || items.length === 0 || items.length > 16) {
        problems.push("telemetry.items must list 1 to 16 disclosures");
      } else {
        items.forEach((item, index) => {
          if (!cleanText(item, 800) || !item) {
            problems.push(`telemetry.items[${index}] must be 1 to 800 bytes`);
          }
        });
      }
    }
  }

  let capPrograms = false;
  const caps = doc.get("capabilities");
  if (caps !== undefined) {
    if (!isDict(caps)) {
      problems.push("capabilities must be an object");
    } else {
      for (const [key, value] of caps) {
        if (!KNOWN_CAPS.has(key)) {
          problems.push(`capabilities.${key} is not a capability Ardia knows`);
          continue;
        }
        if (BOOL_CAPS.has(key) && typeof value !== "boolean") {
          problems.push(`capabilities.${key} must be true or false`);
        } else if (DETAIL_CAPS.has(key)) {
          checkDetailList(key, value, true, problems);
        } else if (key === "webview") {
          checkDetailList(key, value, false, problems);
        }
        if (key === "programs" && value === true) capPrograms = true;
      }
    }
  }

  let hasContribution = false;
  let hasPrograms = false;
  const contributes = doc.get("contributes");
  if (contributes !== undefined) {
    if (!isDict(contributes)) {
      problems.push("contributes must be an object");
    } else {
      for (const key of ["docks", "slots", "extensions", "scripts", "styles", "themes"]) {
        const list = contributes.get(key);
        if (isList(list) && list.length > 0) hasContribution = true;
      }
      const programs = contributes.get("programs");
      if (programs !== undefined) {
        if (!isList(programs) || programs.length > 4) {
          problems.push("contributes.programs must list at most 4 programs");
        } else {
          if (programs.length > 0) {
            hasContribution = true;
            hasPrograms = true;
          }
          programs.forEach((entry, index) => {
            const at = `contributes.programs[${index}]`;
            if (!isDict(entry)) {
              problems.push(`${at} must be an object`);
              return;
            }
            const progName = entry.get("name");
            if (typeof progName !== "string" || !PROGRAM_NAME.test(progName)) {
              problems.push(`${at}.name must be a valid program name`);
            }
            if (!validRelative(entry.get("path"))) {
              problems.push(`${at}.path must be a relative path inside the plugin`);
            }
            const claim = entry.get("claim");
            if (claim !== undefined && typeof claim !== "boolean") {
              problems.push(`${at}.claim must be true or false`);
            }
            const example = entry.get("example");
            if (example !== undefined && (!cleanText(example, 120) || !example)) {
              problems.push(`${at}.example must be 1 to 120 bytes`);
            }
            const afterUpdate = entry.get("afterUpdate");
            if (afterUpdate !== undefined) {
              if (!isList(afterUpdate) || afterUpdate.length > 4) {
                problems.push(`${at}.afterUpdate lists at most 4 commands`);
              } else {
                afterUpdate.forEach((step, stepIndex) => {
                  if (
                    !isList(step) ||
                    step.length === 0 ||
                    step.length > 8 ||
                    step.some((arg) => typeof arg !== "string" || !arg || Buffer.byteLength(arg, "utf8") > 1024 || arg.includes("\0"))
                  ) {
                    problems.push(`${at}.afterUpdate[${stepIndex}] must list 1 to 8 non-empty arguments`);
                  }
                });
              }
            }
          });
        }
      }
    }
  }

  if (hasPrograms && !capPrograms) {
    problems.push("contributes.programs needs capabilities.programs");
  }
  if (main === undefined && !hasContribution) {
    problems.push("a plugin needs main, a dock, a slot or a contribution");
  }
  return problems;
}
