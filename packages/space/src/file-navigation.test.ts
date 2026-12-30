import { expect, it } from "vitest";
import { navigateFile } from "./file-navigation.js";

it("locates values at the end of a 2 MiB single-line HTML file without script execution", () => {
  const html =
    "<html><script>const hidden=123456; throw Error();</script><style>" +
    "x".repeat(2 * 1024 * 1024) +
    "</style><table><tr><td>Доход (BYN)</td><td>746219</td></tr></table></html>";
  const hit = navigateFile(html, true, { mode: "find", needle: "доход (BYN)" }, 400);
  expect(hit.text).toContain("746219");
  expect(hit.text).not.toContain("hidden");
  expect(navigateFile(html, true, { mode: "find", needle: "hidden", view: "source" }, 400).text).toContain("123456");
  expect(navigateFile(html, true, { mode: "outline" }, 600).text).toContain("Tables: 1");
  expect(navigateFile(html, true, { mode: "slice", view: "source", from: html.length - 100 }, 9999).text).toContain("746219");
});
it("pages through literal matches, including metacharacters, without a regex or duplicate hit", () => {
  const s = "a.*".repeat(20);
  const a = navigateFile(s, false, { mode: "find", needle: ".*" }, 8000);
  expect(a.positions).toHaveLength(8);
  expect(a.next).toBe(25);
  expect(navigateFile(s, false, { mode: "find", needle: ".*", from: a.next }, 8000).positions?.[0]).toBe(25);
});
it("bounds a giant line and does not split a supplementary character", () => {
  const s = "a".repeat(7999) + "😀" + "z".repeat(50000);
  const a = navigateFile(s, false, { mode: "slice" }, 30000);
  expect(a.text).toHaveLength(7999);
  expect(navigateFile(s, false, { mode: "slice", from: a.next }, 200).text.startsWith("😀")).toBe(true);
});
