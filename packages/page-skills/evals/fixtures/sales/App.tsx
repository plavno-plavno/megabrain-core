import { useState } from "react";
import { Footer } from "./kit";
import "./sales.css";

const months = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь"];
const regions = ["Север", "Центр", "Юг"];
const channels = ["Онлайн", "Розница"];
const clients = ["Атлас", "Маяк", "Полюс", "Искра", "Альта", "Кедр"];
const orders = Array.from({ length: 72 }, (_, i) => ({
  id: 1001 + i,
  month: Math.floor(i / 12),
  region: regions[i % 3],
  channel: channels[Math.floor(i / 3) % 2],
  client: clients[(i % 6 + Math.floor(i / 12)) % 6],
  gross: 5000 + ((i * 17) % 31) * 400 + Math.floor(i / 12) * 900,
  refund: i % 5 === 0 ? 1500 : 0,
  cancelled: i % 11 === 0,
}));
type Order = typeof orders[number];
const net = (o: Order) => o.gross - o.refund;
const money = (n: number) => Math.round(n).toLocaleString("ru-RU").replace(/\s/g, " ") + " ₽";

export default function App() {
  const [region, setRegion] = useState("");
  const [channel, setChannel] = useState("");
  const [period, setPeriod] = useState("");
  const [query, setQuery] = useState("");
  const [ascending, setAscending] = useState(false);
  const [detail, setDetail] = useState(0);
  const rows = orders.filter(o => !o.cancelled && (!region || region === o.region) &&
    (!channel || channel === o.channel) && (!period || +period === 1 + Math.floor(o.month / 3)) &&
    o.client.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => (ascending ? 1 : -1) * (net(a) - net(b)) || a.id - b.id);
  const amount = rows.reduce((n, o) => n + net(o), 0);
  const refunds = rows.reduce((n, o) => n + o.refund, 0);
  const visibleMonths = months.map((month, i) => ({
    month, i, value: rows.filter(o => o.month === i).reduce((n, o) => n + net(o), 0),
  })).filter(({ i }) => !period || +period === 1 + Math.floor(i / 3));
  const max = Math.max(1, ...visibleMonths.map(m => m.value));
  const selected = rows.find(o => o.id === detail);
  function reset() {
    setQuery(""); setRegion(""); setPeriod(""); setChannel(""); setDetail(0); setAscending(false);
  }
  return (
    <main className="sales">
      <header>
        <p className="eyebrow">МЕРИДИАН&#x3000; /&#x3000; КОММЕРЦИЯ</p>
        <h1>Продажи за полугодие</h1>
        <p>Январь — июнь 2026 · Учебные данные о 72 заказах</p>
      </header>
      <section className="filters" aria-label="Фильтры">
        <label>Период<select id="period" value={period} onChange={e => setPeriod(e.target.value)}>
          <option value="">Полугодие</option><option value="1">I квартал</option><option value="2">II квартал</option>
        </select></label>
        <label>Регион<select id="region" value={region} onChange={e => setRegion(e.target.value)}>
          <option value="">Все регионы</option>{regions.map(x => <option key={x}>{x}</option>)}
        </select></label>
        <label>Канал<select id="channel" value={channel} onChange={e => setChannel(e.target.value)}>
          <option value="">Все каналы</option>{channels.map(x => <option key={x}>{x}</option>)}
        </select></label>
        <label>Клиент<input id="client" type="search" value={query} placeholder="Найти по имени" onChange={e => setQuery(e.target.value)} /></label>
        <button id="reset" onClick={reset}>Сбросить</button>
      </section>
      <section className="metrics" aria-label="Показатели" aria-live="polite">
        <div>Чистая выручка<strong id="net">{money(amount)}</strong></div>
        <div>Заказы<strong id="count">{rows.length}</strong></div>
        <div>Средний чек<strong id="avg">{money(rows.length ? amount / rows.length : 0)}</strong></div>
        <div>Возвраты<strong id="refund">{money(refunds)}</strong></div>
      </section>
      <section className="chart">
        <h2>Выручка по месяцам</h2>
        <p>Вычтены возвраты, отменённые заказы исключены.</p>
        {visibleMonths.map(({ month, i, value }) =>
          <div key={month} className="bar" id={"month-" + i}>
            <span>{month}</span>
            <svg width="100%" height="17" viewBox="0 0 100 12" preserveAspectRatio="none" aria-hidden="true">
              <rect width="100" height="12" rx="1" fill="#e9efef" />
              <rect width={100 * value / max} height="12" rx="1" fill={value === max ? "#006555" : "#2c8a80"} />
            </svg>
            <b>{money(value)}</b>
          </div>)}
      </section>
      <section className="list">
        <h2>Заказы по клиентам</h2>
        <p>Выберите номер, чтобы увидеть расчёт суммы.</p>
        {selected && <aside id="detail">Заказ №{selected.id} · {selected.client} · {selected.channel} · {money(selected.gross)} − {money(selected.refund)} = {money(net(selected))}</aside>}
        {!rows.length ? <p id="empty" role="status">Нет заказов. Измените фильтры или сбросьте их.</p> :
          <table aria-label="Заказы">
            <thead><tr><th scope="col">Заказ</th><th scope="col">Клиент</th><th scope="col">Регион</th><th scope="col">Месяц</th>
              <th scope="col" aria-sort={ascending ? "ascending" : "descending"}><button id="sort" onClick={() => setAscending(!ascending)}>Сумма {ascending ? "↑" : "↓"}</button></th>
            </tr></thead>
            <tbody>{rows.map(o => <tr key={o.id}>
              <td><button onClick={() => setDetail(detail === o.id ? 0 : o.id)} aria-expanded={o.id === detail}>№{o.id}</button></td>
              <td>{o.client}</td><td>{o.region}</td><td>{months[o.month]}</td><td>{money(net(o))}</td>
            </tr>)}</tbody>
          </table>}
      </section>
      <Footer updatedAt="2026-06-30" note="Демонстрационный набор. Все клиенты вымышлены." />
    </main>
  );
}
