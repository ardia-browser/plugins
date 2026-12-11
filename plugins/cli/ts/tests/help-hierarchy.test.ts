import { describe, expect, test } from "bun:test";
import { commandName } from "../src/browse/args.ts";
import { commandHelp } from "../src/browse/help.ts";
import { OVERVIEW, OVERVIEW_ALL } from "../src/browse/help-text.ts";
import { renderAt } from "../src/help.ts";
import { parseRoute } from "../src/route.ts";
import { checkCommand } from "../src/skill-examples.ts";

describe("layered CLI --help hierarchy", () => {
  test("ardia browse --help leads with the 3-layer mental model and stays concise", () => {
    const overview = commandHelp(undefined);
    expect(overview).toBe(OVERVIEW);
    expect(overview.split("\n").length).toBeLessThan(70);
    expect(overview).toContain("Primary (multi-step & agents):");
    expect(overview).toContain("repl [file.js | '<code>']");
    expect(overview).toContain("Core CLI:");
    for (const verb of ["here", "open", "snapshot", "read", "click", "fill", "screenshot", "wait", "tab", "cdp", "close", "form", "query"]) {
      expect(overview).toContain(verb);
    }
    expect(overview).toContain("--help-all");
    expect(overview).toContain("help --all");
  });

  test("ardia browse --help-all and help --all print the full categorized 80-command catalog", () => {
    const full = commandHelp("--all");
    expect(full).toBe(OVERVIEW_ALL);
    expect(commandHelp("--help-all")).toBe(OVERVIEW_ALL);
    expect(commandHelp(undefined, true)).toBe(OVERVIEW_ALL);
    for (const section of ["Primary", "Core Commands:", "Input:", "Forms & Extract:", "DevTools:", "Storage & Auth:", "Recording & Flows:", "Session & Tabs:"]) {
      expect(full).toContain(section);
    }
    expect(commandName(["--help-all"])).toBe("help");
    expect(checkCommand("ardia browse --help-all")).toEqual([]);
    expect(checkCommand("ardia browse help --all")).toEqual([]);
    expect(checkCommand("ardia --help-all")).toEqual([]);
  });

  test("ardia browse <cmd> --help still prints detailed help for every command", () => {
    expect(commandHelp("read")).toContain("--tabs | --js | --fetch");
    expect(commandHelp("read-urls")).toContain("ardia browse read-urls");
    expect(commandHelp("cdp")).toContain("ardia browse cdp <Domain.method>");
    expect(commandHelp("network")).toContain("ardia browse network requests");
  });

  test("top-level ardia --help groups Core and More commands, and --help-all expands all", () => {
    const compact = renderAt(80);
    expect(compact).toBeDefined();
    expect(compact).toContain("core commands:");
    expect(compact).toContain("more commands:");
    expect(compact).toContain("--help-all");
    for (const core of ["browse", "computer", "tabs", "notes", "config", "mcp", "skills", "call"]) {
      expect(compact).toContain(`  ${core}`);
    }
    const expanded = renderAt(80, true);
    expect(expanded).toBeDefined();
    expect(expanded!.length).toBeGreaterThan(compact!.length);
    for (const extra of ["repl", "windows", "groups", "pinned", "history", "hooks", "scripts", "theme", "plugins", "guide"]) {
      expect(expanded).toContain(`  ${extra}`);
    }
    expect(parseRoute(["--help-all"])).toEqual({ kind: "help", all: true });
    expect(parseRoute(["--help"])).toEqual({ kind: "help" });
  });
});
