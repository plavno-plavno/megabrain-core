import { expect, it, vi } from "vitest";
import type pg from "pg";
import { createResponsePreferences } from "./response-preferences.js";

const key = "harness/local/user:42";
function input(text:string) {
  return {preferenceTurn:{text,id:"1",first:true,at:1},agentId:"harness",stream:{key,responseId:"1"},
    request:{model:{provider:"test",id:"test"},messages:[],tools:[]}};
}

it("fails closed on unavailable grants, without false receipts or breaking normal chat",async () => {
  const connect = vi.fn();
  const run = createResponsePreferences({connect} as unknown as pg.Pool,
    {get:async () => {throw new Error("denied");}},{getSpaceMember:vi.fn()});
  expect(await run(key,input("ответь"))).toEqual({});
  expect((await run(key,input("запомни: кратко"))).reply).toContain("Не удалось");
  expect(connect).not.toHaveBeenCalled();
});

it("continues normal chat after the 50ms preference budget",async () => {
  vi.useFakeTimers();
  try {
    const run = createResponsePreferences({} as pg.Pool,{get:() => new Promise(() => {})},{getSpaceMember:vi.fn()});
    const result = run(key,input("ответь"));
    await vi.advanceTimersByTimeAsync(50);
    expect(await result).toEqual({});
  } finally { vi.useRealTimers(); }
});
