import type { Flags } from "./parse.ts";

export const CDP_METHOD = /^[A-Z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/u;
export const CDP_USAGE =
  "cdp <Domain.method> [--params <json>|-] [--param k=v | k:=json] [--target browser|<tab>] [--session <sessionId>] [--timeout 30s]";
export const CDP_SUBCOMMANDS = ["events", "wait", "session", "reset"] as const;
export type CdpSubcommand = "call" | (typeof CDP_SUBCOMMANDS)[number];
export const CDP_SUBCOMMAND_USAGE: Readonly<Record<CdpSubcommand, string>> = {
  call: CDP_USAGE,
  events: "cdp events [--target browser|<tab>] [--session <sessionId>] [--match <pattern>] [--limit 100] [--since <seq>] [--clear]",
  wait: "cdp wait <Domain.event|Domain.*> [--target browser|<tab>] [--session <sessionId>] [--since <seq>] [--timeout 10s]",
  session: "cdp session [--target browser|<tab>]",
  reset: "cdp reset [--target browser|<tab>]",
};
export const CDP_SUBCOMMAND_FLAGS: Readonly<Record<CdpSubcommand, Flags>> = {
  call: { "--params": "value", "--param": "multi", "--target": "value", "--session": "value", "--timeout": "value" },
  events: { "--target": "value", "--session": "value", "--match": "value", "--limit": "value", "--since": "value", "--clear": "bool" },
  wait: { "--target": "value", "--session": "value", "--since": "value", "--timeout": "value" },
  session: { "--target": "value" },
  reset: { "--target": "value" },
};
export const CDP_FLAGS: Flags = Object.assign({}, ...Object.values(CDP_SUBCOMMAND_FLAGS)) as Flags;

export const LISTENING_CDP: ReadonlySet<CdpSubcommand> = new Set(["events", "wait", "session"]);

export function cdpSubcommand(argv: readonly string[]): CdpSubcommand {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (token === "--") return "call";
    if (token.startsWith("-")) {
      const name = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
      if (CDP_FLAGS[name] !== undefined && CDP_FLAGS[name] !== "bool" && !token.includes("=")) index += 1;
      continue;
    }
    return (CDP_SUBCOMMANDS as readonly string[]).includes(token) ? (token as CdpSubcommand) : "call";
  }
  return "call";
}

export function listensOnly(argv: readonly string[]): boolean {
  return LISTENING_CDP.has(cdpSubcommand(argv));
}
