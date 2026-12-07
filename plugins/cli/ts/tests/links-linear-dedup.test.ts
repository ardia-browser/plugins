import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import fs from "node:fs";
import path from "node:path";
import { collectLinksFrom, distinctLinks, readers, wantedUrls } from "../src/browse/read/pages.ts";
import { cleanup, rig } from "./m3/capture-helpers.ts";

describe("linear link deduplication (#217)", () => {
  test("pages.ts deduplicates links and URLs with Sets rather than quadratic array.includes scans", () => {
    const source = fs.readFileSync(path.join(import.meta.dir, "../src/browse/read/pages.ts"), "utf8");
    expect(source).not.toMatch(/\b(out|links|picked)\.includes\(/u);
  });

  test("distinctLinks and wantedUrls preserve first-seen order and scale linearly to 50,000 URLs", () => {
    const raw = [
      "https://example.test/a#top",
      "https://example.test/b",
      "https://example.test/a#other",
      "https://example.test/c#!/route",
      "https://example.test/c#!/route",
    ];
    expect(distinctLinks(raw)).toEqual([
      "https://example.test/a",
      "https://example.test/b",
      "https://example.test/c#!/route",
    ]);
    expect(wantedUrls({}, ["/b", "/a", "/b"], null, "https://example.test/base")).toEqual([
      "https://example.test/b",
      "https://example.test/a",
    ]);

    const many = Array.from({ length: 50_000 }, (_, i) => `https://example.test/p/${i}#frag`);
    const started = performance.now();
    const deduped = distinctLinks([...many, ...many.slice(0, 1_000)]);
    const wanted = wantedUrls({}, many, null);
    const elapsedMs = performance.now() - started;
    expect(deduped).toHaveLength(50_000);
    expect(wanted).toHaveLength(50_000);
    expect(elapsedMs).toBeLessThan(750);
  });

  test("collectLinksFrom deduplicates 40,000 links and picked URLs across listings in order and linear time", async () => {
    const built = rig((method) => {
      if (method === "Target.createTarget") return { targetId: "R1" };
      if (method === "Target.closeTarget") return { success: true };
      return {};
    });
    const prevLinksIn = readers.linksIn;
    const manyA = Array.from({ length: 20_000 }, (_, i) => `https://example.test/item/${i}`);
    const manyB = [
      ...Array.from({ length: 5_000 }, (_, i) => `https://example.test/item/${i}`),
      ...Array.from({ length: 20_000 }, (_, i) => `https://example.test/item/${20_000 + i}`),
    ];
    readers.linksIn = async (_page, listing, _pattern, _timeout, hasNew) => {
      const found = listing.endsWith("/page-1") ? manyA : manyB;
      expect(hasNew?.(found, listing)).toBe(true);
      return found;
    };
    try {
      const started = performance.now();
      const [, links, picked, failures] = await collectLinksFrom(
        built.ctx,
        ["https://example.test/page-1", "https://example.test/page-2"],
        "/item/",
        5,
      );
      const elapsedMs = performance.now() - started;
      expect(failures).toEqual([]);
      expect(links).toHaveLength(40_000);
      expect(picked).toHaveLength(40_000);
      expect(picked[0]).toBe("https://example.test/item/0");
      expect(picked[39_999]).toBe("https://example.test/item/39999");
      expect(elapsedMs).toBeLessThan(750);
    } finally {
      readers.linksIn = prevLinksIn;
      cleanup();
    }
  });
});
