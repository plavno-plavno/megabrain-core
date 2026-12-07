import { describe, expect, it } from "vitest";
import { PACKAGE_NAME } from "./index.js";

describe("contracts: каркас пакета", () => {
  it("экспортирует имя пакета", () => {
    expect(PACKAGE_NAME).toBe("@megabrain/contracts");
  });
});
