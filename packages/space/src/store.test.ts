import { describe, expect, it } from "vitest";
import { ObjectStore, toSpaceId } from "./store.js";

describe("collaborative-spaces: toSpaceId и ObjectStore.key", () => {
  const objects = new ObjectStore({
    bucket: "megabrain",
    config: { endpoint: "http://127.0.0.1:18333", credentials: { accessKeyId: "k", secretAccessKey: "s" } },
  });

  it("toSpaceId нормализует личные и общие пространства без двойного префикса", () => {
    expect(toSpaceId("user:42")).toBe("personal:user:42");
    expect(toSpaceId("personal:user:42")).toBe("personal:user:42");
    expect(toSpaceId("shared:spc_01")).toBe("shared:spc_01");
  });

  it("ObjectStore.key сохраняет прежний префикс для личных пространств и использует spaces/ для общих", () => {
    expect(objects.key("acme", "user:42", "docs/a.md")).toBe("space/acme/user:42/docs/a.md");
    expect(objects.key("acme", "personal:user:42", "docs/a.md")).toBe("space/acme/user:42/docs/a.md");
    expect(objects.key("acme", "shared:spc_01", "docs/a.md")).toBe("space/acme/spaces/spc_01/docs/a.md");
  });

  it("отклоняет некорректные сегменты пути", () => {
    expect(() => objects.key("acme", "shared:a/b", "docs/a.md")).toThrow();
    expect(() => objects.key("acme", "..", "docs/a.md")).toThrow();
  });
});
