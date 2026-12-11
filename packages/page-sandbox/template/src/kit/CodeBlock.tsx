import { Fragment } from "react";

export interface CodeBlockProps {
  readonly code: string;
  readonly language?: string;
  readonly caption?: string;
  readonly highlightLines?: readonly number[];
  readonly showLineNumbers?: boolean;
  readonly className?: string;
}

type TokenKind = "plain" | "keyword" | "string" | "comment" | "number" | "property";

interface Token {
  readonly kind: TokenKind;
  readonly text: string;
}

const KEYWORDS = new Set([
  "async", "await", "break", "case", "catch", "class", "const", "continue", "default", "delete",
  "do", "else", "enum", "export", "extends", "false", "finally", "for", "from", "function",
  "if", "implements", "import", "in", "interface", "let", "new", "null", "of", "override",
  "private", "protected", "public", "readonly", "return", "static", "switch", "this", "throw",
  "true", "try", "type", "typeof", "undefined", "var", "void", "while",
  "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "JOIN",
  "ON", "ORDER", "BY", "GROUP", "LIMIT", "AND", "OR", "NOT", "AS", "CREATE", "TABLE",
  "def", "elif", "except", "lambda", "pass", "raise", "with", "yield", "None", "True", "False",
]);

const TOKEN_COLOR: Record<TokenKind, string> = {
  plain: "#e2e8f0",
  keyword: "#93c5fd",
  string: "#86efac",
  comment: "#94a3b8",
  number: "#fcd34d",
  property: "#f9a8d4",
};

const TOKEN_RE =
  /(\/\/.*$|#.*$|--\s.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/gm;

function tokenizeLine(line: string): Token[] {
  const out: Token[] = [];
  let cursor = 0;
  TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_RE.exec(line)) !== null) {
    if (match.index > cursor) {
      out.push({ kind: "plain", text: line.slice(cursor, match.index) });
    }
    const text = match[0];
    let kind: TokenKind = "plain";
    if (text.startsWith("//") || text.startsWith("#") || text.startsWith("-- ")) {
      kind = "comment";
    } else if (text.startsWith('"') || text.startsWith("'") || text.startsWith("`")) {
      const nextChar = line[match.index + text.length];
      kind = nextChar === ":" ? "property" : "string";
    } else if (/^\d/.test(text)) {
      kind = "number";
    } else if (KEYWORDS.has(text)) {
      kind = "keyword";
    }
    out.push({ kind, text });
    cursor = match.index + text.length;
  }
  if (cursor < line.length) {
    out.push({ kind: "plain", text: line.slice(cursor) });
  }
  return out;
}

/**
 * Semantic copyable `<pre><code>` block with pure zero-network React JSX highlighting
 * (no external grammars, no `dangerouslySetInnerHTML`).
 */
export function CodeBlock({
  code,
  language,
  caption,
  highlightLines = [],
  showLineNumbers = true,
  className = "",
}: CodeBlockProps) {
  const lines = code.replace(/\r\n/g, "\n").split("\n");
  const highlighted = new Set(highlightLines);

  return (
    <figure className={`m-0 overflow-hidden rounded-xl border border-slate-800 bg-slate-950 text-slate-100 ${className}`}>
      {(caption || language) && (
        <figcaption className="flex items-center justify-between gap-2 border-b border-slate-800 bg-slate-900 px-4 py-2 text-xs text-slate-300">
          <span className="font-medium text-slate-100">{caption ?? ""}</span>
          {language && <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-xs uppercase text-slate-200">{language}</span>}
        </figcaption>
      )}
      <pre className="m-0 overflow-x-auto p-4 font-mono text-[13px] leading-6">
        <code>
          {lines.map((line, i) => {
            const lineNo = i + 1;
            const isHi = highlighted.has(lineNo);
            return (
              <div
                key={lineNo}
                className={`flex ${isHi ? "-mx-4 border-l-2 border-blue-400 bg-blue-950/60 px-4" : ""}`}
              >
                {showLineNumbers && (
                  <span
                    aria-hidden="true"
                    className="mr-4 inline-block w-7 shrink-0 select-none text-right text-slate-400"
                  >
                    {lineNo}
                  </span>
                )}
                <span className="whitespace-pre">
                  {line.length === 0 ? (
                    " "
                  ) : (
                    tokenizeLine(line).map((tok, ti) => (
                      <Fragment key={ti}>
                        <span style={{ color: TOKEN_COLOR[tok.kind] }}>{tok.text}</span>
                      </Fragment>
                    ))
                  )}
                </span>
              </div>
            );
          })}
        </code>
      </pre>
    </figure>
  );
}
