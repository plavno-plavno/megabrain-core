import { URL } from "node:url";
import { createRequire } from "node:module";
import { tables } from "./data.mjs";
import { Buffer } from "node:buffer";
import assert from "node:assert/strict";
const { Workbook } = createRequire(new URL("../../../space/package.json", import.meta.url))("exceljs");
export const sheetPath = "docs/Декабрь · сверка прогноза.xlsx";
export async function workbook() {
  const book = new Workbook();
  book.creator = "Тервия Фарма";
  book.created = book.modified = new Date("2026-12-22T09:00:00Z");
  const sheet = book.addWorksheet("Декабрь", {
    views: [{ showGridLines: false, state: "frozen", ySplit: 4 }],
    pageSetup: { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 1 },
  });
  sheet.columns = [36, 19, 19, 19, 17, 18].map((width) => ({ width }));
  const paint = (row, bg = "102C46", fg = "FFFFFF") => {
    row.height = 27;
    for (let i = 1; i <= 6; i++) {
      const c = row.getCell(i);
      c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF" + bg } };
      c.font = { name: "Calibri", size: 12, bold: true, color: { argb: "FF" + fg } };
      c.alignment = { vertical: "middle", horizontal: i === 1 ? "left" : "right", indent: 1 };
    }
  };
  function title(s) {
    const row = sheet.addRow([s]);
    sheet.mergeCells(row.number, 1, row.number, 6);
    paint(row);
    row.getCell(1).alignment = { horizontal: "left", vertical: "middle", indent: 1 };
  }
  title("ТЕРВИЯ ФАРМА    /    Отгрузки в упаковках    /    Декабрь 2026");
  title("Факт за 1–21 декабря     ·     Прогноз на 31 декабря     ·     Данные S&OP");
  const calc = (formula, result) => ({ formula, result });
  const kpi = (a, b, c, d, e, i) => {
    const row = sheet.addRow([a, b, c, d, calc("D" + i + "/B" + i, e / 120000), calc("B" + i + "-D" + i, 120000 - e)]);
    assert.equal(row.number, i);
    row.height = 24;
    row.getCell(5).numFmt = "0.0%";
    for (const j of [2, 3, 4, 6]) row.getCell(j).numFmt = '#,##0;[Red](#,##0);"-"';
    return row;
  };
  sheet.addRow([]);
  paint(sheet.addRow(["Продукт", "План", "Факт", "Прогноз", "К плану", "Разрыв"]), "126D70");
  const products = tables.tv_plan[1].filter((r) => r.план_дек);
  for (const [n, r] of products.entries()) {
    const i = n + 5;
    const row = kpi(r.товар, r.план_дек, r.отгружено_21дек, r.прогноз_дек, r.прогноз_дек, i);
    row.getCell(5).value = calc("D" + i + "/B" + i, r.прогноз_дек / r.план_дек);
    row.getCell(6).value = calc("B" + i + "-D" + i, r.план_дек - r.прогноз_дек);
  }
  paint(kpi("Портфель", calc("SUM(B5:B9)", 120000), calc("SUM(C5:C9)", 84600), calc("SUM(D5:D9)", 116400), 116400, 10), "DAF3F0", "143750");
  sheet.addRow([]);
  paint(sheet.addRow(["Сценарий", "План", "Факт", "Прогноз", "К плану", "Разрыв"]), "126D70");
  for (const [i, label, f, v] of [
    [13, "Без БалтикЛайн", "D10-4000", 112400],
    [14, "База", "D10", 116400],
    [15, "С допоставкой СеверМед", "D10+2400", 118800],
  ]) {
    kpi(label, calc("B10", 120000), calc("C10", 84600), calc(f, v), v, i);
  }
  sheet.addRow([]);
  title("В базе уже учтены 4 000 уп. БалтикЛайн. Ещё 2 400 уп. СеверМед зависят от допуска серии и приёмки.");
  return Buffer.from(await book.xlsx.writeBuffer());
}
