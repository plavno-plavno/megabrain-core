/* global document, navigator, location, fetch, window */
const el = (id) => document.getElementById(id);
const node = (tag, text, cls) => {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  if (cls) n.className = cls;
  return n;
};
let state,
  selected = location.hash.slice(1),
  filter = "all",
  dirty = false,
  pending = false,
  version,
  automatic = false,
  sequence = 0;
const format = new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const current = () => state.scenarios.find((s) => s.id === selected);
const order = () => state.orders.find((s) => s.id === selected);
const status = (text, error = false) => {
  el("status").textContent = text;
  el("status").classList.toggle("error", error);
};
function stop() {
  automatic = false;
  sequence++;
  el("play").textContent = "▶ Запустить";
}
function setDirty(value) {
  dirty = value;
  el("save").disabled = !dirty || pending;
  for (const b of document.querySelectorAll("#steps button, #play")) b.disabled = dirty;
}
function select(id) {
  if (dirty && !window.confirm("Не сохранять изменения этого заказа?")) return false;
  stop();
  el("reset").textContent = "Сбросить заказ";
  selected = id;
  location.hash = id;
  setDirty(false);
  status("");
  render(true);
  return true;
}
function navigation() {
  const list = el("list");
  list.replaceChildren();
  const choices = state.scenarios.filter((s) => filter === "all" || s.mode === filter);
  el("count").textContent = choices.length;
  for (const s of choices) {
    const b = node("button");
    b.append(node("span", s.id), node("b", s.title));
    if (selected === s.id) b.setAttribute("aria-current", "page");
    b.onclick = () => select(s.id);
    list.append(b);
  }
}
function editor(row) {
  const root = el("editor");
  root.replaceChildren();
  version = row.revision;
  for (const category of ["ERP", "CRM", "Учёт"]) {
    const group = node("section");
    group.append(node("h3", category));
    for (const [key, [system, name]] of Object.entries(state.fields)) {
      if (system !== category) continue;
      const label = node("label", name);
      const field = node(key === "comment" ? "textarea" : "input");
      field.name = key;
      if (typeof row.data[key] === "number") {
        field.type = "number";
        field.min = 0;
        field.max = 10000000;
      }
      field.value = row.data[key] ?? "";
      field.placeholder = "Пусто";
      field.oninput = () => {
        stop();
        setDirty(true);
        status("Изменения ещё не опубликованы.");
      };
      label.append(field);
      group.append(label);
    }
    root.append(group);
  }
}
function render(full = false) {
  const s = current(),
    row = order();
  if (full) {
    navigation();
    el("caseId").textContent = "Заказ " + selected;
    el("mode").textContent = s.mode === "code" ? "Код · 0 вызовов модели" : "Код + модель · до 5 вызовов";
    el("title").textContent = s.title;
    el("ask").value = s.prompt;
    clearPlan();
    el("expected").textContent = s.expected;
    el("steps").replaceChildren(
      ...s.steps.map((patch, i) => {
        const b = node("button");
        b.append(
          node("span", "0" + (i + 1)),
          node(
            "strong",
            Object.entries(patch)
              .map(([key, v]) => state.fields[key][1] + " → " + v)
              .join(" · "),
          ),
        );
        b.onclick = () => {
          stop();
          void change("step", { step: i });
        };
        return b;
      }),
    );
    el("hint").textContent =
      s.steps.length === 1
        ? "Можно запустить шаг или изменить поля вручную."
        : "Автозапуск выполняет шаги с интервалом 35 секунд. Для ручной проверки нажмите нужный шаг.";
  }
  if (full || (!dirty && version !== row.revision)) editor(row);
  else if (dirty && version !== row.revision) status("Заказ изменился. Обновите страницу перед сохранением.", true);
  showRun();
  const events = state.events.filter((e) => e.id === selected);
  el("events").replaceChildren(
    ...events.map((e) => {
      const line = node("div", undefined, "row");
      line.append(
        node("time", format.format(new Date(e.at))),
        node("b", { reset: "Сброс", step: "Событие", post: "Перенос", save: "Вручную" }[e.actor]),
        node("span", e.fields.map((f) => state.fields[f][1]).join(", ")),
      );
      return line;
    }),
  );
  if (!events.length) el("events").textContent = "Здесь появятся события этого заказа.";
}
let reading = 0;
async function refresh() {
  const ticket = ++reading;
  try {
    const res = await fetch("/state");
    if (!res.ok) throw Error();
    const data = await res.json();
    if (reading !== ticket) return;
    const first = !state;
    state = data;
    if (!current()) selected = data.scenarios[0].id;
    el("health").textContent = "Стенд работает";
    el("health").className = "ok";
    render(first);
  } catch {
    el("health").textContent = "Нет связи";
    el("health").className = "error";
    stop();
  }
}
async function change(action, options = {}) {
  if (pending || !state) return false;
  const id = selected;
  pending = true;
  reading++;
  try {
    const response = await fetch("/change", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Lab": "1" },
      body: JSON.stringify({ action, id, revision: version, ...options }),
    });
    if (!response.ok)
      throw Error(
        response.status === 409
          ? "Заказ обновлён другой операцией. Перезагрузите страницу."
          : "Проверьте поля. Числа должны быть целыми, трек — без пробелов.",
      );
    if (selected === id) {
      const updated = await response.json();
      const same = JSON.stringify(Object.entries(updated).sort()) === JSON.stringify(Object.entries(order().data).sort());
      setDirty(false);
      status(same ? "Значения не изменились. Нового события нет." : "Данные сохранены.");
      version = undefined;
    }
    await refresh();
    return true;
  } catch (e) {
    status(e.message, true);
    stop();
    return false;
  } finally {
    pending = false;
    setDirty(dirty);
  }
}
el("save").onclick = () => {
  const patch = {};
  for (const f of document.querySelectorAll("#editor input,#editor textarea")) {
    if (f.type === "number" && (!f.value || !f.checkValidity())) {
      status("Проверьте числовое поле.", true);
      f.focus();
      return;
    }
    patch[f.name] = f.type === "number" ? Number(f.value) : f.value.trim() || null;
  }
  void change("save", { patch });
};
el("copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText(el("ask").value);
    el("copy").textContent = "Скопировано";
    window.setTimeout(() => (el("copy").textContent = "Скопировать"), 1600);
  } catch {
    status("Выделите и скопируйте текст вручную.", true);
  }
};
el("reset").onclick = () => {
  if (!state) return;
  if (el("reset").textContent !== "Подтвердить сброс") {
    el("reset").textContent = "Подтвердить сброс";
    const id = selected;
    window.setTimeout(() => {
      if (id === selected) el("reset").textContent = "Сбросить заказ";
    }, 3600);
    return;
  }
  stop();
  el("reset").textContent = "Сбросить заказ";
  void change("reset");
};
el("play").onclick = async () => {
  if (automatic) {
    stop();
    return;
  }
  if (!state || pending) return;
  automatic = true;
  const run = ++sequence;
  for (let step = 0; step < current().steps.length; step++) {
    if (!(await change("step", { step })) || run !== sequence) return;
    if (step + 1 === current().steps.length) break;
    for (let n = 35; n > 0; n--) {
      if (run !== sequence) return;
      el("play").textContent = "Остановить · " + n + " с";
      await new Promise((resolve) => window.setTimeout(resolve, 1000));
    }
    if (run !== sequence) return;
  }
  stop();
};
for (const b of document.querySelectorAll("#tabs button"))
  b.onclick = () => {
    if (!state) return;
    const next = b.dataset.mode;
    if (next !== "all" && current().mode !== next && !select(state.scenarios.find((s) => s.mode === next).id)) return;
    filter = next;
    for (const k of document.querySelectorAll("#tabs button")) k.setAttribute("aria-pressed", String(b === k));
    navigation();
  };
let draft,
  runnerBusy = false,
  signature = "";
function clearPlan() {
  draft = undefined;
  signature = "";
  el("preview").replaceChildren();
  el("feedback").textContent = "";
}
el("ask").oninput = clearPlan;
function actionButton(label, action, primary = false) {
  const button = node("button", label, primary ? "primary" : "");
  button.onclick = action;
  return button;
}
function planText(args) {
  const { trigger: t, filter: f, action: a } = args;
  const when =
    t.kind === "event" ? "По событию, резервный опрос каждые " + t.fallbackMinutes + " мин" : "Каждые " + t.everyMinutes + " мин";
  const condition = f
    ? { present: "значение появилось", above: "выше ", below: "ниже ", equals: "равно " }[f.op] + (f.value ?? "")
    : "при изменении";
  const what =
    a.kind === "transfer"
      ? "Записать в " + a.destination + " после отдельного согласования"
      : a.kind === "notify"
        ? a.message
        : a.instruction;
  return [
    ["Источник", args.source.name + " · " + args.source.object + " · без переписки"],
    ["Запуск", when + " · " + (args.finish === "first" ? "до первого результата" : "повторять")],
    ...(args.formula ? [["Формула", args.formula]] : []),
    ["Условие", condition],
    ["Действие", what],
    [
      "Бюджет",
      (a.kind === "analyze" ? "Код + модель, до " + a.maxCalls + " вызовов" : "Код, 0 вызовов") +
        " · до " +
        new Date(args.expiresAt).toLocaleString("ru-RU"),
    ],
  ];
}
function summary(items) {
  const dl = node("dl");
  for (const [key, value] of items) dl.append(node("dt", key), node("dd", value));
  return dl;
}
async function task(action, opts) {
  if (runnerBusy || !state) return;
  const id = selected,
    text = el("ask").value;
  runnerBusy = true;
  el("plan").disabled = true;
  el("feedback").textContent = action === "plan" ? "Составляю план…" : "Передаю команду…";
  try {
    const res = await fetch("/task", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Lab": "1" },
      body: JSON.stringify({ id, action, ...opts }),
    });
    const result = await res.json();
    if (id !== selected || text !== el("ask").value) return;
    el("feedback").textContent = "";
    if (!res.ok || result.error) throw Error(result.error || "Сервис недоступен");
    if (action === "plan") {
      draft = result;
      el("preview").replaceChildren(
        summary(planText(result.args)),
        node("small", "Планирование · " + result.tokens + " токенов"),
        actionButton("Подтвердить и запустить", () => void task("start", { token: result.token }), true),
        actionButton("Отменить", clearPlan),
      );
    } else {
      clearPlan();
      el("feedback").textContent = "Команда принята.";
      await refresh();
    }
  } catch (e) {
    el("feedback").textContent = e.message;
  } finally {
    runnerBusy = false;
    el("plan").disabled = false;
    signature = "";
    showRun();
  }
}
el("plan").onclick = () => {
  clearPlan();
  void task("plan", { text: el("ask").value });
};
function showRun() {
  el("lab-actions").hidden = !state.runs;
  const currentRun = state.runs?.find((r) => r.order_id === selected);
  const r = currentRun?.report;
  const key = JSON.stringify([selected, currentRun?.id, r?.revision, currentRun?.result, !!draft]);
  if (signature === key) return;
  signature = key;
  el("run").replaceChildren();
  el("plan").hidden = !!currentRun?.active || !!draft;
  if (!currentRun || draft) return;
  const statusName = {
    running: "Проверка",
    paused: "Приостановлено",
    waiting: "Ожидание",
    waiting_approval: "Подтвердите запись",
    failed: "Сбой",
    completed: "Выполнено",
    cancelled: "Отменено",
    expired: "Срок истёк",
  };
  el("run").append(node("h3", r ? statusName[r.status] : "Запуск…"));
  if (!r) return;
  const controls = node("div", undefined, "controls");
  const add = (label, command, primary) =>
    controls.append(actionButton(label, () => void task("control", { task: r.id, revision: r.revision, command }), primary));
  if (r.approval) {
    el("run").append(node("p", "Заказ " + selected + " · " + r.approval.destination + " ← " + r.approval.value));
    add("Подтвердить запись", "approve", true);
  }
  if (r.status === "waiting") add("Пауза", "pause");
  if (r.status === "paused") add("Продолжить", "resume");
  if (r.status === "failed") {
    el("run").append(
      node("p", r.fault === "conflict" ? "В назначении уже другой трек. Перезапись заблокирована." : "Причина сбоя · " + r.fault, "error"),
    );
    add("Перезапустить", "restart");
  }
  if (currentRun.active) add("Отменить поручение", "cancel");
  if (currentRun.result) el("run").append(node("p", currentRun.result));
  const detail = node("details");
  detail.append(node("summary", "Параметры поручения"), summary(planText(currentRun.args)));
  el("run").append(
    node(
      "div",
      "Проверок " +
        r.checks +
        " · пропущено " +
        r.skipped +
        " · вызовов модели " +
        r.calls +
        " · токенов в фоне " +
        r.tokens +
        " · на план " +
        currentRun.planning_tokens,
      "counter",
    ),
    controls,
    detail,
  );
}
void refresh();
window.setInterval(() => {
  if (!pending) void refresh();
}, 3000);
