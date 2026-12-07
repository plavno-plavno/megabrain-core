/**
 * Политики согласования по модели eve 1.9.0 (`docs/human-in-the-loop.md`) и их сочетание
 * (спека `agent-workflow`, «Сочетание политик спеки и токена»; design, решение 7).
 * Функцию и таблицу примеров используют и megabrain-core, и megabrain-cortex.
 */
import { z } from "zod";

export const ApprovalPolicy = z.enum(["never", "once", "always", "auto", "steered"]);
export type ApprovalPolicy = z.infer<typeof ApprovalPolicy>;

export const APPROVAL_POLICIES: readonly ApprovalPolicy[] = ApprovalPolicy.options;

/**
 * Действующая политика из политики спеки и политики токена полномочий.
 * Равные → то же; `never` с любым значением → это значение; два разных значения не из `never` → `always`.
 * Линейного порядка нет: `once`, `auto` и `steered` дают разные гарантии и не сравниваются.
 */
export function combineApproval(spec: ApprovalPolicy, token: ApprovalPolicy): ApprovalPolicy {
  if (spec === token) return spec;
  if (spec === "never") return token;
  if (token === "never") return spec;
  return "always";
}

/** Таблица всех 25 сочетаний «спека × токен» с ожидаемым результатом — общие примеры для core и cortex. */
export const APPROVAL_COMBINATION_EXAMPLES: readonly { spec: ApprovalPolicy; token: ApprovalPolicy; expected: ApprovalPolicy }[] = [
  { spec: "never", token: "never", expected: "never" },
  { spec: "never", token: "once", expected: "once" },
  { spec: "never", token: "always", expected: "always" },
  { spec: "never", token: "auto", expected: "auto" },
  { spec: "never", token: "steered", expected: "steered" },
  { spec: "once", token: "never", expected: "once" },
  { spec: "once", token: "once", expected: "once" },
  { spec: "once", token: "always", expected: "always" },
  { spec: "once", token: "auto", expected: "always" },
  { spec: "once", token: "steered", expected: "always" },
  { spec: "always", token: "never", expected: "always" },
  { spec: "always", token: "once", expected: "always" },
  { spec: "always", token: "always", expected: "always" },
  { spec: "always", token: "auto", expected: "always" },
  { spec: "always", token: "steered", expected: "always" },
  { spec: "auto", token: "never", expected: "auto" },
  { spec: "auto", token: "once", expected: "always" },
  { spec: "auto", token: "always", expected: "always" },
  { spec: "auto", token: "auto", expected: "auto" },
  { spec: "auto", token: "steered", expected: "always" },
  { spec: "steered", token: "never", expected: "steered" },
  { spec: "steered", token: "once", expected: "always" },
  { spec: "steered", token: "always", expected: "always" },
  { spec: "steered", token: "auto", expected: "always" },
  { spec: "steered", token: "steered", expected: "steered" },
];
