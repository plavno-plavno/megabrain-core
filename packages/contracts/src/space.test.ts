import { describe, expect, it } from "vitest";
import {
  DOC_CREATE_TOOL_KEY,
  DOC_EDIT_TOOL_KEY,
  DOC_READ_TOOL_KEY,
  DOC_TOOL_KEYS,
  DOCX_MEDIA_TYPE,
  GrantResource,
  MAX_BINARY_PAYLOAD_BYTES,
  SaveArtifactRequest,
  SpaceError,
  WriteFileRequest,
} from "./space.js";
import * as cortex from "./cortex.js";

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

describe("space: бинарная запись, expectedSha256, SaveArtifactRequest и SpaceError", () => {
  it("экспортирует константы DOC_*_TOOL_KEY из space и cortex", () => {
    expect(DOC_TOOL_KEYS).toEqual([DOC_CREATE_TOOL_KEY, DOC_READ_TOOL_KEY, DOC_EDIT_TOOL_KEY]);
    expect(DOC_TOOL_KEYS).toEqual(["doc.create@1", "doc.read@1", "doc.edit@1"]);
    expect(cortex.DOC_TOOL_KEYS).toEqual(DOC_TOOL_KEYS);
    expect(cortex.DOC_CREATE_TOOL_KEY).toBe("doc.create@1");
    expect(cortex.DOC_READ_TOOL_KEY).toBe("doc.read@1");
    expect(cortex.DOC_EDIT_TOOL_KEY).toBe("doc.edit@1");
  });

  it("WriteFileRequest принимает utf8 по умолчанию, base64 до 10 MiB и валидный expectedSha256", () => {
    const utf8 = WriteFileRequest.parse({ path: "docs/note.md", content: "Привет" });
    expect(utf8.encoding).toBe("utf8");
    expect(utf8.expectedSha256).toBeUndefined();

    const sha = "a".repeat(64);
    const b64 = Buffer.from("PK\x03\x04test-docx").toString("base64");
    const bin = WriteFileRequest.parse({
      path: "docs/report.docx",
      content: b64,
      encoding: "base64",
      mediaType: DOCX_MEDIA_TYPE,
      expectedSha256: sha,
    });
    expect(bin.encoding).toBe("base64");
    expect(bin.expectedSha256).toBe(sha);

    // Exact 10 MiB decoded boundary succeeds.
    const exact10MiB = Buffer.alloc(MAX_BINARY_PAYLOAD_BYTES, 0x41).toString("base64");
    expect(WriteFileRequest.safeParse({ path: "docs/exact.docx", content: exact10MiB, encoding: "base64" }).success).toBe(true);
  });

  it("WriteFileRequest и SaveArtifactRequest отклоняют невалидный base64, превышение 10 MiB и невалидный expectedSha256", () => {
    // Bad base64 chars and bad length.
    expect(WriteFileRequest.safeParse({ path: "docs/a.docx", content: "not!base64!!", encoding: "base64" }).success).toBe(false);
    expect(WriteFileRequest.safeParse({ path: "docs/a.docx", content: "abc", encoding: "base64" }).success).toBe(false);

    // Over 10 MiB decoded (10 MiB + 1 byte).
    const over10MiB = Buffer.alloc(MAX_BINARY_PAYLOAD_BYTES + 1, 0x42).toString("base64");
    expect(WriteFileRequest.safeParse({ path: "docs/big.docx", content: over10MiB, encoding: "base64" }).success).toBe(false);
    expect(
      SaveArtifactRequest.safeParse({
        name: "big.docx",
        title: "Big",
        content: over10MiB,
        encoding: "base64",
        mediaType: DOCX_MEDIA_TYPE,
      }).success,
    ).toBe(false);

    // Over 14M chars string.
    expect(WriteFileRequest.safeParse({ path: "docs/huge.docx", content: "A".repeat(14_000_004), encoding: "base64" }).success).toBe(false);

    // Invalid expectedSha256.
    expect(WriteFileRequest.safeParse({ path: "docs/a.md", content: "hi", expectedSha256: "ABC" }).success).toBe(false);
    expect(WriteFileRequest.safeParse({ path: "docs/a.md", content: "hi", expectedSha256: "A".repeat(64) }).success).toBe(false);

    // Multi-byte UTF-8 exceeding 10 MiB fails even when char length < 10_485_760.
    const utf8Over = "я".repeat(5_242_881); // 2 bytes/char = 10_485_762 bytes > 10 MiB
    expect(WriteFileRequest.safeParse({ path: "docs/utf8.txt", content: utf8Over }).success).toBe(false);
  });

  it("SaveArtifactRequest принимает base64 с default utf8 и SpaceError допускает currentSha256", () => {
    const def = SaveArtifactRequest.parse({ name: "a.md", title: "Отчёт", content: "# Hi" });
    expect(def.encoding).toBe("utf8");

    const bin = SaveArtifactRequest.parse({
      name: "q4.docx",
      title: "Отчёт Q4",
      mediaType: DOCX_MEDIA_TYPE,
      encoding: "base64",
      content: Buffer.from("hello").toString("base64"),
    });
    expect(bin.encoding).toBe("base64");

    expect(SpaceError.safeParse({ code: "conflict", message: "modified", currentSha256: "b".repeat(64) }).success).toBe(true);
    expect(SpaceError.safeParse({ code: "conflict", message: "modified" }).success).toBe(true);
    expect(SpaceError.safeParse({ code: "conflict", message: "modified", currentSha256: "bad" }).success).toBe(false);
  });
});
