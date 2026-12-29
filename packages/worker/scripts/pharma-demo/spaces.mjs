import { agents } from "./team.mjs";
export const spaces = {
  board: [
    "Тервия Фарма · Дирекция",
    "Еженедельный штаб руководителей. Исполнение плана, доступность продукции и решения, требующие согласования.",
    "ceo sale scm qa fin bi dist kam brand bid",
    "board sop cash html docs",
    ["dashboard", "brief", "team"],
  ],
  supply: [
    "S&OP · спрос и поставки",
    "План продаж и отгрузок, ограничения по сериям, согласование спроса с контрактными партнёрами.",
    "scm plan buy sale cs qa fin bi wh bid",
    "sop desk quality",
    ["plan", "lots", "tender"],
  ],
  orders: [
    "SAP · заказы и отгрузки",
    "От строки заказа до фактуры. Сверка ATP, окна РЦ, документы и работа с 3PL.",
    "cs dist log wh scm sap qa ar plan claim",
    "desk quality cash terms",
    ["orders", "lots", "credit"],
  ],
  sales: [
    "Commercial · продажи",
    "Разбор продаж по продуктам и каналам. План месяца, аптечная панель и приоритеты регионов.",
    "sale bi region kam dist plan fin trade field",
    "board channel crm",
    ["plan", "panel", "channel"],
  ],
  dist: [
    "Дистрибуторы · EDI",
    "Вторичные продажи, запас партнёров, OTIF и расхождения поставок.",
    "dist cs sale region edi bi ar log claim sap",
    "channel desk",
    ["channel", "orders", "flow"],
  ],
  retail: [
    "Аптечные сети · KAM",
    "Матрицы сетей, наличие в аптеках, договорные услуги и сверка актов.",
    "kam trade region field rep bi sale ar fin edi",
    "crm cash channel",
    ["retail", "terms", "panel"],
  ],
  field: [
    "Региональные продажи · Поволжье",
    "Рабочие маршруты территориальной команды, результаты визитов и вопросы для центрального офиса сети.",
    "field rep kam bi sale region edi",
    "crm",
    ["gaps", "visits", "retail"],
  ],
  quality: [
    "Качество · серии и возвраты",
    "Ограничения серий, претензии к перевозке и контроль остаточного срока. Решения остаются за отделом качества.",
    "qa claim wh cs log scm reg sap dist plan",
    "quality desk",
    ["cases", "lots", "orders"],
  ],
  launch: [
    "Запуск · Витара №30",
    "Подготовка TF-630 к 1 февраля. Карточки, согласования, пилот аптечной сети «Веста».",
    "brand reg law kam trade fin sale sap dist buy qa",
    "launch board",
    ["launch", "brief", "panel"],
  ],
  bids: [
    "Тендерный комитет",
    "Отбор лотов, расчёт вклада, графики исполнения, договорная и финансовая проверка.",
    "bid law fin plan log sale scm cs",
    "tender sop",
    ["tender", "plan", "brief"],
  ],
  finance: [
    "Финансы · кредит и закрытие",
    "Контроль задолженности, кредитные решения, документы сетей и оценка расходов месяца.",
    "fin ar dist kam law sale trade cs",
    "cash desk",
    ["credit", "terms", "orders"],
  ],
};
export function access(key) {
  const tools = {};
  for (const k of spaces[key][3].split(" "))
    for (const entry of agents[k].tools) {
      const id = entry.ref.slice(4);
      tools[id] = [...new Set([...(tools[id] ?? []), ...entry.allow])];
    }
  return tools;
}
