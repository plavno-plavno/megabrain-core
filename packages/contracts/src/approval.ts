/**
 * Approval policies under the eve 1.9.0 model (`docs/human-in-the-loop.md`) and their combination
 * (`agent-workflow` spec, "Combining spec and token policies"; design, decision 7).
 * Both megabrain-core and megabrain-cortex share this function and example table.
 */
import { z } from "zod";

export const ApprovalPolicy = z.enum(["never", "once", "always", "auto", "steered"]);
export type ApprovalPolicy = z.infer<typeof ApprovalPolicy>;

export const APPROVAL_POLICIES: readonly ApprovalPolicy[] = ApprovalPolicy.options;

/**
 * Effective policy derived from the spec policy and permission token policy.
 * Equal → same; `never` with any value → that value; two distinct non-`never` values → `always`.
 * There is no linear ordering: `once`, `auto`, and `steered` provide different guarantees and are incomparable.
 */
export function combineApproval(spec: ApprovalPolicy, token: ApprovalPolicy): ApprovalPolicy {
  if (spec === token) return spec;
  if (spec === "never") return token;
  if (token === "never") return spec;
  return "always";
}

/** Table of all 25 "spec × token" combinations with expected outcomes — shared examples for core and cortex. */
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
