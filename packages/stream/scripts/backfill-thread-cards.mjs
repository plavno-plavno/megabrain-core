// Run once after upgrading the stream writers. Reads retained events only.
// HSETNX keeps newer entries intact. Preserve the source expiration on new hashes.
import { RedisStreamPort } from "../dist/index.js";

if (!process.env.MB_REDIS_URL) throw new Error("Set MB_REDIS_URL");
const port = new RedisStreamPort({ redis: process.env.MB_REDIS_URL });
const redis = port.redis;
const prefix = port.key("");
let cursor = "0", streams = 0, records = 0, cards = 0, inserted = 0;
try {
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", prefix + "thread/*", "COUNT", 100);
    cursor = next;
    for (const key of keys) {
      const expiresAt = await redis.pexpiretime(key);
      if (expiresAt <= 0) continue;
      streams++;
      let start = "-";
      for (;;) {
        const rows = await redis.xrange(key, start, "+", "COUNT", 200);
        if (!rows.length) break;
        records += rows.length;
        for (const [id, fields] of rows) {
          start = "(" + id;
          const idx = fields.indexOf("e");
          if (idx < 0) continue;
          const raw = fields[idx + 1];
          const event = JSON.parse(raw);
          if (event.type !== "tool.finished" || !event.artifact || !event.runId || !event.toolCallId) continue;
          cards++;
          const hash = port.cardKey(key.slice(prefix.length), event.runId);
          const result = await redis.multi().hsetnx(hash, event.toolCallId, raw)
            .pexpireat(hash, expiresAt, "NX").exec();
          if (!result || result.some(([err]) => err)) throw new Error("Card indexing failed");
          inserted += result[0][1];
        }
        if (rows.length < 200) break;
      }
    }
  } while (cursor !== "0");
  console.log({ streams, records, cards, inserted });
} finally {
  await port.close();
}
