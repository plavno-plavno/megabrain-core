import { describe, it, expect } from "vitest";
import { compileExpression, runExpression } from "./task-expression.js";

const fields = ["price", "quote", "reserved", "stock", "sold"];
const input = { price: 95, quote: 100, reserved: 11, stock: 101, sold: 30 };
const evaluate = (s: string) => runExpression(compileExpression(s, fields), fields, input);
describe("Изолированные вычисления", () => {
  it("соблюдает приоритеты, унарный минус, абсолютную разницу и округление", () => {
    expect(evaluate("price - reserved * 2")).toBe(73);
    expect(evaluate("abs(price-quote)")).toBe(5);
    expect(evaluate("(stock-reserved)/sold")).toBe(3);
    expect(evaluate("-price + 2 * 0.5")).toBe(-94);
    expect(evaluate("quote / sold")).toBe(3.333333);
  });
  it.each([
    "stock++",
    "stock[0]",
    "constructor()",
    "price.foo",
    "abs.call(stock)",
    "fetch(quote)",
    "price;quote",
    "2+2",
    "()",
    "stock ** price",
    "stock + unknown",
    "(".repeat(20) + "stock" + ")".repeat(20),
    "stock+" + "1+".repeat(40) + "1",
  ])("отказ до старта для %s", (s) => expect(() => evaluate(s)).toThrow());
  it("не допускает нечисловые значения и опасное переполнение", () => {
    for (const value of [NaN, Infinity, 1e20, undefined, null, "1", {}, 0]) {
      expect(() => runExpression(compileExpression("stock / sold", fields), fields, { stock: 10, sold: value })).toThrow();
    }
    expect(() => runExpression(["$private"], fields, { private: 1 })).toThrow();
    expect(() => runExpression([1, 2, "eval"], fields, {})).toThrow();
    expect(() => runExpression([1, 2], fields, {})).toThrow();
  });
});
