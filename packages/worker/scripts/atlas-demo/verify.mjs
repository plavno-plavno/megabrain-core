import assert from "node:assert/strict";
import console from "node:console";
import { withDemo } from "./local.mjs";
import { spaces } from "./stories.mjs";

const english = text => assert.doesNotMatch(text, /[а-яё]/i);
await withDemo(async ({ api, call }) => {
  const { conversations } = await call("conversations.list");
  assert(conversations.length >= 3);
  for (const chat of conversations) {
    english(chat.title);
    const { messages } = await call("conversations.read", { conversationId: chat.id });
    for (const message of messages) english(message.text);
  }
  const rooms = (await api("/spaces")).data;
  for (const { title, topics, files } of Object.values(spaces)) {
    const spaceId = rooms.find(r => r.title === title).id;
    const docs = (await call("files.list", { spaceId, prefix: "docs/" })).files;
    const threads = (await call("threads.list", { spaceId })).threads;
    for (const name of Object.keys(files)) assert(docs.some(f => f.path === "docs/" + name && f.size > 0));
    for (const [topic, ...lines] of topics) {
      const threadId = threads.find(t => t.title === topic).id;
      const { messages } = await call("threads.read", { spaceId, threadId });
      for (const [i, [, text]] of lines.entries()) assert.equal(messages[i].text, text);
      if (lines.at(-1)[1].startsWith("@Atlas ")) assert.equal(messages[lines.length]?.author.id, "atlas-launch");
      for (const m of messages) {
        english(m.text);
        english(m.author.name);
        for (const path of m.attachments ?? []) assert(docs.some(f => f.path === path));
      }
      console.log(title, topic, messages.length);
    }
  }
  console.log(conversations.length, "personal chats,", rooms.length, "spaces");
});
