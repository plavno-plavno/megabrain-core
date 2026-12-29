import { ToolError } from "./tools/types.js";

// A tiny arithmetic language, never JavaScript. The only addressable memory is
// a bounded operand stack and the numeric fields declared by the binding.
const precedence: Record<string, number> = { "+": 1, "-": 1, "*": 2, "/": 2 };
const invalid = (): never => {
  throw new ToolError("invalid_input", "Проверьте формулу, скобки и доступные числовые поля");
};

export function compileExpression(formula: string, fields: readonly string[]): (string | number)[] {
  if (formula.length > 240) invalid();
  const tokens = formula.match(/[a-zA-Z][a-zA-Z0-9_]*|\d+(?:\.\d+)?|\S/g) ?? [];
  if (tokens.length > 80) invalid();
  const code: (string | number)[] = [];
  let i = 0;
  function expression(minimum: number, depth: number): void {
    if (depth > 12) invalid();
    const token = tokens[i++];
    if (token === undefined) return invalid();
    if (token === "-") {
      expression(3, depth + 1);
      code.push("neg");
    } else if (token === "(" || token === "abs") {
      if (token === "abs" && tokens[i++] !== "(") invalid();
      expression(1, depth + 1);
      if (tokens[i++] !== ")") invalid();
      if (token === "abs") code.push("abs");
    } else if (fields.includes(token)) {
      code.push("$" + token);
    } else if (/^\d{1,12}(?:\.\d{1,6})?$/.test(token)) code.push(Number(token));
    else invalid();
    while (i < tokens.length) {
      const op = tokens[i]!;
      if (!Object.hasOwn(precedence, op) || precedence[op]! < minimum) break;
      i++;
      expression(precedence[op]! + 1, depth + 1);
      code.push(op);
    }
  }
  expression(1, 0);
  if (i !== tokens.length || !code.some((op) => typeof op === "string" && op.startsWith("$"))) invalid();
  return code;
}

export function runExpression(code: readonly (number | string)[], fields: readonly string[], values: Record<string, unknown>): number {
  const fail = (): never => {
    throw new ToolError("source", "Расчёт невозможен. Проверьте числа и делитель");
  };
  const stack: number[] = [];
  function push(value: unknown) {
    if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) return fail();
    stack.push(value);
  }
  const pop = () => stack.pop() ?? fail();
  if (code.length > 80) fail();
  for (const op of code) {
    if (typeof op === "number") push(op);
    else if (op.startsWith("$") && fields.includes(op.slice(1)) && Object.hasOwn(values, op.slice(1))) push(values[op.slice(1)]);
    else if (op === "neg") push(-pop());
    else if (op === "abs") push(Math.abs(pop()));
    else {
      const b = pop(),
        a = pop();
      switch (op) {
        case "+":
          push(a + b);
          break;
        case "-":
          push(a - b);
          break;
        case "*":
          push(a * b);
          break;
        case "/":
          push(a / b);
          break;
        default:
          fail();
      }
    }
  }
  if (stack.length !== 1) fail();
  return Number(pop().toFixed(6));
}
