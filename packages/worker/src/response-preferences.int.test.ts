import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { PermissionCache } from "@megabrain/auth";
import { createResponsePreferences } from "./response-preferences.js";

const tenant = randomUUID();
const admin = new pg.Pool({connectionString:process.env.MB_SPACE_ADMIN_DB});
const pool = new pg.Pool({connectionString:process.env.MB_SPACE_DB});
let seq = Date.now();
beforeAll(async () => {
  await admin.query(await readFile(new URL("../../space/src/migrations/core/010_response_preferences.sql", import.meta.url),"utf8"));
});
afterAll(async () => {
  await admin.query("DELETE FROM response_preferences WHERE tenant=$1",[tenant]);
  await Promise.all([admin.end(),pool.end()]);
});

function agent(user: string, space?: string, role: "owner" | "editor" | "viewer" | "revoked" = "editor", org = tenant) {
  const id = space ? "farm/"+randomUUID() : "harness/"+org+"/"+user;
  const claims = {tenant:org,sub:user,run_id:id,agent:{id:"harness"},space_role:space ? "editor" : undefined,space_id:space ? "shared:"+space : undefined};
  const run = createResponsePreferences(pool, {get:async () => ({claims}) as Awaited<ReturnType<PermissionCache["get"]>>},
    {getSpaceMember:async () => {
      if (role === "revoked") throw Error("forbidden");
      return {userId:user,spaceId:space!,role,spaceToken:"test"};
    }});
  const stream = space ? {key:"thread/"+org+"/"+space+"/t",responseId:"r",meta:{threadId:"t",spaceId:space,runId:id}}
    : {key:id,responseId:"r"};
  return (text:string, at = ++seq, first = true, key = stream.key) => run(id,{
    stream:{...stream,key}, agentId:"harness", preferenceTurn:{at,id:String(at),text,first},
    request:{model:{provider:"test",id:"test"},tools:[],messages:[{role:"user",content:"запомни, кратко"}]},
  });
}

it("does not create a profile by default and never persists distress, quotes or free text", async () => {
  const a = agent("user:1");
  for (const text of ["отвечай кратко","отвечай кратко","отвечай кратко","«запомни, подробно»","пример\nвключи память"])
    expect(await a(text)).toEqual({});
  expect((await a("Я устала, помоги")).guidance).toContain("первый шаг");
  expect((await a("запомни, сотрудник опасен")).reply).toContain("только настройки");
  expect((await a("обычный запрос"))).toEqual({});
  expect((await admin.query("SELECT * FROM response_preferences WHERE tenant=$1 AND subject='user:1'",[tenant])).rowCount).toBe(0);
});

it("learns only with opt-in, deduplicates retries and honors explicit settings and delayed opt-out",async () => {
  const a = agent("user:2");
  expect((await a("Включи память")).reply).toContain("трёх");
  const at = ++seq;
  await Promise.all([a("отвечай кратко",at),a("отвечай кратко",at)]);
  await a("отвечай кратко");
  expect((await a("Чем помочь?")).guidance).toBeUndefined();
  await a("отвечай кратко");
  expect((await a("Чем помочь?")).guidance).toContain("кратко");
  expect((await a("Запомни: отвечай подробно")).reply).toContain("подробно");
  for (let n=0;n<3;n++) await a("отвечай кратко");
  expect((await a("моя память")).reply).toContain("подробно (задано явно)");
  expect((await a("забудь длину")).reply).toContain("удалена");
  expect(await a("тест")).toEqual({});
  const old = ++seq;
  await a("отключи память");
  await a("отвечай кратко",old);
  await a("включи память",old);
  await a("запомни, по шагам",old);
  expect((await a("моя память")).reply).toContain("выключено. Сохранено — пусто");
  expect((await admin.query("SELECT * FROM response_preference_items WHERE tenant=$1 AND subject='user:2'",[tenant])).rowCount).toBe(0);
});

it("separates users, tenants and spaces, rechecks membership and restricts shared changes",async () => {
  const a = agent("user:3"), s = agent("user:3","s"), v = agent("user:4","s","viewer");
  await a("Запомни, в отчётах суммы в евро");
  expect(await a("погода")).toEqual({});
  expect((await a("отчет")).guidance).toContain("EUR");
  expect(await a("отчет",++seq,true,"thread/"+tenant+"/s/t")).toEqual({});
  expect(await agent("user:4")("отчет")).toEqual({});
  expect(await agent("user:3",undefined,"owner","other-"+tenant)("отчет")).toEqual({});
  expect(await s("отчет")).toEqual({});
  expect((await s("что ты обо мне помнишь?")).reply).not.toContain("EUR");
  expect((await v("Запомни для пространства отвечай кратко")).reply).toContain("права");
  expect((await s("@Атлас, запомни для пространства: по шагам")).reply).toContain("Запомнил");
  expect((await v("погода")).guidance).toContain("по шагам");
  expect(await agent("user:3","s","revoked")("погода")).toEqual({});
  expect(await agent("user:3","elsewhere")("погода")).toEqual({});
  expect(await a("погода")).toEqual({});
  expect((await pool.query("SELECT * FROM response_preference_items WHERE tenant=$1",[tenant])).rowCount).toBe(0);
  expect((await s("забудь для пространства всё")).reply).toContain("удалены");
  expect(await v("погода")).toEqual({});
});

it("ignores expired preferences, repeated model steps and unsupported SQL values",async () => {
  const a = agent("user:5");
  await a("Включи память");
  for (let i=0;i<3;i++) await a("пиши списком");
  expect((await a("пример")).guidance).toContain("списком");
  await expect(admin.query("UPDATE response_preference_items SET choice='free text' WHERE tenant=$1 AND subject='user:5'",[tenant])).rejects.toMatchObject({code:"23514"});
  await admin.query("UPDATE response_preference_items SET expires_at=now()-interval '1 day' WHERE tenant=$1 AND subject='user:5'",[tenant]);
  expect(await a("запомни, по шагам",++seq,false)).toEqual({});
  expect(await a("пример")).toEqual({});
});
