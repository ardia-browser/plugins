import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { manifestId, manifestProblems } from "../src/plugin-rules.ts";
import type { JsonObject } from "../src/json.ts";
import { loadJson } from "../src/util/json-decode.ts";

const CLI_MANIFEST = path.resolve(import.meta.dir, "..", "..", "plugin.json");
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-plugin-v3-"));

afterAll(() => {
  fs.rmSync(DATA, { recursive: true, force: true });
});

function parse(text: string): JsonObject {
  return loadJson(text) as JsonObject;
}

describe("manifest v3 validation", () => {
  test("plugins/cli/plugin.json passes manifest v3 checks", () => {
    const doc = parse(fs.readFileSync(CLI_MANIFEST, "utf8"));
    expect(doc.get("manifest")).toBe(3n);
    expect(manifestId(doc)).toBe("cli");
    expect(manifestProblems({ data_dir: DATA }, doc)).toEqual([]);
  });

  test("accepts site switches and a page bar as the plugin's only contribution", () => {
    const doc = parse(
      JSON.stringify({
        manifest: 3,
        id: "developer-mode",
        name: "Developer Mode",
        contributes: {
          siteSwitches: [{ key: "on", title: "Developer Mode", icon: "hammer" }],
          pageBar: {
            look: "stripes",
            when: { siteSwitch: "on" },
            buttons: ["siteControls", "address", "copyLink", "|", "console", "network", "inspect", "|", "extensions", "split"],
          },
        },
      }),
    );
    expect(manifestProblems({ data_dir: DATA }, doc)).toEqual([]);
  });

  test("says what to fix in broken site switches and page bars", () => {
    const doc = parse(
      JSON.stringify({
        manifest: 3,
        id: "developer-mode",
        name: "Developer Mode",
        contributes: {
          siteSwitches: [
            { key: "on", title: "On", icon: "hammer" },
            { key: "on", title: "", icon: "Not An Icon", extra: 1 },
          ],
          pageBar: {
            look: "glass",
            when: { siteSwitch: "missing", localAddresses: "x" },
            buttons: ["console", "bogus", "|", "|", "console"],
          },
        },
      }),
    );
    const problems = manifestProblems({ data_dir: DATA }, doc);
    for (const expected of [
      "contributes.siteSwitches[1].extra isn't a key of contributes.siteSwitches[1]",
      "contributes.siteSwitches[1].key on is already used",
      "contributes.siteSwitches[1].title must be 1 to 64 bytes",
      "contributes.siteSwitches[1].icon must be a symbol name like hammer or wrench.and.screwdriver",
      "contributes.pageBar.look must be stripes",
      "contributes.pageBar.when.localAddresses isn't a key of contributes.pageBar.when",
      "contributes.pageBar.when.siteSwitch must name one of this plugin's siteSwitches",
      "contributes.pageBar.buttons[1] must be |, siteControls, address, copyLink, console, network, inspect, extensions or split",
      "contributes.pageBar.buttons[4] repeats console",
    ]) {
      expect(problems).toContain(expected);
    }
  });

  test("rejects missing capabilities.programs when contributes.programs is declared", () => {
    const doc = parse(
      JSON.stringify({
        manifest: 3,
        id: "tool",
        name: "Tool",
        main: "dist/main.js",
        contributes: { programs: [{ name: "tool", path: "bin/tool" }] },
      }),
    );
    expect(manifestProblems({ data_dir: DATA }, doc)).toContain("contributes.programs needs capabilities.programs");
  });

  test("rejects invalid v3 ids and unknown capabilities", () => {
    const doc = parse(
      JSON.stringify({
        manifest: 3,
        id: "Bad_ID",
        name: "Bad",
        main: "dist/main.js",
        capabilities: { bogus: true },
      }),
    );
    const problems = manifestProblems({ data_dir: DATA }, doc);
    expect(problems).toContain("id must be 1 to 64 lowercase letters, digits and dashes");
    expect(problems).toContain("capabilities.bogus is not a capability Ardia knows");
  });

  test("rejects bidi control characters and invalid detail capability values", () => {
    const doc = parse(
      JSON.stringify({
        manifest: 3,
        id: "tool",
        name: "Safe\u202eName",
        main: "dist/main.js",
        capabilities: { process: 123, fs: ["ok", ""], net: {}, webview: true },
      }),
    );
    const problems = manifestProblems({ data_dir: DATA }, doc);
    expect(problems).toContain("name must be 1 to 80 bytes with no control characters");
    expect(problems).toContain("capabilities.process must be true, false or a list of what it uses");
    expect(problems).toContain("capabilities.fs items must be short text with no control characters");
    expect(problems).toContain("capabilities.net must be true, false or a list of what it uses");
    expect(problems).toContain("capabilities.webview must be a list of origins or patterns");
  });

  test("rejects unknown top-level or nested keys and malformed versions", () => {
    const doc = parse(
      JSON.stringify({
        manifest: 3,
        id: "tool",
        name: "Tool",
        version: "not-semver",
        main: "dist/main.js",
        permissions: { secrets: true },
        process: { run: ["/bin/sh"] },
        capabilities: { programs: true },
        contributes: {
          bogus: [],
          programs: [{ name: "tool", path: "bin/tool", extra: true }],
        },
        telemetry: { title: "Usage", items: ["Count"], extra: 1 },
      }),
    );
    const problems = manifestProblems({ data_dir: DATA }, doc);
    expect(problems).toContain("permissions isn't a key of a manifest v3 plugin");
    expect(problems).toContain("process isn't a key of a manifest v3 plugin");
    expect(problems).toContain("version must be MAJOR.MINOR.PATCH (optional -prerelease)");
    expect(problems).toContain("contributes.bogus isn't a key of contributes");
    expect(problems).toContain("contributes.programs[0].extra isn't a key of contributes.programs[0]");
    expect(problems).toContain("telemetry.extra isn't a key of telemetry");
  });

  test("rejects malformed contribution lists and does not count them as entry points", () => {
    const doc = parse(
      JSON.stringify({
        manifest: 3,
        id: "tool",
        name: "Tool",
        contributes: { docks: [null], shortcuts: "nope" },
      }),
    );
    const problems = manifestProblems({ data_dir: DATA }, doc);
    expect(problems).toContain("contributes.docks must hold objects");
    expect(problems).toContain("contributes.shortcuts must be a list of at most 64");
    expect(problems).toContain("a plugin needs main, a dock, a slot or a contribution");
  });
});
