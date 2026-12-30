/**
 * Isolated headless Electron 45.7.0 preview runner for `@megabrain/page-sandbox`.
 *
 * Security invariants:
 * - One in-memory session per build/scenario (`agent-preview-*` without `persist:`).
 * - Custom origin `agent-build://<buildId>/index.html` served strictly from memory.
 * - External network closed by default (`webRequest` cancels all http(s)/ws(s) + strict CSP).
 * - Runtime Web Storage (`localStorage`/`sessionStorage`) access intercepted and recorded.
 * - Event-loop hang watchdog driven by `window.__sandboxTick` kills only the hung renderer.
 */
import path from "node:path";
import { protocol, session, WebContentsView, type Session, type WebContents } from "electron";
import type { PreviewRuntimeEvent, ViewportSpec } from "./types.js";

export const SCHEME = "agent-build";

/** Call at top level of Electron main process BEFORE `app.whenReady()`. */
export function registerPreviewScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
    },
  ]);
}

export type BuildFiles = Map<string, string | Uint8Array>;

export type PreviewEvent =
  | { readonly kind: "console"; readonly level: string; readonly message: string; readonly source: string; readonly line: number }
  | PreviewRuntimeEvent;

export interface PreviewOptions {
  /** `[a-z0-9-]`, becomes origin host `agent-build://<buildId>`. */
  readonly buildId: string;
  readonly files: BuildFiles;
  /** External hosts allowed (always empty in air-gap mode). */
  readonly allowHosts?: readonly string[];
  readonly onEvent?: (e: PreviewEvent) => void;
  readonly hangTimeoutMs?: number;
  readonly offscreen?: boolean;
  readonly normalMotion?: boolean;
}

const MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".wasm": "application/wasm",
};

const KEY_MAP: Readonly<Record<string, { code: string; key: string; keyCode: number; text?: string }>> = {
  Tab: { code: "Tab", key: "Tab", keyCode: 9 },
  Enter: { code: "Enter", key: "Enter", keyCode: 13, text: "\r" },
  Escape: { code: "Escape", key: "Escape", keyCode: 27 },
  Space: { code: "Space", key: " ", keyCode: 32, text: " " },
  " ": { code: "Space", key: " ", keyCode: 32, text: " " },
  ArrowLeft: { code: "ArrowLeft", key: "ArrowLeft", keyCode: 37 },
  ArrowUp: { code: "ArrowUp", key: "ArrowUp", keyCode: 38 },
  ArrowRight: { code: "ArrowRight", key: "ArrowRight", keyCode: 39 },
  ArrowDown: { code: "ArrowDown", key: "ArrowDown", keyCode: 40 },
  Home: { code: "Home", key: "Home", keyCode: 36 },
  End: { code: "End", key: "End", keyCode: 35 },
  PageUp: { code: "PageUp", key: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", key: "PageDown", keyCode: 34 },
  Backspace: { code: "Backspace", key: "Backspace", keyCode: 8 },
};

const INIT_SCRIPT = `(() => {
  let t = 0;
  Object.defineProperty(window, '__sandboxTick', { get: () => t, configurable: false });
  setInterval(() => { t += 1; }, 50);
  // Register before user code so a rejected promise cannot be hidden by a later catch-all handler.
  const logError = console.error.bind(console);
  window.addEventListener("unhandledrejection", (event) => logError("Unhandled rejection", event.reason));
  window.addEventListener("error", (event) => {
    if (event instanceof ErrorEvent) logError("Uncaught JavaScript error", event.message, event.lineno);
  }, true);
  const violations = [];
  Object.defineProperty(window, '__sandboxStorageViolations', { get: () => violations, configurable: false });
  const trapStorage = (name) => {
    try {
      const dummy = new Proxy({}, {
        get(_target, prop) {
          violations.push(name + '.' + String(prop));
          if (prop === 'length') return 0;
          return () => null;
        },
      });
      Object.defineProperty(window, name, {
        configurable: true,
        get() {
          violations.push(name);
          return dummy;
        },
      });
    } catch {}
  };
  trapStorage('localStorage');
  trapStorage('sessionStorage');
})();`;

export class AgentPreview {
  readonly view: WebContentsView;
  readonly ses: Session;
  readonly origin: string;

  private files: BuildFiles;
  private readonly allowHosts: readonly string[];
  private readonly hangTimeoutMs: number;
  private readonly onEvent?: (e: PreviewEvent) => void;
  private readonly buildId: string;
  private readonly normalMotion: boolean;
  private heartbeat?: NodeJS.Timeout;
  private disposed = false;

  constructor(opts: PreviewOptions) {
    if (!/^[a-z0-9-]{1,63}$/.test(opts.buildId)) {
      throw new Error(`bad buildId: ${opts.buildId}`);
    }
    this.buildId = opts.buildId;
    this.normalMotion = opts.normalMotion ?? false;
    this.allowHosts = opts.allowHosts ?? [];
    // CPU-limited Electron containers can spend several seconds in screenshot
    // encoding or accessibility checks. Keep the watchdog bounded on slow hosts.
    const minimum = Number(process.env.SANDBOX_MIN_HANG_MS);
    this.hangTimeoutMs = Math.max(opts.hangTimeoutMs ?? 5000,
      Number.isFinite(minimum) ? Math.min(12_000, minimum) : 0);
    this.onEvent = opts.onEvent;
    this.files = opts.files;
    this.origin = `${SCHEME}://${opts.buildId}`;

    this.ses = session.fromPartition(`agent-preview-${opts.buildId}`, { cache: false });
    this.lockDownSession();

    this.view = new WebContentsView({
      webPreferences: {
        session: this.ses,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: false,
        backgroundThrottling: false,
        offscreen: opts.offscreen ?? false,
      },
    });
    this.lockDownContents(this.view.webContents);
  }

  async init(): Promise<void> {
    await this.raceAlive(this.wc.loadURL("about:blank"), 15_000, "preview init");
    const dbg = this.wc.debugger;
    dbg.attach("1.3");
    dbg.on("message", (_e, method, params) => this.onCdp(method, params as Record<string, unknown>));
    dbg.on("detach", (_e, reason) => {
      if (!this.disposed) this.emit({ kind: "crash", reason: `debugger detached: ${reason}` });
    });
    await this.cdp("Runtime.enable");
    await this.cdp("Page.enable");
    await this.cdp("Page.addScriptToEvaluateOnNewDocument", { source: INIT_SCRIPT });
    await this.cdp("Accessibility.enable");
    if (!this.normalMotion) await this.cdp("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    this.startHeartbeat();
  }

  async load(entry = "/index.html", timeoutMs = 15_000): Promise<void> {
    await this.raceAlive(this.wc.loadURL(this.origin + entry), timeoutMs, "load");
    await this.raceAlive(this.settled(), timeoutMs, "settle");
  }

  async setViewport(v: Pick<ViewportSpec, "width" | "height" | "deviceScaleFactor" | "mobile">): Promise<void> {
    await this.cdp("Emulation.setDeviceMetricsOverride", {
      width: v.width,
      height: v.height,
      deviceScaleFactor: v.deviceScaleFactor ?? 1,
      mobile: v.mobile ?? false,
    });
    await this.settled();
  }

  async setEmulatedMedia(media: string, features?: readonly { readonly name: string; readonly value: string }[]): Promise<void> {
    await this.cdp("Emulation.setEmulatedMedia", {
      media,
      features: features ? [...features] : [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    await this.settled();
  }

  async screenshot(opts: { fullPage?: boolean; format?: "png" | "jpeg" | "webp"; quality?: number } = {}): Promise<Buffer> {
    const r = (await this.cdp("Page.captureScreenshot", {
      format: opts.format ?? "png",
      ...(opts.quality !== undefined ? { quality: opts.quality } : {}),
      captureBeyondViewport: opts.fullPage ?? false,
    })) as { data: string };
    return Buffer.from(r.data, "base64");
  }

  /** Bounded raster for the parent stream. CDP scales before encoding long documents. */
  async progressImage(): Promise<Buffer | undefined> {
    const { width, height } = await this.evaluate<{ width: number; height: number }>(
      "({width: innerWidth, height: Math.min(4800, Math.max(innerHeight, document.documentElement.scrollHeight))})",
    );
    for (const [scale, quality] of [[1, 84], [0.8, 69], [0.55, 54]] as const) {
      const r = await this.cdp("Page.captureScreenshot", {
        format: "jpeg", quality, captureBeyondViewport: true,
        clip: { x: 0, y: 0, width, height, scale },
      }) as { data: string };
      const bytes = Buffer.from(r.data, "base64");
      if (bytes.length && bytes.length <= 512 * 1024) return bytes;
    }
    return this.screenshot({ format: "jpeg", quality: 45 });
  }

  async dispatchKey(key: string): Promise<void> {
    const mapped = KEY_MAP[key] ?? {
      code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
      key,
      keyCode: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0,
      ...(key.length === 1 ? { text: key } : {}),
    };
    await this.cdp("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: mapped.key,
      code: mapped.code,
      windowsVirtualKeyCode: mapped.keyCode,
      nativeVirtualKeyCode: mapped.keyCode,
    });
    if (mapped.text) {
      await this.cdp("Input.dispatchKeyEvent", {
        type: "char",
        text: mapped.text,
        unmodifiedText: mapped.text,
        key: mapped.key,
        code: mapped.code,
      });
    }
    await this.cdp("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: mapped.key,
      code: mapped.code,
      windowsVirtualKeyCode: mapped.keyCode,
      nativeVirtualKeyCode: mapped.keyCode,
    });
  }

  async dispatchMouseClick(x: number, y: number): Promise<void> {
    await this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await this.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await this.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  }

  async dispatchHover(x: number, y: number): Promise<void> {
    await this.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  }

  async evaluate<T = unknown>(expression: string, timeoutMs = 5000): Promise<T> {
    const r = (await this.cdp("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
      timeout: timeoutMs,
    }).catch((e: unknown) => {
      throw new Error(`evaluate failed or timed out after ${timeoutMs} ms: ${e instanceof Error ? e.message : String(e)}`);
    })) as { exceptionDetails?: { exception?: { description?: string }; text: string }; result: { value: T } };
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    }
    return r.result.value;
  }

  async eventLoopAlive(windowMs = 350): Promise<boolean> {
    const read = () => this.evaluate<number>('typeof window.__sandboxTick === "number" ? window.__sandboxTick : -1', 2000);
    const a = await read();
    await new Promise((r) => setTimeout(r, windowMs));
    const b = await read();
    return b > a;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.heartbeat);
    if (!this.wc.isDestroyed()) {
      if (this.wc.debugger.isAttached()) this.wc.debugger.detach();
      this.wc.close();
    }
    this.ses.protocol.unhandle(SCHEME);
    await this.ses.clearStorageData().catch(() => {});
  }

  private get wc(): WebContents {
    return this.view.webContents;
  }

  private emit(e: PreviewEvent): void {
    this.onEvent?.(e);
  }

  private cdp(method: string, params?: object): Promise<unknown> {
    // Some CDP commands never settle when the renderer exits mid-command.
    // Include screenshot/input commands and awaited JS promises in the deadline.
    return this.raceAlive(this.wc.debugger.sendCommand(method, params), 25_000, method);
  }

  private raceAlive<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let finished = false;
      const finish = (err?: Error, val?: T) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (!this.wc.isDestroyed()) this.wc.removeListener("render-process-gone", onGone);
        if (err) reject(err);
        else resolve(val as T);
      };
      const onGone = (_e: unknown, d: { reason: string }) => finish(new Error(`renderer crash (${d.reason}) during ${what}`));
      const timer = setTimeout(() => finish(new Error(`${what} timed out after ${ms} ms`)), ms);
      this.wc.on("render-process-gone", onGone);
      p.then((v) => finish(undefined, v), (e: unknown) => finish(e instanceof Error ? e : new Error(String(e))));
    });
  }

  private async settled(): Promise<void> {
    await this.evaluate(
      `document.fonts.ready.then(() => new Promise(r => {
         let done = false; const f = () => { if (!done) { done = true; r(0); } };
         requestAnimationFrame(() => requestAnimationFrame(f)); setTimeout(f, 500);
       }))`,
      10_000,
    );
  }

  private lockDownSession(): void {
    const ses = this.ses;
    ses.protocol.handle(SCHEME, (req) => this.serve(req));
    ses.webRequest.onBeforeRequest(
      { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] },
      (details, cb) => {
        let host: string;
        try {
          host = new URL(details.url).hostname;
        } catch {
          host = "";
        }
        const ok = this.allowHosts.includes(host);
        if (!ok) this.emit({ kind: "network-blocked", url: details.url });
        cb({ cancel: !ok });
      },
    );
    ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    ses.setPermissionCheckHandler(() => false);
    ses.on("will-download", (e) => e.preventDefault());
  }

  private lockDownContents(wc: WebContents): void {
    wc.setWindowOpenHandler(({ url }) => {
      this.emit({ kind: "navigation-blocked", url });
      return { action: "deny" };
    });
    const stayInside = (e: Electron.Event & { url: string }) => {
      if (!e.url.startsWith(this.origin + "/")) {
        e.preventDefault();
        this.emit({ kind: "navigation-blocked", url: e.url });
      }
    };
    wc.on("will-navigate", stayInside);
    wc.on("will-redirect", stayInside);
    wc.on("will-prevent-unload", (e) => e.preventDefault());
    wc.on("console-message", (e) => {
      this.emit({ kind: "console", level: e.level, message: e.message, source: e.sourceId, line: e.lineNumber });
    });
    wc.on("render-process-gone", (_e, d) => {
      clearInterval(this.heartbeat);
      this.emit({ kind: "crash", reason: d.reason });
    });
  }

  private startHeartbeat(): void {
    let inFlight = false;
    let lastTick = -1;
    let lastProgress = Date.now();
    const kill = () => {
      if (this.disposed || this.wc.isDestroyed()) return;
      clearInterval(this.heartbeat);
      this.emit({ kind: "hang" });
      if (!this.wc.isDestroyed()) this.wc.forcefullyCrashRenderer();
    };
    this.heartbeat = setInterval(() => {
      if (inFlight || this.wc.isDestroyed()) return;
      inFlight = true;
      const noAnswer = setTimeout(kill, this.hangTimeoutMs);
      this.cdp("Runtime.evaluate", {
        expression: 'typeof window.__sandboxTick === "number" ? window.__sandboxTick : -1',
        returnByValue: true,
      })
        .then((raw) => {
          const r = raw as { result?: { value?: number } } | undefined;
          const tick = r?.result?.value ?? -1;
          if (tick !== lastTick || tick === -1) {
            lastTick = tick;
            lastProgress = Date.now();
          } else if (Date.now() - lastProgress > this.hangTimeoutMs) {
            kill();
          }
        })
        .catch(() => {})
        .finally(() => {
          clearTimeout(noAnswer);
          inFlight = false;
        });
    }, 500);
  }

  private onCdp(method: string, params: Record<string, unknown>): void {
    if (method === "Runtime.exceptionThrown") {
      const d = params.exceptionDetails as {
        exception?: { description?: string };
        text: string;
        url?: string;
        lineNumber?: number;
        stackTrace?: { callFrames?: { functionName?: string; url?: string; lineNumber?: number }[] };
      };
      this.emit({
        kind: "exception",
        text: d.exception?.description ?? d.text,
        ...(d.url ? { url: d.url } : {}),
        ...(d.lineNumber !== undefined ? { line: d.lineNumber } : {}),
        ...(d.stackTrace?.callFrames
          ? {
              stack: d.stackTrace.callFrames
                .map((f) => `${f.functionName || "<anon>"} ${f.url ?? ""}:${f.lineNumber ?? 0}`)
                .join("\n"),
            }
          : {}),
      });
    } else if (method === "Page.javascriptDialogOpening") {
      this.emit({ kind: "dialog", type: String(params.type ?? ""), message: String(params.message ?? "") });
      void this.cdp("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
    }
  }

  private serve(req: Request): Response {
    const url = new URL(req.url);
    if (url.host !== this.buildId) return new Response("forbidden", { status: 403 });
    let p = decodeURIComponent(url.pathname);
    if (p.endsWith("/")) p += "index.html";
    const body = this.files.get(p);
    if (body === undefined) return new Response("not found", { status: 404 });
    const ext = path.extname(p).toLowerCase();
    return new Response(body as BodyInit, {
      headers: {
        "content-type": MIME[ext] ?? "application/octet-stream",
        "cache-control": "no-store",
        "content-security-policy": [
          // Match the client's PAGE_PREVIEW_CSP for offline builds.
          "default-src 'none'",
          "script-src 'unsafe-inline'",
          "style-src 'unsafe-inline'",
          "img-src data: blob:",
          "font-src data:",
          this.allowHosts.length ? "connect-src " + this.allowHosts.map((h) => `https://${h}`).join(" ") : "connect-src 'none'",
          "frame-src 'none'",
          "object-src 'none'",
          "base-uri 'none'",
          "form-action 'none'",
          "frame-ancestors 'none'",
        ].join("; "),
      },
    });
  }
}
