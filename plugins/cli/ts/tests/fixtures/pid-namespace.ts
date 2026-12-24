import "../libc-loaded.ts";
import { fromControl } from "../../src/browse/endpoint.ts";

const [file, pidExists] = process.argv.slice(2);
try {
  const endpoint = await fromControl(file as string, null, undefined, pidExists === "true" ? () => true : undefined);
  console.log(`${endpoint.ws} ${endpoint.control}`);
} catch (error) {
  console.log(String(error));
}
process.exit(0);
