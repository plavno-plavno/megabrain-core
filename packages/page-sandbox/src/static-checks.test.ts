import { describe, expect, it } from "vitest";
import {
  checkBundleSize,
  checkDocShell,
  checkNetNone,
  checkNoDangerousHtml,
  checkNoLocalStorage,
  checkSecretsGrep,
  MAX_BUNDLE_BYTES,
  runStaticChecks,
} from "./index.js";

const VALID_HTML = `<!doctype html>
<html lang="ru">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Test Page</title>
    <style>body { color: #0f172a; }</style>
  </head>
  <body><div id="root"></div><script type="module">console.log("ok")</script></body>
</html>`;

describe("page-sandbox: статические проверки doc-shell, net-none, secrets-grep, no-dangerous-html, no-local-storage, size", () => {
  it("doc-shell пропускает корректную оболочку и ловит нарушения порядка или отсутствующие теги", () => {
    expect(checkDocShell(VALID_HTML)).toEqual([]);

    const badOrder = `<!doctype html><html><head><style>body{}</style><meta charset="utf-8"><title>X</title></head><body></body></html>`;
    const issues = checkDocShell(badOrder);
    expect(issues.some((i) => i.detail.includes("lang"))).toBe(true);
    expect(issues.some((i) => i.detail.includes("viewport"))).toBe(true);
    expect(issues.some((i) => i.detail.includes("before <script>/<style>"))).toBe(true);
  });

  it("net-none разрешает XML-неймспейсы SVG/XHTML и блокирует внешние ресурсы, CDN и fetch/WebSocket", () => {
    const withSvg = VALID_HTML.replace(
      '<div id="root"></div>',
      '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">ok</div></foreignObject></svg>',
    );
    expect(checkNetNone(withSvg, { "src/App.tsx": 'export default function App() { return <div>ok</div>; }' })).toEqual([]);

    const withExternal = VALID_HTML.replace(
      "</head>",
      '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter" /></head>',
    );
    const issues = checkNetNone(withExternal, {
      "src/App.tsx": 'fetch("https://api.example.com/data"); new WebSocket("wss://evil.example/ws");',
    });
    expect(issues.length).toBeGreaterThanOrEqual(3);
    expect(issues.every((i) => i.rule === "net-none")).toBe(true);
  });

  it("secrets-grep обнаруживает реальные паттерны секретов и допускает <REDACTED:KIND> плейсхолдеры", () => {
    const redactedSources = {
      "src/App.tsx": `
        const aws = "<REDACTED:AWS_KEY>";
        const db = "postgres://app:<REDACTED>@db.internal:5432/prod";
        const env = "API_KEY=<REDACTED:API_KEY>";
      `,
    };
    expect(checkSecretsGrep(VALID_HTML, redactedSources)).toEqual([]);

    const leakedSources = {
      "src/App.tsx": [
        'const pem = "-----BEGIN RSA PRIVATE KEY-----";',
        'const aws = "AKIAIOSFODNN7EXAMPLE";',
        'const gh = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";',
        'const slack = "xoxb-1234567890-abcdefghijk";',
        'const openai = "sk-1234567890abcdefghijklmnop";',
        'const google = "AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGqeCro";',
        'const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";',
        'const db = "postgres://admin:SuperSecretPass99@db.prod.local:5432/app";',
        'const pw = "PASSWORD=MyRealProdPassword123";',
      ].join("\n"),
    };
    const hits = checkSecretsGrep(VALID_HTML, leakedSources);
    expect(hits.length).toBeGreaterThanOrEqual(9);
    expect(hits.every((i) => i.rule === "secrets-grep")).toBe(true);
  });

  it("no-dangerous-html и no-local-storage блокируют опасные API и Web Storage", () => {
    const dangerous = checkNoDangerousHtml({
      "src/App.tsx": 'el.innerHTML = x; eval("1+1"); const n = <div dangerouslySetInnerHTML={{ __html: x }} />;',
    });
    expect(dangerous.length).toBeGreaterThanOrEqual(3);
    expect(dangerous.every((i) => i.rule === "no-dangerous-html")).toBe(true);

    const storage = checkNoLocalStorage({
      "src/App.tsx": 'localStorage.setItem("k", "v"); sessionStorage.getItem("x");',
    });
    expect(storage).toHaveLength(1);
    expect(storage[0]?.rule).toBe("no-local-storage");
  });

  it("checkBundleSize и runStaticChecks проверяют порог 10 MiB (BUNDLE_TOO_LARGE)", () => {
    expect(checkBundleSize(MAX_BUNDLE_BYTES)).toEqual([]);
    const tooBig = runStaticChecks({
      html: VALID_HTML,
      bytes: MAX_BUNDLE_BYTES + 1,
      sources: { "src/App.tsx": "export default function App() { return <main>ok</main>; }" },
    });
    expect(tooBig).toHaveLength(1);
    expect(tooBig[0]?.rule).toBe("BUNDLE_TOO_LARGE");
  });

  it("игнорирует сырые JSON-данные page.load_data в src/data/*.json (включая HTML в revise), но проверяет встроенный HTML и TS-файлы", () => {
    const clean = runStaticChecks({
      html: VALID_HTML,
      bytes: Buffer.byteLength(VALID_HTML),
      sources: {
        "src/App.tsx": "export default function App() { return <main>ok</main>; }",
        "src/data/prev-page.json": JSON.stringify({
          format: "html",
          text: '<script>el.innerHTML = x; dangerouslySetInnerHTML; localStorage.getItem("k"); fetch("https://cdn.jsdelivr.net/x");</script>',
        }),
      },
    });
    expect(clean).toEqual([]);

    const sneakyTs = runStaticChecks({
      html: VALID_HTML,
      bytes: Buffer.byteLength(VALID_HTML),
      sources: {
        "src/data/sneaky.ts": 'eval("1"); localStorage.setItem("a", "b");',
      },
    });
    expect(sneakyTs.map((i) => i.rule)).toEqual(expect.arrayContaining(["no-dangerous-html", "no-local-storage"]));

    const leakedInHtml = checkSecretsGrep(
      VALID_HTML.replace("ok", "AKIAIOSFODNN7EXAMPLE"),
      { "src/data/raw.json": '{"key":"AKIAIOSFODNN7EXAMPLE"}' },
    );
    expect(leakedInHtml.some((i) => i.rule === "secrets-grep" && i.file === "index.html")).toBe(true);
  });
});
