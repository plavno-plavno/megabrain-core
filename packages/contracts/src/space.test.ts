import { describe, expect, it } from "vitest";
import { GrantResource } from "./space.js";

describe("space: GrantResource", () => {
  it("принимает пути inbox/docs/artifacts с пробелами и кириллицей", () => {
    expect(GrantResource.safeParse("files:inbox/Отчёт Q4.pdf").success).toBe(true);
    expect(GrantResource.safeParse("files:inbox/my report.md").success).toBe(true);
    expect(GrantResource.safeParse("files:docs/launch plan.md").success).toBe(true);
    expect(GrantResource.safeParse("files:artifacts/sales-report/run 1/summary.md").success).toBe(true);
  });

  it("отклоняет небезопасные пути, управляющие символы и неизвестные разделы", () => {
    expect(GrantResource.safeParse("files:inbox/../secret.txt").success).toBe(false);
    expect(GrantResource.safeParse("files:inbox/./secret.txt").success).toBe(false);
    expect(GrantResource.safeParse("files:.derived/x").success).toBe(false);
    expect(GrantResource.safeParse("files:inbox/\nfoo").success).toBe(false);
    expect(GrantResource.safeParse("files:other/file.txt").success).toBe(false);
    expect(GrantResource.safeParse("inbox/file.txt").success).toBe(false);
  });
});
