type Stage = "send.queue" | "space.signal" | "personal.signal" | "space.echo" | "space.list" | "space.history" | "space.access" | "space.page" | "space.artifacts";

// Process-local only. No object, account, conversation, or message identifiers in logs.
export class LatencyWindow {
  private readonly samples = new Map<Stage, number[]>();
  private timer?: NodeJS.Timeout;
  constructor(private readonly report: (data: object) => void) {}

  record(stage: Stage, start: number, end = performance.now()) {
    const values = this.samples.get(stage) ?? [];
    values.push(Math.max(0, Math.round((end - start) * 10) / 10));
    this.samples.set(stage, values);
    if (!this.timer) this.timer = setTimeout(() => this.flush(), 60_000).unref();
    if (values.length >= 2048) this.flush();
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const [stage, values] of this.samples) {
      values.sort((a,b) => a - b);
      const n = values.length;
      this.report({stage, n, p50Ms: values[Math.ceil(n * .5) - 1], p95Ms: values[Math.ceil(n * .95) - 1], maxMs: values[n-1]});
    }
    this.samples.clear();
  }
}

export const latency = new LatencyWindow(data => console.info("gateway.latency", JSON.stringify(data)));
