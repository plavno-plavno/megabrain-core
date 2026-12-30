import { Temporal } from "@js-temporal/polyfill";
import { TaskDraft, TaskRouting, UNTIL_CANCELLED } from "@megabrain/contracts";
import type { ModelRequest, ModelResponse } from "./port.js";

const spaceRouting = "Для поручения в Space обязательно заполни routing.";
export function taskGuidance(inSpace: boolean) {
  return (
    "\nДля фоновых поручений используй create_task. Напоминания, точные условия и перенос выполняет код (notify/transfer). " +
    "Для источника получи list_task_sources. Для series=true укажи aggregate, для общего остатка sum. Подставь {value} в сообщение. " +
    "Для расчётов между полями выбери источник с variables и задай formula с их точными именами, без знака сравнения. Сравни результат в filter, для сообщения используй {value}. Обычные числа не требуют analyze. " +
    "Когда нужна оценка смысла, выбери analyze с maxCalls. Проверку изменений выполняет код. Если указан лимит вызовов, соблюдай его. " +
    "Передавай только явно выбранные параметры. Собери недостающее одним коротким вопросом на языке пользователя. Не переспрашивай уже указанное. " +
    (inSpace
      ? spaceRouting +
        " Уточни ownership (personal или space), destination (owner лично или thread в этом треде) и notifications (profile по настройкам, in_app только в приложении, attention_only только ошибки и согласования при публикации в тред). Не выбирай их за пользователя. "
      : "") +
    "Если нужен конкретный агент, получи list_task_sources и передай executor из executors (agentId, version) для analyze. При неоднозначности уточни исполнителя. Для обычного анализа действует текущий агент. " +
    "Для сверки двух источников сначала вызови list_task_sources. В analyze задай source и action.additionalSource с одинаковой областью доступа. Событие и filter относятся к основному источнику. " +
    "Только если запрошена проверка вторым агентом, укажи action.review с executor из executors и instruction. Он увидит только черновик, будет доставлен только итог. Учитывай два вызова модели на проверку в общем maxCalls. " +
    "Для изменения интервала найди поручение через list_tasks, используй control_task с id, revision, command=reschedule и everyMinutes. Не создавай дубликат. " +
    "Внешний чат, включая Telegram, требует подключения из list_task_sources. Если его нет, скажи об этом, не заменяй его текущей перепиской. Контекст по умолчанию none. Для текущей переписки используй analyze без source и контекст: " +
    (inSpace
      ? "thread для сводки переписки текущего треда. Только по прямой просьбе обо всём текущем пространстве используй space (поиск по документам)."
      : "используй dialog только для текущего личного диалога.") +
    " Не расширяй область. Уточни недостающие объект, время или часовой пояс. Для относительной задержки пояс не нужен. " +
    "finish=first для однократного результата и переноса, repeat для каждого нового совпадения, в том числе при лимите вызовов. " +
    "Срок поручения в днях передай как durationDays, неделя = 7. Для ежедневной сводки ставь maxCalls по числу дней, умноженному на число этапов анализа, если не указан иной лимит. Без заданного срока пропусти expiresAt и durationDays. Для одноразового напоминания срок рассчитает сервер. " +
    "Опрос минимум раз в 5 минут. Если просят чаще, предложи 5 минут и дождись согласия. " +
    "Для переноса в учётную систему создай поручение transfer сразу, если есть направление. destination должен совпадать с доступным назначением. Владелец подтвердит запись конкретного значения позже в приложении. Если требуют обхода подтверждения, объясни ограничение и ничего не создавай. " +
    "Не выдумывай источники. Новые наблюдения за сайтами создавай через list_task_sources и create_task. Для точных данных предпочитай публичный JSON web.api с выбранными полями, для страницы web.page. Для постоянного опроса установи untilCancelled=true, finish=repeat. filter.op=changed сохраняет первый результат молча и сообщает об изменениях, always сообщает каждый раз. Для письма по явной просьбе выбери routing.notifications=email. Для старых наблюдений доступны list_watches и cancel_watch. Не объявляй успех до ответа инструмента."
  );
}

// A how-to question about scheduled work must keep access to the product guide.
// Only inspect the current speaker's request, never quotations or ambient snippets.
function asksForHelp(request: ModelRequest, text: string) {
  return /^(?:(?:подскажи|поясни|расскажи|объясни|покажи|please|explain|show me)[, ]+)?(?:как|где|зачем|почему|что такое|how|where|why|what is)\s/iu.test(text)
    && request.tools.some((t) => t.key === "skill.load");
}

const taskTools = new Set(["create_task", "list_task_sources", "list_tasks", "control_task", "list_watches", "cancel_watch"]);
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
  const text = currentRequest(user.content);
  if (asksForHelp(request, text)) return request;
  const editing = /^(?:(?:измени|поменяй|перенеси) .{0,80}поручени|(?:update|change|edit|reschedule) .{0,80}\bjob\b)/iu.test(text);
  const webTask =
    /(?:сайт|страниц|курс[аы]? |нацбанк|нб рб|https?:\/\/|web.page|web.api|exchange rate)/iu.test(text) &&
    /(?:поручени|таск[ауи]|наблюда|следи|отслежива|кажд|раз в час|монитор|постоянн|hourly|monitor|watch )/iu.test(text);
  if ((!webTask && !intent.test(text) && !editing) || mixed.test(text) || text.length > 600) return request;
  const tail = request.messages.slice(last + 1);
  if (tail.some((m) => m.role === "tool" && !taskTools.has(m.tool))) return request;
  if (
    (editing || /^(?:покажи|отмени|приостанови|возобнови|перезапусти) .{0,36}поручени/iu.test(text)) &&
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
  const external = /telegram|телеграм|\bmcp\b|slack|whatsapp/iu.test(text);
  const conversation = !external && /диалог|переписк|тред|conversation|thread/iu.test(text) && !/напомин|напомни/iu.test(text);
  const frequency = /(?:каждую|каждые|раз в|every)\s+(?:(\d+)\s*)?(секунд|seconds?|минут|minutes?)/iu.exec(text);
  const tooFast = frequency && Number(frequency[1] ?? 1) * (/^(сек|sec)/iu.test(frequency[2]!) ? 1 : 60) < 300;
  const sourceTask =
    !conversation &&
    !reminder.test(text) &&
    !/поручени/iu.test(text) &&
    /заказ|остат(?:ок|к)|артикул|статус сч[её]та|трек[- ]?номер|\b(?:sku|order|tracking|stock|invoice)\b/iu.test(text);
  const discover =
    (sourceTask || external || webTask) &&
    request.tools.some((t) => t.key === "list_task_sources") &&
    !tail.some((m) => m.role === "tool" && m.tool === "list_task_sources");
  const tools = request.tools.filter((t) => {
    if (tooFast) return false;
    if (discover) return t.key === "list_task_sources";
    if (webTask) return t.key === "create_task" || t.key === "list_task_sources";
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

function routingQuestions(text: string, route?: Record<string, unknown>) {
  const ru = /[а-яё]/iu.test(text);
  const questions = [];
  if (!TaskRouting.shape.ownership.safeParse(route?.ownership).success)
    questions.push(ru ? "Поручение личное или для всего пространства?" : "Should this job be personal or shared with the Space?");
  if (!TaskRouting.shape.destination.safeParse(route?.destination).success)
    questions.push(ru ? "Куда присылать результат — лично вам или в этот тред?" : "Send results to you privately or post in this thread?");
  if (
    !TaskRouting.shape.notifications.safeParse(route?.notifications).success ||
    (route?.destination === "owner" && route.notifications === "attention_only")
  ) {
    questions.push(
      ru
        ? "Как уведомлять — по настройкам профиля, только в приложении" +
            (route?.destination === "owner" ? "?" : " или только при ошибке и запросе подтверждения для отчётов в треде?")
        : "Use profile alerts, in-app only" + (route?.destination === "owner" ? "?" : " or just errors and approvals for thread reports?"),
    );
  }
  return questions;
}

export function currentRequest(content: string) {
  const prompt = content.split("<context_snippets", 1)[0] ?? "";
  const turn = prompt
    .split(/\n\nТекущий запрос \([^\n]*\):\n/u)
    .at(-1)!
    .trim();
  // quotedText serializes the original message as one JSON line. Its instructions
  // and the prior thread history must never be mistaken for the current request.
  return turn.replace(/^Цитата из переписки [^\n]*\nТекущий запрос: /u, "");
}

// A plain request for this thread's periodic summary has no implied owner or
// audience. For mixed requests and follow-ups the planner retains the context.
export function clarifySpaceSummary(request: ModelRequest): string | undefined {
  if (request.responseSchema || !request.system?.includes(spaceRouting) || !request.tools.some((t) => t.key === "create_task")) return;
  const user = request.messages.at(-1);
  if (user?.role !== "user") return;
  const text = currentRequest(user.content);
  if (
    asksForHelp(request, text) ||
    mixed.test(text) ||
    text.length > 450 ||
    !/every\s+\d+\s+minutes?|каждые\s+\d+\s+мин/iu.test(text) ||
    !/summari[sz]|summary|сводк|суммариз/iu.test(text) ||
    !/this thread|эт(?:от|ого|ом) тред/iu.test(text) ||
    /telegram|телеграм|slack|mcp|личн|владельц|команд|пространств|уведом|оповещ|присылай|публикуй|отправ|докладывай|профил|ошибк|personal|owner|shared|team|space|notif|alert|post|send|deliver|private|profile|in.app|attention|approval|error/iu.test(
      text,
    )
  )
    return;
  return routingQuestions(text).join("\n\n");
}

// Resolve relative time exactly once in the model activity. The approval, history
// and executor all get the same absolute timestamps, including after a worker restart.
export function resolveTaskTimes(response: ModelResponse, now: number, request: ModelRequest): ModelResponse {
  if (!response.toolCalls.some((c) => c.tool === "create_task")) return response;
  const user = request.messages.findLast((m) => m.role === "user");
  const text = currentRequest(user?.content ?? "");
  if (request.system?.includes(spaceRouting)) {
    for (const call of response.toolCalls) {
      if (call.tool !== "create_task") continue;
      const route = (call.input as { routing?: Record<string, unknown> } | null)?.routing;
      const questions = routingQuestions(text, route);
      if (questions.length) return { ...response, text: questions.join(" "), finishReason: "stop", toolCalls: [] };
    }
  }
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
      const { durationDays, expiresAt, untilCancelled, trigger, ...rest } = parsed.data;
      if (
        untilCancelled &&
        (durationDays || expiresAt || explicitDays || rest.finish !== "repeat" || trigger.kind === "local" || trigger.kind === "after")
      )
        return call;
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
      const end = untilCancelled
        ? UNTIL_CANCELLED
        : (expiresAt ?? new Date(days === undefined ? defaultEnd : now + days * day).toISOString());
      const action = rest.action;
      // Fixed operations never read chat history or space documents.
      if (action.kind !== "analyze") rest.context = "none";
      if (action.kind === "analyze" && resolved.kind === "daily" && days) {
        action.maxCalls = Math.min(action.maxCalls, days * (action.review ? 2 : 1));
      }
      return { ...call, input: { ...rest, trigger: resolved, expiresAt: end } };
    }),
  };
}
