import assert from "node:assert/strict";
import { beforeAll, describe, test } from "bun:test";
import "./libc-loaded.ts";
import { run } from "../src/proc/group.ts";

const LIMIT_S = 4;
const env = { ...process.env, DYLD_INSERT_LIBRARIES: undefined };

async function short(): Promise<string> {
  const ran = await run(["/bin/sh", "-c", "echo out; echo err >&2; exit 3"], { timeout: LIMIT_S, env }).catch((error: Error) => error);
  return ran instanceof Error ? ran.constructor.name : `${ran.code} ${ran.stdout}${ran.stderr}`;
}

const reported = (outcome: string) => assert.equal(outcome, "3 out\nerr\n");

let inFileHook = "";
beforeAll(async () => {
  inFileHook = await short();
}, 20_000);

test("the first test", async () => reported(await short()), 20_000);
test("the file's beforeAll", () => reported(inFileHook));
test("after a test that starts nothing", async () => reported(await short()), 20_000);

describe("a group", () => {
  let inGroupHook = "";
  beforeAll(async () => {
    inGroupHook = await short();
  }, 20_000);
  test("the group's beforeAll", () => reported(inGroupHook));
});
