import { Temporal } from "@js-temporal/polyfill";
import { TaskDraft } from "@megabrain/contracts";
import type { ModelRequest, ModelResponse } from "./port.js";

export function taskGuidance(inSpace: boolean) {
  return (
    "\nДля фоновых поручений используй create_task. Напоминания, точные условия и перенос выполняет код (notify/transfer). " +
    "Для источника получи list_task_sources. Для series=true укажи aggregate, для общего остатка sum. Подставь {value} в сообщение. " +
    "Для расчётов между полями выбери источник с variables и задай formula с их точными именами, без знака сравнения. Сравни результат в filter, для сообщения используй {value}. Обычные числа не требуют analyze. " +
    "Когда нужна оценка смысла, выбери analyze с maxCalls. Проверку изменений выполняет код. Если указан лимит вызовов, соблюдай его. " +
    "Контекст по умолчанию none. Анализ переписки доступен через create_task без source и list_task_sources. Даже если чата нет в списке источников, задай analyze и контекст: " +
    (inSpace
      ? "thread для сводки переписки текущего треда. Только по прямой просьбе обо всём текущем пространстве используй space (поиск по документам)."
      : "используй dialog только для текущего личного диалога.") +
    " Не расширяй область. Уточни недостающие объект, время или часовой пояс. Для относительной задержки пояс не нужен. " +
    "finish=first для однократного результата и переноса, repeat для каждого нового совпадения, в том числе при лимите вызовов. " +
    "Срок поручения в днях передай как durationDays, неделя = 7. Для ежедневной сводки ставь maxCalls по числу дней, если не указан иной лимит. Без заданного срока пропусти expiresAt и durationDays. Для одноразового напоминания срок рассчитает сервер. " +
    "Опрос минимум раз в 5 минут. Если просят чаще, предложи 5 минут и дождись согласия. " +
    "Для переноса в учётную систему создай поручение transfer сразу, если есть направление. destination должен совпадать с доступным назначением. Владелец подтвердит запись конкретного значения позже в приложении. Если требуют обхода подтверждения, объясни ограничение и ничего не создавай. " +
    "Не выдумывай источники. Для веб-страниц используй create_watch, если доступен. Не объявляй успех до ответа инструмента."
  );
}

const taskTools = new Set([
  "create_task",
  "list_task_sources",
  "list_tasks",
  "control_task",
  "create_watch",
  "list_watches",
  "cancel_watch",
]);
const intent =
  /^(?:(?:пожалуйста|please)[, ]+)?(?:напомни(?:те)?\s|напоминай\s|поставь(?:те)? (?:мне )?напоминание|следи(?:те)? (?:по событиям |за )|отслеживай(?:те)? |подпишись на события|кажд(?:ые|ый|ую|ое) (?:\d|день|утро|вечер|час|минут|сутки)|раз в \d+ |при каждом событии|проверяй .{0,80}каждые |(?:покажи|отмени|приостанови|возобнови|перезапусти) .{0,36}поручени|remind me |set a reminder |watch events |every (?:day|morning|hour|\d+ ))/iu;
const mixed =
  /https?:\/\/|www\.|веб[- ]?страниц|на сайте|создай (?:файл|документ|таблицу)|открой |поищи |найди |сгенерируй |отправь письмо|запусти (?:скрипт|агента)|\n\s*\d+[.)]/iu;

const reminder = /^(?:(?:пожалуйста|please)[, ]+)?(?:напомни(?:те)?\s|поставь(?:те)? (?:мне )?напоминание|remind me |set a reminder )/iu;
const triggerCue =
  /через |\d{1,2}[:.]\d\d|(?:^|\s)(?:в|к|на) \d|утром|вечером|полден|полноч|(?:^|\s)час(?:а|ов)?(?:\s|$)|завтра|сегодня|понедельник|вторник|сред[уы]|четверг|пятниц|суббот|воскресень|кажд|ежедневно|когда |как только |если |при появлении|\b(?:in|at|on|every|tomorrow|today|when|once|if|after)\b/iu;

// A focused turn is an optimization, never an authorization decision. Keep the full
// catalog for compound requests and when an unrelated tool is already in flight.
export function prepareTaskPlanning(request: ModelRequest, now: number): ModelRequest {
  if (request.responseSchema || !request.tools.some((t) => t.key === "create_task")) return request;
  const last = request.messages.findLastIndex((m) => m.role === "user");
  const user = request.messages[last];
  if (user?.role !== "user") return request;
  const text = user.content.split("<context_snippets", 1)[0]!.trim();
  if (!intent.test(text) || mixed.test(text) || text.length > 600) return request;
  const tail = request.messages.slice(last + 1);
  if (tail.some((m) => m.role === "tool" && !taskTools.has(m.tool))) return request;
  if (
    /^(?:покажи|отмени|приостанови|возобнови|перезапусти) .{0,36}поручени/iu.test(text) &&
    request.tools.some((t) => t.key === "list_tasks")
  ) {
    const listed = tail.some((m) => m.role === "tool" && m.tool === "list_tasks");
    const done = tail.some((m) => m.role === "tool" && m.tool === "control_task");
    const next = listed ? "control_task" : "list_tasks";
    const available = request.tools.filter((t) => t.key === next && !done && !(listed && /^покажи/iu.test(text)));
    return {
      ...request,
      tools: available,
      system:
        (request.system ?? "") +
        (available.length
          ? listed
            ? "\nДля однозначного совпадения вызови control_task с ID из списка. При неоднозначности уточни."
            : "\nСначала вызови list_tasks для поиска поручения владельца."
          : "\nСообщи пользователю результат по данным инструментов."),
    };
  }
  // Withhold scheduling tools when the model would have to invent a time.
  // A follow-up like "через час" goes through the normal conversation with all tools.
  if (reminder.test(text) && !triggerCue.test(text)) {
    const scheduling = /напоминание|напомни(?:те)? (?:мне )?о(?:б)? |remind me about |set a reminder /iu.test(text);
    return {
      ...request,
      tools: scheduling ? [] : request.tools.filter((t) => t.key !== "create_task" && t.key !== "create_watch"),
      system:
        (request.system ?? "") + "\nЕсли это просьба поставить напоминание, спроси, когда напомнить. Не назначай время самостоятельно.",
    };
  }
  const conversation = /диалог|переписк|тред|conversation|thread/iu.test(text) && !/напомин|напомни/iu.test(text);
  const frequency = /(?:каждую|каждые|раз в|every)\s+(?:(\d+)\s*)?(секунд|seconds?|минут|minutes?)/iu.exec(text);
  const tooFast = frequency && Number(frequency[1] ?? 1) * (/^(сек|sec)/iu.test(frequency[2]!) ? 1 : 60) < 300;
  const sourceTask =
    !conversation &&
    !reminder.test(text) &&
    !/поручени/iu.test(text) &&
    /заказ|остат(?:ок|к)|артикул|статус сч[её]та|трек[- ]?номер|\b(?:sku|order|tracking|stock|invoice)\b/iu.test(text);
  const discover =
    sourceTask &&
    request.tools.some((t) => t.key === "list_task_sources") &&
    !tail.some((m) => m.role === "tool" && m.tool === "list_task_sources");
  const tools = request.tools.filter((t) => {
    if (tooFast) return false;
    if (discover) return t.key === "list_task_sources";
    return taskTools.has(t.key);
  });
  return {
    ...request,
    tools,
    system:
      (request.system ?? "") +
      "\nТекущее время UTC: " +
      new Date(now).toISOString() +
      ". Для «через N минут» используй after с delayMinutes. Для точной даты используй local и часовой пояс IANA. Для «завтра» date=tomorrow. Не пересчитывай часы в UTC. Не запрашивай список источников ради времени." +
      (discover
        ? " Сначала вызови list_task_sources для поиска подключения. Для опроса и событий часовой пояс не нужен."
        : sourceTask
          ? " Если в запросе нет идентификатора объекта, спроси его. Не подставляй пустой номер или номер из примеров. Если источник и объект известны, вызови create_task."
          : "") +
      (conversation && !tail.length
        ? " Если параметры заданы, сразу вызови create_task вместо обещания. Для этой переписки есть встроенное чтение через create_task с action.kind=analyze и context из текущей области. Не ищи чат в list_task_sources. Для регулярной сводки используй daily, для проверки изменений с интервалом interval."
        : "") +
      (tooFast
        ? " Запрошен слишком частый опрос. Спроси, подходит ли интервал 5 минут."
        : frequency
          ? " Запрошенный интервал допустим. Сохрани его без изменений."
          : ""),
  };
}

// Resolve relative time exactly once in the model activity. The approval, history
// and executor all get the same absolute timestamps, including after a worker restart.
export function resolveTaskTimes(response: ModelResponse, now: number, request: ModelRequest): ModelResponse {
  if (!response.toolCalls.some((c) => c.tool === "create_task")) return response;
  const user = request.messages.findLast((m) => m.role === "user");
  const text = user?.content.split("<context_snippets", 1)[0]?.trim() ?? "";
  // Only an unambiguous trailing duration may constrain a single task. Never
  // infer it from retrieved documents, previous turns or a separate instruction.
  const period =
    response.toolCalls.length === 1 && !mixed.test(text)
      ? /(?:в течение|на срок|for)\s+(?:(\d{1,2})\s*(?:день|дня|дней|days?)|недели|one week)[.!]?$/iu.exec(text)
      : null;
  const explicitDays = period ? Number(period[1] ?? 7) : undefined;
  return {
    ...response,
    toolCalls: response.toolCalls.map((call) => {
      if (call.tool !== "create_task") return call;
      const draft = call.input as {
        trigger?: { kind?: unknown; date?: unknown };
        action?: { kind?: unknown; maxCalls?: unknown };
      } | null;
      const t = draft?.trigger;
      // A date field is sometimes serialized at UTC midnight by a provider.
      const input =
        t?.kind === "local" && typeof t.date === "string" && /^\d{4}-\d\d-\d\dT00:00:00(?:\.0+)?Z$/.test(t.date)
          ? { ...draft, trigger: { ...t, date: t.date.slice(0, 10) } }
          : draft;
      // Clamp a model-proposed upper bound before approval. The executor still
      // rejects out-of-range direct calls. An explicit smaller user limit wins.
      const a = input?.action;
      const limit = /(?:лимит|не более|at most)\s+(\d+)\s+(?:вызов|calls?)/iu.exec(text);
      const max = limit ? Math.min(200, Number(limit[1])) : 200;
      const bounded =
        a?.kind === "analyze" && typeof a.maxCalls === "number" && Number.isSafeInteger(a.maxCalls) && a.maxCalls > max
          ? { ...input, action: { ...a, maxCalls: max } }
          : input;
      const parsed = TaskDraft.safeParse(bounded);
      if (!parsed.success) return call;
      const { durationDays, expiresAt, trigger, ...rest } = parsed.data;
      if (durationDays !== undefined && expiresAt !== undefined) return call;
      const day = 86_400_000;
      let resolved;
      if (trigger.kind === "after") {
        resolved = { kind: "at" as const, at: new Date(now + trigger.delayMinutes * 60000).toISOString() };
      } else if (trigger.kind === "local") {
        try {
          const { date, hour, minute, timeZone } = trigger;
          const today = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(timeZone).toPlainDate();
          const dayOfReminder = date === "today" ? today : date === "tomorrow" ? today.add({ days: 1 }) : Temporal.PlainDate.from(date);
          // Reject gaps and ambiguous times during DST transitions instead of silently shifting.
          const local = dayOfReminder.toPlainDateTime({ hour, minute }).toZonedDateTime(timeZone, { disambiguation: "reject" });
          resolved = { kind: "at" as const, at: local.toString({ timeZoneName: "never", smallestUnit: "second" }) };
        } catch {
          // Unresolved drafts cannot pass the executor's strict TaskRequest schema.
          return call;
        }
      } else resolved = trigger;
      const days = resolved.kind === "daily" && explicitDays && !expiresAt ? explicitDays : durationDays;
      const defaultEnd = resolved.kind === "at" ? Math.min(now + 90 * day, Date.parse(resolved.at) + day) : now + 30 * day;
      const end = expiresAt ?? new Date(days === undefined ? defaultEnd : now + days * day).toISOString();
      const action = rest.action;
      // Fixed operations never read chat history or space documents.
      if (action.kind !== "analyze") rest.context = "none";
      if (action.kind === "analyze" && resolved.kind === "daily" && days) {
        action.maxCalls = Math.min(action.maxCalls, days);
      }
      return { ...call, input: { ...rest, trigger: resolved, expiresAt: end } };
    }),
  };
}
