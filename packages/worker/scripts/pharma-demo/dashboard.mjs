import { retail, tables } from "./data.mjs";

// Fixed demo snapshot. All calculations run here, leaving a standalone, script-free report.
export function dashboard() {
  const n = (value) => value.toLocaleString("ru-RU").replace(/(\d) (\d)/g, "$1\u00a0$2");
  const pct = (part, total) => ((100 * part) / total).toLocaleString("ru-RU", { maximumFractionDigits: 1 }) + "%";
  const sum = (table, field) => tables[table][1].reduce((total, row) => total + row[field], 0);
  const shipped = sum("tv_plan", "отгружено_21дек");
  const expected = sum("tv_plan", "прогноз_дек");
  const target = sum("tv_plan", "план_дек");
  const panel = sum("tv_panel", "кассы_01_21дек");
  const prior = sum("tv_panel", "кассы_01_21ноя");
  const { запрошено: requested, подтверждено: confirmed } = tables.tv_orders[1].find((row) => row.заказ === "45006241");
  const held = tables.tv_lots[1].find((row) => row.серия === "OV-2612B");
  const flags = retail.filter((row) => !row.feed_21дек).length;
  const empty = retail.filter((row) => !row.проверено);
  const stockouts = empty.length,
    errors = flags - stockouts;
  const replenishing = empty.filter((row) => row.заказ.startsWith("PO-")).length;
  const tender = tables.tv_tender[1].find((row) => row.лот === "Т-741");
  const { упаковок: quantity, цена_руб: price, переменные_на_уп: cost } = tender;
  const freight = tender.рейсы * tender.рейс_руб;
  const sales = quantity * price,
    contribution = sales - quantity * cost - freight;

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Тервия Фарма · Коммерческая сводка на 22 декабря 2026</title>
<style>
:root {
  color-scheme: dark;
  --bg: #0e171e; --surface: #15232c; --ink: #f4f7f9; --soft: #b6c5ce;
  --line: #31434f; --track: #435967; --mint: #72e1c3; --blue: #92b9fb; --gold: #ffca7b;
}
* { box-sizing: border-box }
body { margin: 0; background: var(--bg); color: var(--ink); font: 14px/1.44 system-ui, sans-serif; font-variant-numeric: tabular-nums }
main { max-width: 940px; margin: auto; padding: clamp(16px,4vw,36px) }
header, .metric, .between, .row, .brand { display:flex; align-items:center; justify-content:space-between; gap: 8px }
header { border-bottom: 1px solid var(--line); padding-bottom: 15px }
.brand { font-size: 16px; font-weight: 650; letter-spacing: -.4px }
.brand svg { width: 24px; height: 24px; color: var(--mint) }
time, .small, footer, .label { font-size: 12px; color: var(--soft) }
time { text-align: right; text-wrap: balance }
h1,h2,p,figure { margin: 0 }
h1 { text-wrap: balance; margin: 20px 0 14px; font-weight: 600; font-size: clamp(22px,4vw,30px); line-height: 1.17; letter-spacing: -.7px }
h2 { font-size: 16px; font-weight: 650; line-height: 1.3; letter-spacing: -.2px; margin-bottom: 5px }
.label { font-weight: 650; text-transform: uppercase; letter-spacing: 1.1px; font-size: 11px; margin-bottom: 7px }
strong { font-weight: 650 }
.accent { color: var(--mint) }
.caution { color: var(--gold) }
.grid { display:grid; grid-template-columns: 1fr 1fr; gap: 10px }
section { min-width: 0; break-inside: avoid }
.tile { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: clamp(14px,2.65vw,22px) }
.full { grid-column: 1 / -1 }
.hero { display:grid; grid-template-columns: minmax(132px,1fr) 2.3fr; gap: 20px; align-items:center }
.big, .num { letter-spacing: -.04em; line-height: 1.1; font-weight: 620 }
.big { font-size: clamp(42px,8.5vw,64px); margin-bottom: 5px }
.num { font-size: 25px }
.metric { margin: 12px 0 9px; align-items:baseline; flex-wrap: wrap }
.track { display:flex; background: var(--track); height: 9px; border-radius: 3px; overflow: hidden; margin: 9px 0 }
.track i { display:block; background: var(--mint) }
.track i.next { background: var(--blue) }
.track i.pending { background: var(--gold) }
.between { font-size: 12px; color: var(--soft); flex-wrap: wrap }
.dot::before { content:""; display:inline-block; width:7px; height:7px; margin-right:6px; border-radius: 2px; background:var(--mint) }
.dot.next::before { background:var(--blue) }
.note { color: var(--soft); margin-top: 10px; font-size: 13px }
.bars { margin: 13px 0 }
.row { margin: 5px 0; font-size: 13px }
.row span { width: 54px; color: var(--soft) }
.row .track { flex:1; margin: 0; background: transparent }
.row i { border-radius: 2px }
.row b { font-weight: 600; min-width: 54px; text-align: right }
.tender { display:grid; grid-template-columns: 1fr auto; align-items: center; gap: 16px }
.tender .result { text-align:right }
.tender .num { margin-bottom: 4px }
.actions { margin-top: 21px }
ol { list-style: none; padding: 0; margin: 10px 0 0 }
li { border-top: 1px solid var(--line); padding: 11px 0; display: grid; grid-template-columns: 122px 1fr; gap: 12px; break-inside: avoid }
li strong { font-size: 13px; color: var(--mint) }
footer { border-top: 1px solid var(--line); padding-top: 13px }
@media screen and (max-width: 580px) {
  .grid, .hero, .tender, li { grid-template-columns: 1fr }
  .hero, .tender { gap: 11px }
  .hero .lead { display: flex; gap: 14px; align-items: center }
  .hero .big { margin: 0 }
  .hero .metric { margin-top: 0 }
  .tender .result { text-align:left }
  li { gap: 3px }
  time { max-width: 138px }
  .brand { font-size: 14px; gap: 5px }
  .brand svg { width: 20px }
}
@page { size: A4 portrait; margin: 12mm }
@media print {
  :root {
    color-scheme: light;
    --bg: white; --surface: white; --line: #c1ced2; --track: #d9e3e8; --ink: #10212b;
    --soft: #455763; --mint: #076a5c; --gold: #88520a; --blue: #6a93bf;
  }
  * { print-color-adjust: exact; -webkit-print-color-adjust: exact }
  main { padding: 0; zoom: 0.86 }
  .tile { padding: 14px }
  li { padding: 8px 0 }
  .actions { margin-top: 14px }
}
</style>
</head>
<body>
<main>
<header>
  <div class="brand">
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor"><path d="M1 3h22v5H1zM4 10h8v11H7v-6H4zm10 0h6v5h-6z"/></svg>
    Тервия Фарма
  </div>
  <time datetime="2026-12-22T12:00:00+03:00">22 декабря 2026 · 12:00&nbsp;МСК</time>
</header>
<h1>Коммерческая сводка за декабрь</h1>
<div class="grid">
  <section class="tile full hero">
    <div class="lead">
      <div class="big accent">${pct(expected, target)}</div>
      <p>плана отгрузок<br>по прогнозу</p>
    </div>
    <div>
      <h2>Отгрузки дистрибуторам</h2>
      <p class="small">Sell-in · упаковки</p>
      <div class="metric"><strong class="num">${n(expected)}</strong><span>план ${n(target)}</span></div>
      <div class="track" aria-hidden="true">
        <i style="width:${(100 * shipped) / target}%"></i><i class="next" style="width:${(100 * (expected - shipped)) / target}%"></i>
      </div>
      <div class="between"><span class="dot">1–21 дек. · ${n(shipped)}</span><span class="dot next">22–31 дек. · ещё ${n(expected - shipped)}</span></div>
      <p class="note">Отгрузили ${pct(shipped, target)} плана. По прогнозу до цели не хватит <strong class="caution">${n(target - expected)}&nbsp;уп.</strong></p>
    </div>
  </section>

  <section class="tile">
    <div class="label">Розница · Sell-out</div>
    <h2>Продажи аптечной панели</h2>
    <div class="metric"><strong class="num accent">+${pct(panel - prior, prior)}</strong><span>+${n(panel - prior)} уп.</span></div>
    <figure class="bars" aria-label="Продажи в упаковках за первые 21 день месяца">
      <div class="row"><span>Дек.</span><div class="track"><i style="width:100%"></i></div><b>${n(panel)}</b></div>
      <div class="row"><span>Нояб.</span><div class="track"><i class="next" style="width:${(100 * prior) / panel}%"></i></div><b>${n(prior)}</b></div>
    </figure>
    <p class="note">Сравниваем 1–21 декабря и 1–21 ноября по одной группе аптек. Это часть рынка.</p>
  </section>

  <section class="tile">
    <div class="label">Казань · Листва</div>
    <h2>Орвена в аптеках сети</h2>
    <div class="metric"><strong class="num caution">${stockouts} из ${retail.length}</strong><span>без запаса</span></div>
    <p>В отчёте ${flags} нулевых остатков. В ${errors} точках нашли ошибку выгрузки.</p>
    <p class="note">Из ${stockouts} аптек без запаса ${replenishing} уже разместили заказ. <strong class="caution">В ${stockouts - replenishing} аптеках заказа нет.</strong></p>
  </section>

  <section class="tile full">
    <div class="label">СеверМед · Заказ 45006241</div>
    <h2>Орвена · TF-101</h2>
    <div class="metric"><strong class="num">${n(confirmed)} из ${n(requested)} уп.</strong><span>Подтверждено ${pct(confirmed, requested)}</span></div>
    <div class="track" aria-hidden="true"><i style="width:${(100 * confirmed) / requested}%"></i><i class="pending" style="width:${(100 * (requested - confirmed)) / requested}%"></i></div>
    <div class="between"><span>23 дек. · ${n(confirmed)} уп.</span><span class="caution">26 дек. · ${n(requested - confirmed)} уп. под вопросом</span></div>
    <p class="note">${n(held.остаток)} уп. серии OV-2612B заблокированы до решения службы качества. От него зависит срок второй отгрузки.</p>
  </section>

  <section class="tile full tender">
    <div>
      <div class="label">Тендер · Т-741</div>
      <h2>Талмер · ${n(quantity)} уп. по ${price} ₽ без НДС</h2>
      <p class="note">Переменные затраты ${cost} ₽ на упаковку. Три рейса по ${n(tender.рейс_руб)} ₽. Порог маржи ${tender.порог_проц}%.</p>
    </div>
    <div class="result">
      <div class="num accent">${n(contribution)} ₽</div>
      <p class="small">Маржинальный доход · ${pct(contribution, sales)}</p>
    </div>
  </section>
</div>
<section class="actions">
  <h2>Решения на совещании</h2>
  <ol>
    <li><strong>Логистика</strong><span>Согласовать с «СеверМедом» частичную поставку. Проверить решение по QA-182 25 декабря в 15:00.</span></li>
    <li><strong>Продажи</strong><span>Передать сети «Листва» список четырёх аптек без заказа и запросить даты пополнения.</span></li>
    <li><strong>Тендерный отдел</strong><span>Утвердить цену ${price} ₽ при трёх рейсах. Подать заявку до 24&nbsp;декабря, 12:00&nbsp;МСК.</span></li>
  </ol>
</section>
<footer>Демонстрационные данные · meridian0<br>Источники — учебные выгрузки SAP, аптечная панель, отчёт полевой команды и расчёт тендерного отдела.</footer>
</main>
</body>
</html>`;
}
