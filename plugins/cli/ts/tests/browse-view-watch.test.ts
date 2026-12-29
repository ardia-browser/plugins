import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fieldValues } from "../src/browse/snapshot/collect.ts";
import { type Page } from "../src/browse/state/page.ts";

function pageWorld(field: { value: string; type?: string; checked?: boolean }, node: { role?: string; props: Map<string, unknown> } = { props: new Map([["inputType", "text"]]) }, rules: string[] = []) {
  const sheet = { disabled: false, media: { mediaText: "" }, cssRules: rules.map((cssText) => ({ cssText })) };
  const document = { title: "T", styleSheets: [sheet], adoptedStyleSheets: [], getAnimations: () => [], addEventListener() {}, removeEventListener() {}, querySelectorAll: (selector: string) => (selector === "input,textarea,select" ? [field] : []) };
  const world = {};
  const script = (name: string) =>
    new Function("globalThis", "window", "document", "location", "matchMedia", "MutationObserver", `const { scrollX = 0, scrollY = 0, innerWidth = 1, innerHeight = 1, devicePixelRatio = 1 } = {}; return ${readFileSync(join(import.meta.dir, "../src/browse/js", name), "utf8")}`)(
      world,
      document,
      document,
      { href: "https://shop.example/" },
      () => ({ matches: false }),
      class { observe() {} disconnect() {} takeRecords() { return []; } },
    ) as (...args: unknown[]) => unknown;
  const page = {
    resolveBackend: async () => field,
    call: async (source: string, args: unknown[]) => (new Function("globalThis", `return (${source})`)(world) as (...found: unknown[]) => unknown)(...args),
  } as unknown as Page;
  const shown = { backend: 1, frame: "F", value: "", children: [], ...node };
  return {
    watch: script("changes.view-watch.js.txt"),
    readField: () => fieldValues(page, [shown as never], true),
    shown,
  };
}

describe("a view is reused only while the page holds what was read", () => {
  test("a field that changed for the read and changed back spoils the watch", async () => {
    const field = { value: "A", validity: { valid: true } };
    const page = pageWorld(field);
    expect(page.watch("t", true)).toBe(true);
    await page.readField();
    expect(page.watch("t", false)).toBe(true);

    expect(page.watch("u", true)).toBe(true);
    field.value = "B";
    await page.readField();
    field.value = "A";
    expect(page.watch("u", false)).toBe(false);
  });

  test("a page that styles by custom state is never reused, since no event says a state changed", () => {
    const field = { value: "A", validity: { valid: true } };
    expect(pageWorld(field, undefined, ["x-panel { display: block; }"]).watch("t", true)).toBe(true);
    expect(pageWorld(field, undefined, ["x-panel:state(closed) .body { display: none; }"]).watch("t", true)).toBe(false);
  });

  test("a checkbox shows the state the watch recorded, so one that changed for the read and changed back spoils it", async () => {
    const box = { type: "checkbox", value: "on", checked: false, indeterminate: false, validity: { valid: true } };
    const page = pageWorld(box, { role: "checkbox", props: new Map([["checked", "false"]]) });
    expect(page.watch("t", true)).toBe(true);
    box.checked = true;
    await page.readField();
    expect(page.shown.props).toEqual(new Map([["checked", "true"]]));
    expect(page.shown.value).toBe("");
    box.checked = false;
    expect(page.watch("t", false)).toBe(false);
  });
});
