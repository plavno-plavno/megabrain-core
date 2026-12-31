import { expect, it } from "vitest";
import { threadWindow } from "./thread-window.js";

const rows = Array.from({ length: 10000 }, (_, i) => ({
  id: String(i+1), role: "user" as const, text: "test", versions: ["old text"],
}));
it("pages ten thousand legacy messages with stable sequence numbers and no private revisions", () => {
  let beforeSeq: number | undefined;
  for (let i=10000;i>0;i-=50) {
    const page = threadWindow(rows, {limit:50,beforeSeq});
    expect(page.hasOlder).toBe(i>50);
    expect(page.messages).toHaveLength(50);
    expect(page.messages.at(-1)).toEqual({id:String(i),role:"user",text:"test",seq:i});
    beforeSeq=page.messages[0]!.seq;
  }
  expect(threadWindow(rows, {limit:0}).messages).toHaveLength(0);
});
it("supports sparse sequences, bounded payloads and jumps by id", () => {
  const sparse = rows.slice(0,10).map((m,i)=>({...m,seq:i*2+1}));
  expect(threadWindow(sparse,{beforeSeq:11,limit:2}).messages.map(m=>m.seq)).toEqual([7,9]);
  const focus = threadWindow(sparse,{focus:"4",seq:1,radius:1});
  expect(focus.messages.map(m=>m.id)).toEqual(["3","4","5"]);
  expect(focus.hasNewer).toBe(true);
  const large = sparse.map(m=>({...m,text:"я".repeat(190000)}));
  const page = threadWindow(large,{limit:50});
  expect(page.messages.map(m=>m.seq)).toEqual([19]);
  expect(page.hasOlder).toBe(true);
});
