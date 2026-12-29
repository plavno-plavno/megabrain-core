import console from "node:console";
import assert from "node:assert/strict";
import { withGateway } from "./gateway.mjs";
import { documentFor } from "./files.mjs";
import { chats } from "./chats.mjs";

// Source space, name, description, files and thread numbers, destinations by access mode.
const catalog = [
  [
    "board",
    "Штаб · подготовка материалов",
    "Задания для HTML, протокола и подборка запросов к агентам.",
    ["scenario", "actions", "prompts", 4, 5, 6],
  ],
  [
    "orders",
    "СеверМед · проверка условий приёмки",
    "Порог первой машины и расчёт для двух вариантов загрузки. Договор и выписка доступны из соседних пространств.",
    ["dispatch", 5],
  ],
  [
    "dist",
    "СеверМед · договор СМ-17",
    "Редакция на дату заказа 45006241. Порог частичной поставки и срок уведомления через EDI.",
    ["agreement"],
    { snapshot: ["orders"] },
  ],
  [
    "quality",
    "Орвена · решение по серии OV-2612B",
    "Текущий статус QA-182 для заказов и планирования. Контрольная дата не гарантирует выпуск серии.",
    ["release"],
    { live: ["orders", "supply"] },
  ],
  [
    "orders",
    "45006241 · от резерва до приёмки",
    "Что подтверждено в SAP, что сообщить покупателю и когда проверить остаток.",
    ["dispatch", "orders", "lots", 1, 4],
  ],
  ["supply", "Орвена · дефицит декабря", "Резервы по складам и прогноз в двух сценариях.", ["lots", "plan", 1], { live: ["board"] }],
  ["board", "Декабрь · решения штаба", "Утверждённая база, ответственные и эффекты условных отгрузок.", ["brief", "dashboard", 1, 2]],
  [
    "sales",
    "Каналы · отгрузки и чеки",
    "План по продуктам, реализация в аптечной панели и остатки у партнёров.",
    ["plan", "panel", "channel", 1, 2],
  ],
  [
    "retail",
    "Листва · наличие в Казани",
    "Сверка сигналов отсутствия с аптечными остатками в 120 точках.",
    ["retail", 1],
    { live: ["field"] },
  ],
  [
    "field",
    "Поволжье · визиты 23 декабря",
    "Адресный список для проверки отсутствия товара и возврата результатов менеджеру сети.",
    ["gaps", "visits", 1, 2],
    { live: ["retail"] },
  ],
  ["launch", "Витара №30 · готовность пилота", "Согласование материалов и критерии расширения сети Веста.", ["launch", "brief", 1, 2, 3]],
  ["bids", "Т-741 · решение о подаче", "Цена, график поставок и комплект документов на момент расчёта.", ["brief", "tender", 1, 3]],
  ["finance", "БалтикЛайн · лимит и отгрузка", "Реестр просрочки и внутреннее решение по кредитному блоку.", ["credit", 1]],
  ["dist", "EDI · сверка повторных сообщений", "Регламент и разобранный пример по документу 80071272.", ["flow", 3], { live: ["sales"] }],
];
export async function checkContexts({ rooms, call }, create = false) {
  const ids = Object.fromEntries(rooms.map((r) => [r.slug.slice(7), r.id]));
  let shares = 0;
  for (const [key, name, description, refs, targets = {}] of catalog) {
    const spaceId = ids[key];
    assert(spaceId);
    const members = refs.map((ref) => {
      if (typeof ref === "number") return { refType: "thread", refId: "thr_tv_" + key + "_" + ref, label: chats[key][ref - 1][2] };
      const refId = documentFor(key, ref).path;
      return { refType: "file", refId, label: refId.slice(5) };
    });
    const list = await call("contexts.list", { spaceId, includeShared: false });
    const found = list.contexts.find((c) => c.name === name && c.scopeId === "shared:" + spaceId);
    if (!found && !create) throw Error("Missing " + name);
    const { context } = found
      ? await call("contexts.get", { spaceId, contextId: found.id })
      : await call("contexts.create", { spaceId, name, description, members });
    const contextId = context.id;
    assert.equal(context.description, description);
    for (const m of members)
      assert(
        context.members.some((x) => x.refType === m.refType && x.refId === m.refId),
        m.refId,
      );
    for (const [mode, keys] of Object.entries(targets))
      for (const to of keys) {
        const targetId = ids[to];
        assert(targetId);
        const prior = context.shares?.find((s) => s.targetType === "space" && s.targetId === targetId && !s.revokedAt);
        if (!prior && !create) throw Error("Missing share " + name);
        const share = prior ?? (await call("contexts.share", { spaceId, contextId, mode, targetType: "space", targetId })).share;
        assert.equal(share.mode, mode);
        assert.equal(share.canReshare, false);
        if (mode === "snapshot") assert(share.snapshotId);
        const incoming = await call("contexts.get", { contextId, spaceId: targetId });
        assert(incoming.context.readOnly);
        assert.equal(incoming.context.sharedVia.mode, mode);
        if (to === "orders") {
          const { items } = await call("contexts.active", { spaceId: targetId, threadId: "thr_tv_orders_4" });
          assert(items.some((x) => x.contextId === contextId && x.mode === mode));
          const { blocks } = await call("context.blocks", {
            spaceId: targetId,
            path: members[0].refId,
            sourceScope: "shared:" + spaceId,
            threadId: "thr_tv_orders_4",
          });
          assert(JSON.stringify(blocks).includes(mode === "snapshot" ? "80%" : "QA-182"));
        }
        shares++;
      }
  }
  console.log({ contexts: catalog.length, shares });
}
if (import.meta.main) await withGateway((gateway) => checkContexts(gateway, true));
