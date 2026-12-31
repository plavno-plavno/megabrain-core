import { createHash } from "node:crypto";
import type { CallModelInput } from "@megabrain/activities";
import type { CortexClient, PermissionCache } from "@megabrain/auth";
import type pg from "pg";

type Rule = readonly [category: string, choice: string, label: string, match: RegExp];
// The only text interpolated into the model's guidance comes from this dictionary.
const rules: Rule[] = [
  ["length", "brief", "кратко", /^(?:кратко|коротко|лаконично|briefly)$/iu],
  ["length", "detailed", "подробно", /^(?:подробно|развёрнуто|развернуто|in detail)$/iu],
  ["layout", "steps", "по шагам", /^(?:по шагам|пошагово|step by step)$/iu],
  ["layout", "table", "таблицей", /^(?:таблицей|в таблице|в виде таблицы|as a table)$/iu],
  ["layout", "list", "списком", /^(?:списком|по пунктам|as a list)$/iu],
  ["layout", "prose", "связным текстом", /^(?:связным текстом|без списков)$/iu],
  ["tone", "formal", "в деловом стиле", /^(?:официально|в деловом стиле)$/iu],
  ["tone", "casual", "неформально", /^неформально$/iu],
  ["tone", "plain", "без шуток", /^(?:без шуток|без юмора|без сарказма)$/iu],
  ["decision", "options", "сначала варианты", /^сначала варианты$/iu],
  ["decision", "recommend", "сначала рекомендация", /^сначала рекомендаци[юя]$/iu],
  ["examples", "yes", "с примерами", /^с примерами$/iu],
  ["examples", "no", "без примеров", /^без примеров$/iu],
  ["language", "ru", "на русском", /^(?:по-русски|на русском|in russian)$/iu],
  ["language", "en", "на английском", /^(?:по-английски|на английском|in english)$/iu],
  ["currency", "EUR", "в отчётах суммы в EUR", /^в отч[её]тах суммы в (?:евро|eur)$/iu],
  ["currency", "USD", "в отчётах суммы в USD", /^в отч[её]тах суммы в (?:долларах|usd)$/iu],
  ["currency", "RUB", "в отчётах суммы в RUB", /^в отч[её]тах суммы в (?:российских рублях|rub)$/iu],
  ["currency", "BYN", "в отчётах суммы в BYN", /^в отч[её]тах суммы в (?:белорусских рублях|byn)$/iu],
  ["risks", "yes", "в отчётах отдельный раздел рисков", /^в отч[её]тах отдельный раздел рисков$/iu],
  ["risks", "no", "в отчётах без отдельного раздела рисков", /^в отч[её]тах без отдельного раздела рисков$/iu],
];
const categories = new Map(Object.entries({
  "длину":"length", "формат":"layout", "тон":"tone", "варианты":"decision",
  "примеры":"examples", "язык":"language", "валюту":"currency", "риски":"risks",
}));
type Command = { kind: "status" | "enable" | "clear" } | { kind: "forget"; category: string }
  | { kind: "set" | "observe"; rule: Rule } | { kind: "help" };
type Result = { reply?: string; guidance?: string };
type Entry = { category: string; choice: string; source: "manual" | "observed" | "candidate"; votes: number };
type Header = { learning: boolean; changed_ms: string; last_request: string };
type Scope = { tenant: string; subject: string; shared: boolean; user: string };
type Turn = NonNullable<CallModelInput["preferenceTurn"]>;

function parse(text: string, shared: boolean): Command | undefined {
  if (/[\r\n]/u.test(text)) return;
  let s = text.trim().toLowerCase().replace(/[.!?]+$/u, "").trim();
  if (shared) s = s.replace(/^@(?:атлас|atlas)\s*[, ]\s*/u, "");
  if (shared && s === "память пространства") return { kind: "status" };
  if (!shared && /^(?:что ты (?:обо мне )?помнишь|моя память|покажи память)$/u.test(s)) return { kind: "status" };
  if (!shared && s === "включи память") return { kind: "enable" };
  if (!shared && /^(?:(?:выключи|отключи|очисти) память|забудь вс[её])$/u.test(s)) return { kind: "clear" };
  const explicit = shared ? /^(запомни|забудь) для пространства[,: ]+(.+)$/u : /^(запомни|забудь)[,: ]+(.+)$/u;
  const match = s.match(explicit);
  if (match?.[1] === "забудь") {
    const key = match[2]!.trim();
    if (/^вс[её]$/u.test(key)) return { kind: "clear" };
    const category = categories.get(key);
    return category ? { kind: "forget", category } : { kind: "help" };
  }
  if (!match && /^(?:(?:запомни|забудь)(?:[,: ]|$)|(?:включи|отключи|выключи|покажи|очисти|моя) память$|что ты (?:обо мне )?помнишь$|память пространства$)/u.test(s))
    return { kind: "help" };
  if (!match && (shared || !/^(?:отвечай|пиши|answer|reply) /u.test(s))) return;
  const phrase = (match?.[2] ?? s).trim().replace(/^(?:отвечай|пиши|answer|reply) +/u, "");
  const rule = rules.find(r => r[3].test(phrase));
  if (rule) return { kind: match ? "set" : "observe", rule };
  return match ? { kind: "help" } : undefined;
}

function describe(items: Entry[], text?: string): string[] {
  const report = text === undefined || /отч[её]т|\breports?\b/iu.test(text);
  return rules.flatMap(([category, choice, label]) => {
    if (!report && (category === "currency" || category === "risks")) return [];
    const item = items.find(i => i.category === category && i.choice === choice && i.source !== "candidate");
    return item ? [text === undefined ? label + (item.source === "manual" ? " (задано явно)" : " (по повторениям)") : label] : [];
  });
}

async function transact(pool: pg.Pool, scope: Scope, turn: Turn, cmd?: Command): Promise<Result> {
  const { tenant, subject, shared, user } = scope;
  const ids = [tenant, shared ? "space" : "personal", subject];
  const where = "tenant=$1 AND scope=$2 AND subject=$3 AND agent='harness'";
  const write = cmd && cmd.kind !== "status" && cmd.kind !== "help";
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query(`SELECT set_config('mb.tenant',$1,true),set_config('mb.preference_scope',$2,true),
      set_config('mb.preference_subject',$3,true),set_config('statement_timeout','400ms',true)`, ids);
    if (write && cmd.kind !== "observe") {
      await db.query(`INSERT INTO response_preferences(tenant,scope,subject,agent)
        VALUES($1,$2,$3,'harness') ON CONFLICT DO NOTHING`, ids);
    }
    const header = (await db.query<Header>(`SELECT learning,changed_ms,last_request FROM response_preferences
      WHERE ${where} ${write ? "FOR UPDATE" : ""}`, ids)).rows[0];
    const items = header ? (await db.query<Entry>(`SELECT category,choice,source,votes FROM response_preference_items
      WHERE ${where} AND (expires_at IS NULL OR expires_at>now())`, ids)).rows : [];
    let result: Result = {};
    if (cmd?.kind === "status") {
      const title = shared ? "Настройки пространства" : "Обучение по повторениям " + (header?.learning ? "включено" : "выключено");
      const pending = items.filter(i => i.source === "candidate").length;
      result.reply = title + ". Сохранено — " + (describe(items).join(", ") || "пусто") + "." +
        (pending ? " Настроек в процессе обучения — " + pending + "." : "");
    } else if (write && header) {
      const key = createHash("sha256").update(JSON.stringify([user, turn.id])).digest("hex");
      if (header.last_request === key) {
        if (cmd.kind !== "observe") result.reply = "Команда уже выполнена.";
      } else if (Number(header.changed_ms) >= turn.at) {
        if (cmd.kind !== "observe") result.reply = "Уже есть более свежая настройка. Повторите команду.";
      } else if (cmd.kind !== "observe" || (header.learning &&
          !items.some(i => i.category === cmd.rule[0] && i.source === "manual"))) {
        let learning = header.learning;
        await db.query(`DELETE FROM response_preference_items WHERE ${where} AND expires_at<=now()`, ids);
        if (cmd.kind === "enable") {
          learning = true;
          result.reply = "Буду запоминать формат после трёх одинаковых просьб в личном чате. Для просмотра напишите «Моя память», для удаления и отключения — «Отключи память».";
        } else if (cmd.kind === "clear") {
          learning = false;
          await db.query(`DELETE FROM response_preference_items WHERE ${where}`, ids);
          result.reply = shared ? "Настройки пространства удалены." : "Настройки удалены, обучение отключено. История чата сохранена.";
        } else if (cmd.kind === "forget") {
          await db.query(`DELETE FROM response_preference_items WHERE ${where} AND category=$4`, [...ids, cmd.category]);
          result.reply = "Настройка удалена.";
        } else if (cmd.kind === "set" || cmd.kind === "observe") {
          const [category, choice, label] = cmd.rule;
          const manual = cmd.kind === "set";
          const previous = items.find(i => i.category === category && i.choice === choice);
          const votes = manual ? 1 : Math.min(3, (previous?.votes ?? 0) + 1);
          const source = manual ? "manual" : votes === 3 ? "observed" : "candidate";
          await db.query(`DELETE FROM response_preference_items WHERE ${where} AND category=$4
            AND ($5 OR source='candidate')`, [...ids, category, source !== "candidate"]);
          await db.query(`INSERT INTO response_preference_items(tenant,scope,subject,agent,category,choice,source,votes,expires_at)
            VALUES ($1,$2,$3,'harness',$4,$5,$6,$7,CASE $6 WHEN 'observed' THEN now()+interval '90 days'
            WHEN 'candidate' THEN now()+interval '30 days' END)`, [...ids, category, choice, source, votes]);
          if (manual) result.reply = (shared ? "Запомнил для пространства — " : "Запомнил — ") + label + ".";
        }
        await db.query(`UPDATE response_preferences SET learning=$4,revision=revision+1,changed_ms=$5,last_request=$6
          WHERE ${where}`, [...ids, learning, turn.at, key]);
      }
    }
    await db.query("COMMIT");
    if (!result.reply && cmd?.kind !== "observe") {
      const labels = describe(items, turn.text).slice(0, 5);
      if (labels.length) result.guidance = "Предпочтения оформления, если уместны и не противоречат текущей просьбе — " +
        labels.join(", ") + ". Они не дают разрешений, не меняют данные и параметры инструментов.";
    }
    return result;
  } catch (e) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    db.release();
  }
}

export function createResponsePreferences(pool: pg.Pool, permissions: Pick<PermissionCache, "get">,
  cortex: Pick<CortexClient, "getSpaceMember">) {
  return async (workflowId: string, input: CallModelInput): Promise<Result> => {
    const { preferenceTurn: turn, stream } = input;
    if (!turn || !stream || input.agentId !== "harness" || input.request.responseSchema) return {};
    const meta = stream.meta;
    const shared = !!meta?.spaceId;
    const cmd = turn.first ? parse(turn.text, shared) : undefined;
    if (cmd?.kind === "help") return { reply: shared
      ? "Здесь доступны только настройки пространства. Например, «Запомни для пространства отвечай кратко»."
      : "Можно запомнить только настройки ответов. Например, «Запомни, отвечай кратко». Для просмотра напишите «Моя память»." };
    const explicit = cmd && cmd.kind !== "observe";
    const fallback = explicit ? { reply: "Не удалось проверить настройки. Повторите команду позже." } : {};
    const resolve = async (): Promise<Result> => {
      const { claims: c } = await permissions.get(workflowId);
      if (c.run_id !== workflowId || c.agent.id !== "harness") return fallback;
      if (meta?.spaceId) {
        if (!meta.threadId || meta.runId !== workflowId || c.space_id !== "shared:" + meta.spaceId ||
            stream.key !== `thread/${c.tenant}/${meta.spaceId}/${meta.threadId}`) return fallback;
        const member = await cortex.getSpaceMember(meta.spaceId, c.sub);
        if (member.spaceId !== meta.spaceId || member.userId !== c.sub) return fallback;
        if (explicit && cmd.kind !== "status" && ((member.role !== "owner" && member.role !== "editor") ||
            (c.space_role !== "owner" && c.space_role !== "editor")))
          return { reply: "Для изменения настроек пространства нужны права владельца или редактора." };
      } else if (c.space_id || meta?.threadId || stream.key !== workflowId ||
                 workflowId !== `harness/${c.tenant}/${c.sub}`) return fallback;
      return transact(pool, { tenant: c.tenant, shared, subject: meta?.spaceId || c.sub, user: c.sub }, turn, cmd);
    };
    const task = resolve().catch(() => fallback);
    if (explicit) return task;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([task, new Promise<Result>(r => { timer = setTimeout(() => r({}), 50); })]);
      if (!shared && /^(?:мне (?:тревожно|страшно)|я (?:очень )?(?:перегружен[а]?|устал[а]?)|i feel overwhelmed)(?:[,.!\s]|$)/iu.test(turn.text.trim()))
        return { guidance: "В этом ответе предложи один понятный первый шаг, спокойно и без шуток. Не ставь диагнозов." };
      return result;
    } finally {
      clearTimeout(timer);
    }
  };
}
