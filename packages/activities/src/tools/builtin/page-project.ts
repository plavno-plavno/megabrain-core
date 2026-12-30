import { createHash } from "node:crypto";
import type { PageDraft, PageSessionState } from "./page-session.js";

// A revision is valid only for this exact set of persisted sources. Never hash
// mutable review state, grants or sandbox connection data into a model response.
export function revisionOf(draft?: PageDraft) {
  const hash = createHash("sha256");
  for (const path of Object.keys(draft?.files ?? {}).sort()) {
    hash.update(JSON.stringify([path, draft?.files[path]]));
  }
  return hash.update(JSON.stringify([...(draft?.deleted ?? [])].sort())).digest("hex");
}

export function inspectProject(state?: PageSessionState, draft?: PageDraft, offset = 0) {
  const paths = Object.keys(draft?.files ?? {}).sort();
  const build = state?.lastBuild;
  const hash = build?.hash;
  const checked = Boolean(hash && state?.lastCheck?.hash === hash && state.lastCheck.pass);
  const reviewed = Boolean(hash && state?.lastReview?.buildHash === hash && state.lastReview.pass);
  const ready = Boolean(draft?.files["src/App.tsx"]);
  const next = !state?.planPath
    ? "plan"
    : !ready
      ? "create src/App.tsx"
      : !build
        ? "build"
        : build.typeErrors.length
          ? "repair"
          : !checked
            ? "check"
            : !reviewed
              ? "verify behavior and review"
              : "snapshot";
  return {
    revision: revisionOf(draft),
    next,
    total: paths.length,
    offset,
    files: paths.slice(offset, offset + 40).map((path) => {
      const value = draft?.files[path];
      return { path, text: typeof value === "string", length: typeof value === "string" ? value.length : undefined };
    }),
    ...(state && { buildsRemaining: state.maxIterations - state.iterations, canRestore: Boolean(state.checkpoint) }),
    ...(build && { hash, checked, reviewed, errors: build.typeErrors.slice(0, 4).map((item) => item.slice(0, 240)) }),
  };
}

// Literal search only. Output size is bounded even for minified JSON on a single line.
export function searchProject(draft: PageDraft | undefined, text: string, path?: string) {
  const matches = [];
  for (const key of Object.keys(draft?.files ?? {}).sort()) {
    const file = draft?.files[key];
    if ((path && key !== path) || typeof file !== "string") continue;
    let line = 1,
      from = 0;
    for (;;) {
      const offset = file.indexOf(text, from);
      if (offset < 0) break;
      if (matches.length === 12) return { revision: revisionOf(draft), matches, truncated: true };
      for (let i = from; i < offset; i++) if (file[i] === "\n") line++;
      matches.push({ path: key, line, offset, context: file.slice(Math.max(0, offset - 80), offset + text.length + 80) });
      for (const ch of text) if (ch === "\n") line++;
      from = offset + text.length;
    }
  }
  return { revision: revisionOf(draft), matches, truncated: false };
}
