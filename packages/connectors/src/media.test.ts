import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { fromAccount, fromBot } from "./telegram.js";
import { attachment, extract, maxBytes } from "./media.js";

it("normalizes TDLib voice and Bot API documents, rejects oversize media", async () => {
  expect(
    fromAccount({
      id: 1048576,
      chat_id: -1000000000001,
      date: 20,
      sender_id: { user_id: 4 },
      content: { _: "messageVoiceNote", voice_note: { voice: { id: 9, size: 82 } } },
    }),
  ).toMatchObject({ attachment: { kind: "voice", id: "9" } });
  expect(
    fromBot({
      update_id: 1,
      message: {
        message_id: 2,
        date: 10,
        chat: { id: -45, type: "group" },
        from: { id: 4 },
        document: { file_id: "sample", file_size: 10, file_name: "notes.txt" },
      },
    }),
  ).toMatchObject({ attachment: { kind: "document", name: "notes.txt" } });
  expect(attachment({ voice: { file_id: "bad", file_size: maxBytes + 1 } }, "bot")).toBeUndefined();
  vi.stubEnv("MB_CONNECTORS_WHISPER_MODEL", undefined);
  try {
    await expect(extract({ kind: "voice", id: "9", name: "voice.ogg", size: 4 }, Buffer.from("OggS"))).rejects.toThrow(
      "voice_unavailable",
    );
  } finally {
    vi.unstubAllEnvs();
  }
});
it.runIf(process.env.MB_TEST_OCR === "1")("recognizes text in a synthetic Telegram photo with local OCR", async () => {
  const bytes = execFileSync("convert", [
    "-size",
    "720x140",
    "xc:white",
    "-font",
    "DejaVu-Sans",
    "-pointsize",
    "60",
    "-fill",
    "black",
    "-gravity",
    "center",
    "-annotate",
    "0",
    "MERIDIAN 2026",
    "png:-",
  ]);
  const file = attachment({ photo: [{ file_id: "photo", file_size: bytes.length }] }, "bot")!;
  expect((await extract(file, bytes)).text).toContain("2026");
});

it.runIf(process.env.MB_TEST_VOICE === "1")(
  "transcribes a synthetic Ogg voice message offline",
  async () => {
    const bytes = execFileSync("ffmpeg", [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "flite=text='The project deadline is Friday. Please remember the meeting on Friday.':voice=slt",
      "-c:a",
      "libopus",
      "-f",
      "ogg",
      "pipe:1",
    ]);
    const file = attachment({ voice: { file_id: "voice", file_size: bytes.length } }, "bot")!;
    const result = await extract(file, bytes);
    expect(result.mime).toBe("audio/ogg");
    expect(result.text).toMatch(/Friday/i);
  },
  100000,
);
