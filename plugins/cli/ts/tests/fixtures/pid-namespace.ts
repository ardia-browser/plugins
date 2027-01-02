import "../libc-loaded.ts";
import { fromControl, resolveInstance } from "../../src/browse/endpoint.ts";

const [file, pidExists, root] = process.argv.slice(2);
try {
  if (root) {
    console.log(await resolveInstance({ data_dir: root }));
    process.exit(0);
  }
  const endpoint = await fromControl(file as string, null, undefined, pidExists === "true" ? () => true : undefined);
  console.log(`${endpoint.ws} ${endpoint.control}`);
} catch (error) {
  console.log(String(error));
}
process.exit(0);
