import type { Flags } from "../commands/parse.ts";

export const SCRIPT_SOURCE_FLAGS: Flags = {
  "--timeout": "value",
  "--stdin": "bool",
  "--repl": "bool",
  "--persist": "bool",
  "--reset": "bool",
  "--file": "value",
  "-f": "value",
  "--eval": "value",
  "-e": "value",
  "-c": "value",
  "--close": "bool",
  "--keep": "multi",
  "--ephemeral": "bool",
  "--cleanup": "bool",
};

export const SCRIPT_SOURCE_ALIASES = { "-f": "--file", "-e": "--eval", "-c": "--eval", "--persist": "--repl", "--ephemeral": "--close", "--cleanup": "--close" };
