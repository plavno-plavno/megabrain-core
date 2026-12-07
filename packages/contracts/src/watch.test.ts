import { describe, expect, it } from "vitest";
import { CreateWatchInput, WatchSpec } from "./watch.js";

const spec = {
  id: "watch/acme/abc123",
  owner: { tenant: "acme", userId: "user:42" },
  title: "Акция",
  target: { kind: "web", url: "https://shop.example.com/promo" },
  schedule: { interval: "1h", jitter: "5m" },
  condition: "Скидка",
  onMatch: { then: "stop" },
  exit: { expiresAt: "2026-12-31T23:59:59Z", maxConsecutiveErrors: 5 },
  budget: { maxLlmCalls: 50 },
  model: { provider: "deepseek", id: "deepseek-chat" },
};

describe("watches: Описание наблюдения", () => {
  it("полная спека web-наблюдения проходит схему", () => {
    expect(WatchSpec.parse(spec).target.kind).toBe("web");
    expect(WatchSpec.parse({ ...spec, onMatch: { then: { continueWithCooldown: "1d" }, channel: "whatsapp" } }).onMatch.channel).toBe("whatsapp");
  });

  it("watches: Цель вне этапа 1 — цель mcp не проходит схему", () => {
    expect(WatchSpec.safeParse({ ...spec, target: { kind: "mcp", connection: "erp", tool: "stock.get" } }).success).toBe(false);
  });

  it("без срока жизни, бюджета или условия выхода по ошибкам спека не принимается", () => {
    const { exit: _e, ...noExit } = spec;
    const { budget: _b, ...noBudget } = spec;
    expect(WatchSpec.safeParse(noExit).success).toBe(false);
    expect(WatchSpec.safeParse(noBudget).success).toBe(false);
    expect(WatchSpec.safeParse({ ...spec, exit: { expiresAt: spec.exit.expiresAt } }).success).toBe(false);
  });

  it("идентификатор наблюдения — watch/{tenant}/{id}", () => {
    expect(WatchSpec.safeParse({ ...spec, id: "harness/acme/user:42" }).success).toBe(false);
  });

  it("только http(s)-адреса", () => {
    expect(WatchSpec.safeParse({ ...spec, target: { kind: "web", url: "file:///etc/passwd" } }).success).toBe(false);
  });

  it("аргументы create_watch: интервал и срок необязательны, подставляются по умолчанию", () => {
    expect(CreateWatchInput.parse({ url: "https://x.example", condition: "y" })).toEqual({ url: "https://x.example", condition: "y" });
  });

  it("notifications: Модель подставляет чужой адрес — адрес и номер из аргументов create_watch отбрасываются, получатель берётся из профиля владельца", () => {
    const parsed = CreateWatchInput.parse({ url: "https://x.example", condition: "y", email: "evil@example.com", to: "+70000000000", recipient: "user:7" });
    expect(parsed).toEqual({ url: "https://x.example", condition: "y" });
  });
});
