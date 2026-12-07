import { describe, expect, it } from "vitest";
import {
  AGENT_EVENT_SCHEMA_VERSION,
  AGENT_EVENTS_TOPIC,
  AgentEvent,
  agentEventId,
} from "./agent-events.js";

const baseRun = {
  schema: AGENT_EVENT_SCHEMA_VERSION,
  id: "harness/acme/user:42#1",
  time: "2026-12-07T10:00:00.000Z",
  tenant: "acme",
  user: "user:42",
  agent: { id: "supplier-monitor", version: 7 },
  runId: "run-1",
};

const baseWatch = {
  schema: AGENT_EVENT_SCHEMA_VERSION,
  id: "harness/acme/user:42#1",
  time: "2026-12-07T10:00:00.000Z",
  tenant: "acme",
  user: "user:42",
  agent: { id: "supplier-monitor", version: 7 },
  watchId: "watch-1",
};

describe("agent-events: Запуск агента", () => {
  it("run.started: валидное событие парсится", () => {
    const res = AgentEvent.safeParse({ type: "run.started", ...baseRun });
    expect(res.success).toBe(true);
  });

  it("run.completed: валидное событие парсится", () => {
    const res = AgentEvent.safeParse({
      type: "run.completed",
      ...baseRun,
      status: "completed",
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      durationMs: 1500,
    });
    expect(res.success).toBe(true);
  });

  it("run.completed: статус 'weird' не парсится", () => {
    const res = AgentEvent.safeParse({
      type: "run.completed",
      ...baseRun,
      status: "weird",
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      durationMs: 1500,
    });
    expect(res.success).toBe(false);
  });
});

describe("agent-events: Событие завершения хода", () => {
  it("turn.completed: валидное событие парсится", () => {
    const res = AgentEvent.safeParse({
      type: "turn.completed",
      ...baseRun,
      turn: 1,
      steps: 3,
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    });
    expect(res.success).toBe(true);
  });

  it("turn.completed: без usage не парсится", () => {
    const { usage, ...rest } = {
      type: "turn.completed",
      ...baseRun,
      turn: 1,
      steps: 3,
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    };
    const res = AgentEvent.safeParse(rest);
    expect(res.success).toBe(false);
  });

  it("turn.completed: без tenant не парсится", () => {
    const { tenant, ...rest } = {
      type: "turn.completed",
      ...baseRun,
      turn: 1,
      steps: 3,
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    };
    const res = AgentEvent.safeParse(rest);
    expect(res.success).toBe(false);
  });
});

describe("agent-events: Вызов инструмента с согласованием", () => {
  it("approval.requested: policy 'always' парсится", () => {
    const res = AgentEvent.safeParse({
      type: "approval.requested",
      ...baseRun,
      requestId: "req-1",
      tool: "web.fetch@1",
      policy: "always",
    });
    expect(res.success).toBe(true);
  });

  it("approval.decided: decision 'approved', decidedBy 'user' парсится", () => {
    const res = AgentEvent.safeParse({
      type: "approval.decided",
      ...baseRun,
      requestId: "req-1",
      tool: "web.fetch@1",
      decision: "approved",
      decidedBy: "user",
    });
    expect(res.success).toBe(true);
  });

  it("tool.called: outcome 'ok' парсится", () => {
    const res = AgentEvent.safeParse({
      type: "tool.called",
      ...baseRun,
      toolCallId: "call-1",
      tool: "web.fetch@1",
      outcome: "ok",
      durationMs: 100,
    });
    expect(res.success).toBe(true);
  });
});

describe("agent-events: Срабатывание наблюдения", () => {
  it("watch.created: валидное событие парсится", () => {
    const res = AgentEvent.safeParse({
      type: "watch.created",
      ...baseWatch,
      expiresAt: "2026-12-08T10:00:00.000Z",
    });
    expect(res.success).toBe(true);
  });

  it("watch.fired: check 3 парсится", () => {
    const res = AgentEvent.safeParse({
      type: "watch.fired",
      ...baseWatch,
      check: 3,
    });
    expect(res.success).toBe(true);
  });

  it("watch.completed: reason 'fired' парсится", () => {
    const res = AgentEvent.safeParse({
      type: "watch.completed",
      ...baseWatch,
      reason: "fired",
      checks: 3,
    });
    expect(res.success).toBe(true);
  });

  it("watch.completed: reason 'other' не парсится", () => {
    const res = AgentEvent.safeParse({
      type: "watch.completed",
      ...baseWatch,
      reason: "other",
      checks: 3,
    });
    expect(res.success).toBe(false);
  });
});

describe("agent-events: Вызов инструмента с документом", () => {
  const validToolCalled = {
    type: "tool.called",
    ...baseRun,
    toolCallId: "call-1",
    tool: "web.fetch@1",
    outcome: "ok",
    durationMs: 100,
  };

  it.each(["args", "text", "content", "result", "secret"])(
    "tool.called: поле '%s' делает safeParse неудачным",
    (field) => {
      const res = AgentEvent.safeParse({ ...validToolCalled, [field]: "data" });
      expect(res.success).toBe(false);
    }
  );
});

describe("agent-events: Поток токенов", () => {
  it("assistant.delta: нет такого типа события, safeParse не проходит", () => {
    const res = AgentEvent.safeParse({
      type: "assistant.delta",
      ...baseRun,
      text: "x",
    });
    expect(res.success).toBe(false);
  });
});

describe("agent-events: Повтор публикации", () => {
  it("agentEventId('harness/acme/user:42', 7) === 'harness/acme/user:42#7'", () => {
    expect(agentEventId("harness/acme/user:42", 7)).toBe("harness/acme/user:42#7");
  });

  it("повторный вызов даёт тот же id", () => {
    const first = agentEventId("harness/acme/user:42", 7);
    const second = agentEventId("harness/acme/user:42", 7);
    expect(first).toBe(second);
  });

  it("разный seq даёт разный id", () => {
    const a = agentEventId("harness/acme/user:42", 7);
    const b = agentEventId("harness/acme/user:42", 8);
    expect(a).not.toBe(b);
  });
});

describe("agent-events: Общие требования", () => {
  it("AGENT_EVENTS_TOPIC === 'mb.agent.events'", () => {
    expect(AGENT_EVENTS_TOPIC).toBe("mb.agent.events");
  });

  it("schema 2: любое событие не парсится", () => {
    const res = AgentEvent.safeParse({
      type: "run.started",
      ...baseRun,
      schema: 2,
    });
    expect(res.success).toBe(false);
  });
});
