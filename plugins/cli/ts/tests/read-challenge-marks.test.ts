import { expect, test } from "bun:test";
import { botCheck } from "../src/browse/read/pages.ts";

test("the marks read adds don't hide a bot check from the length limit", () => {
  const plain = `Verify you are human ${"x".repeat(1440)}`;
  expect(botCheck("", plain, 200, false, true)).toContain("a bot check");
  expect(botCheck("", `${plain}${" [x] a [ ] b [-] c".repeat(5)} Pro (selected)`, 200, false, true)).toContain("a bot check");
  expect(botCheck("", `${plain}${"x".repeat(1499 - plain.length)}\n[ ]`, 200, false, true)).toContain("a bot check");
  expect(botCheck("", `${plain}${" long".repeat(30)} [x]`, 200, false, true)).toBeNull();
});

test("a fetched page's own [x] counts toward the limit", () => {
  const article = `An article about captcha ${"x".repeat(1474)}`;
  expect(botCheck("", `${article} [x]`, 200, false)).toBeNull();
  expect(botCheck("", article, 200, false)).toContain("a bot check");
});
