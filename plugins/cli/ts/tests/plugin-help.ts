import { terminalColumns } from "../src/argparse.ts";
import { wrap } from "../src/textwrap.ts";

export function pluginHelpAtCapture(text: string, columns = terminalColumns()): string {
  if (!/^usage: ardia plugins(?:\s+\[| install\s)/u.test(text)) return text;
  const width = columns - 2;
  const indent = Math.min(text.startsWith("usage: ardia plugins install") ? 18 : 14, Math.max(4, width - 20));
  const label = (words: string) => wrap(words, Math.max(11, width - indent)).join("\n" + " ".repeat(indent));
  return text
    .replace("install an official name, HTTPS link, local archive, folder or plugin.json", "copy a plugin folder (or a lone plugin.json) into the plugins folder")
    .replace(label("install by name, URL or path"), label("install a plugin from a folder or plugin.json"))
    .replace(label("official name, HTTPS URL, ZIP, tar.gz, folder or plugin.json"), label("a plugin's folder, or its plugin.json"))
    .replace(label("replace a local folder or manifest install"), label("replace a plugin with the same name"))
    .replace("SOURCE          ", "PATH            ")
    .replace(/\bSOURCE(?=\n|$)/gu, "PATH");
}
