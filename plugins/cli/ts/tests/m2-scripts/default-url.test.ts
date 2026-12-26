import { expect, test } from "bun:test";
import { defaultUrl, newMeta } from "../../src/scripts/userscript.ts";

test("scripts test skips an excluded URL in favor of the next matching URL", () => {
  const meta = {
    ...newMeta("Fixture"),
    matches: ["https://example.test/private/*", "https://example.test/public/*"],
    exclude_matches: ["https://example.test/private/*"],
  };
  expect(defaultUrl(meta)).toBe("https://example.test/public/");
});

test("scripts test asks for a URL when generated candidates do not match the script", () => {
  const meta = {
    ...newMeta("Fixture"),
    matches: ["https://example.test/items/*/edit"],
    includes: ["https://example.test/landing"],
    excludes: ["https://example.test/landing"],
  };
  expect(defaultUrl(meta)).toBeNull();
  expect(defaultUrl({ ...meta, excludes: [] })).toBe("https://example.test/landing");
});

test("scripts test keeps a matching default for a trailing wildcard", () => {
  expect(defaultUrl({
    ...newMeta("Fixture"),
    matches: ["*://example.test/recipes/*"],
  })).toBe("https://example.test/recipes/");
});
