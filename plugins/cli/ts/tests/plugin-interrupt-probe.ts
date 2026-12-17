import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { hopGuard } from "../src/browse/read/netguard.ts";
import { parseCommand, serveCommand } from "../src/cli-command.ts";
import { catchInterrupts } from "../src/control.ts";
import { downloadPlugin } from "../src/plugin-source.ts";
import { runPlugins } from "../src/plugins-cli.ts";
import { CliError } from "../src/util/exceptions.ts";
import { scratch } from "./m3/daemon-helpers.ts";

const t = scratch();
process.env.ARDIA_DATA_DIR = t.data;
process.env.ARDIA_TELEMETRY = "off";
const release = catchInterrupts();
try {
  const guard = hopGuard("", async () => ["93.184.216.34"]);
  let aborted = false;
  guard.request = async (_, { signal }) => {
    await new Promise<void>((resolve) => {
      process.once("SIGINT", () => resolve());
      process.kill(process.pid, "SIGINT");
    });
    aborted = signal.aborted;
    return new Response("late response");
  };
  const interrupted = (error: unknown) => error instanceof CliError && error.exitCode === 130 && error.errorCode === "interrupted";
  await assert.rejects(downloadPlugin(new URL("https://example.org/plugin.zip"), guard), interrupted);
  assert.ok(aborted);
  const file = path.join(t.root, "plugin.tgz");
  const manifest = JSON.stringify({ manifest: 3, id: "reader", name: "Reader", main: "main.js" });
  const archive = new Bun.Archive({ "plugin.json": manifest, "main.js": "export {};" }, { compress: "gzip" });
  fs.writeFileSync(file, await archive.bytes());
  const command = parseCommand(["plugins", "install", file]);
  assert.ok(command);
  const status = await serveCommand(command, (args, io) => runPlugins("install", args, io));
  assert.equal(status, 130);
  assert.ok(!fs.existsSync(path.join(t.data, "config/plugins/reader")));
  process.exitCode = status;
} finally {
  release();
  t.done();
}
