import assert from "node:assert/strict";
import console from "node:console";
import { setTimeout as sleep } from "node:timers/promises";
import { withDemo, withDevice } from "./local.mjs";
import { withOperator } from "../pharma-demo/local.mjs";
import process from "node:process";

const operator = process.argv.includes("--operator");
const session = operator ? fn => withOperator((api, uid) => withDevice(api, uid, fn)) : withDemo;

// Use the real personal assistant. Only seed a fresh demo account or resume its existing examples.
const prompts = [
  "Partner briefing — Draft a two-sentence invitation in English for a 20-minute Atlas product preview on 8 May at 10:00 UTC. Include a clear RSVP request. Draft only.",
  "Pilot results — 48 of 60 teams activated Atlas this week, up from 39 last week. In English, give me both rates, the change in percentage points and one question for the next review.",
  "Atlas launch — Can we promise delivery on 12 May? The campaign brief says 12 May, but Operations lists 15 May as the earliest possible date. Give me a short recommendation in English and a draft question for Sam. Do not send anything.",
];
await session(async ({ client, call }) => {
  for (const [i, text] of prompts.entries()) {
    const { currentId, conversations } = await call("conversations.list");
    const existing = conversations.find(c => c.title && text.startsWith(c.title.replace(/…$/, "")));
    if (!existing) {
      if (!operator) assert(conversations.every(c => !c.title || prompts.some(p => p.startsWith(c.title.replace(/…$/, "")))), "Preserve non-demo chats");
      if (operator || conversations.find(c => c.id === currentId).messageCount) await call("conversations.switch");
      client.send({ type: "user.message", clientMessageId: "atlas-personal-" + i, text });
    }
    const conversationId = existing?.id ?? (await call("conversations.list")).currentId;
    for (let n = 0; n < 120; n++) {
      await sleep(1000);
      const { messages } = await call("conversations.read", { conversationId });
      if (messages.length >= 2) {
        assert.equal(messages[0].text, text);
        assert.equal(messages[1].role, "assistant");
        console.log(i + 1, messages[1].text.slice(0, 220));
        assert.doesNotMatch(messages[1].text, /[а-яё]/i);
        break;
      }
      const error = client.received.find(m => m.type === "error");
      if (error) throw Error(error.message);
      if (n === 119) throw Error("Assistant reply timed out");
    }
  }
});
