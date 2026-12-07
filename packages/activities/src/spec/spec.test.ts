import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startStub, type RunningStub } from "@megabrain/cortex-stub";
import { CortexClient } from "@megabrain/auth";
import { SpecRepository, SpecUnavailableError } from "./repository.js";
import { buildAgentContext, InstructionsUnavailableError, LOAD_SKILL_TOOL, loadSkill } from "./context.js";
import { blobKey, MemoryBlobStore } from "../blob/store.js";

describe("agent-spec: Загрузка по версии", () => {
  let stub: RunningStub;

  beforeAll(async () => {
    stub = await startStub();
  });

  afterAll(async () => {
    await stub.close();
  });

  it("repo.get('supplier-monitor', 7) возвращает спеку с id и версией", async () => {
    const cortex = new CortexClient(stub.clientOptions);
    const repo = new SpecRepository(cortex);
    const spec = await repo.get("supplier-monitor", 7);
    expect(spec.id).toBe("supplier-monitor");
    expect(spec.version).toBe(7);
  });
});

describe("agent-spec: Версия не найдена", () => {
  let stub: RunningStub;

  beforeAll(async () => {
    stub = await startStub();
  });

  afterAll(async () => {
    await stub.close();
  });

  it("repo.get('supplier-monitor', 999) отклоняется как not_found", async () => {
    const cortex = new CortexClient(stub.clientOptions);
    const repo = new SpecRepository(cortex);
    try {
      await repo.get("supplier-monitor", 999);
      throw new Error("expected rejection");
    } catch (e) {
      expect(e).toBeInstanceOf(SpecUnavailableError);
      expect((e as SpecUnavailableError).reason).toBe("not_found");
    }
  });

  it("repo.getForStart('stopped-agent', 1) отклоняется как agent_stopped", async () => {
    const cortex = new CortexClient(stub.clientOptions);
    const repo = new SpecRepository(cortex);
    try {
      await repo.getForStart("stopped-agent", 1);
      throw new Error("expected rejection");
    } catch (e) {
      expect(e).toBeInstanceOf(SpecUnavailableError);
      expect((e as SpecUnavailableError).reason).toBe("agent_stopped");
    }
  });
});

describe("agent-spec: Cortex недоступен, версия в кэше", () => {
  let stub: RunningStub;

  beforeAll(async () => {
    stub = await startStub();
  });

  afterAll(async () => {
    await stub.close();
  });

  it("кэшированная версия доступна после close(), некэшированная и старт — нет", async () => {
    const cortex = new CortexClient({ ...stub.clientOptions, timeoutMs: 500 });
    const repo = new SpecRepository(cortex);
    await repo.get("supplier-monitor", 7);
    await stub.close();

    const cached = await repo.get("supplier-monitor", 7);
    expect(cached.id).toBe("supplier-monitor");
    expect(cached.version).toBe(7);

    try {
      await repo.get("supplier-monitor", 8);
      throw new Error("expected rejection");
    } catch (e) {
      expect(e).toBeInstanceOf(SpecUnavailableError);
      expect((e as SpecUnavailableError).reason).toBe("cortex_unavailable");
    }

    try {
      await repo.getForStart("supplier-monitor", 7);
      throw new Error("expected rejection");
    } catch (e) {
      expect(e).toBeInstanceOf(SpecUnavailableError);
      expect((e as SpecUnavailableError).reason).toBe("cortex_unavailable");
    }
  });
});

describe("agent-spec: Индекс скиллов в контексте", () => {
  let stub: RunningStub;

  beforeAll(async () => {
    stub = await startStub();
  });

  afterAll(async () => {
    await stub.close();
  });

  it("buildAgentContext включает инструкции и индекс скиллов без их текста", async () => {
    const cortex = new CortexClient(stub.clientOptions);
    const repo = new SpecRepository(cortex);
    const baseSpec = await repo.get("supplier-monitor", 7);

    const blobs = new MemoryBlobStore();
    await blobs.putText(baseSpec.instructions, "Ты агент поставщиков.");
    await blobs.putText("blob://skills/price.md", "ПОЛНЫЙ ТЕКСТ СКИЛЛА");

    const spec = {
      ...baseSpec,
      skills: [
        { name: "price-analysis", description: "Как сравнивать прайсы", ref: "blob://skills/price.md" },
      ],
    };

    const ctx = await buildAgentContext(spec, blobs);
    expect(ctx.system).toContain("Ты агент поставщиков.");
    expect(ctx.system).toContain("price-analysis");
    expect(ctx.system).toContain("Как сравнивать прайсы");
    expect(ctx.system).toContain(LOAD_SKILL_TOOL);
    expect(ctx.system).not.toContain("ПОЛНЫЙ ТЕКСТ СКИЛЛА");
    expect(ctx.skills).toEqual([{ name: "price-analysis", description: "Как сравнивать прайсы" }]);
  });
});

describe("agent-spec: Модель запрашивает скилл", () => {
  let stub: RunningStub;

  beforeAll(async () => {
    stub = await startStub();
  });

  afterAll(async () => {
    await stub.close();
  });

  it("loadSkill возвращает текст скилла или undefined для неизвестного", async () => {
    const cortex = new CortexClient(stub.clientOptions);
    const repo = new SpecRepository(cortex);
    const baseSpec = await repo.get("supplier-monitor", 7);

    const blobs = new MemoryBlobStore();
    await blobs.putText("blob://skills/price.md", "ПОЛНЫЙ ТЕКСТ СКИЛЛА");

    const spec = {
      ...baseSpec,
      skills: [
        { name: "price-analysis", description: "Как сравнивать прайсы", ref: "blob://skills/price.md" },
      ],
    };

    const text = await loadSkill(spec, "price-analysis", blobs);
    expect(text).toBe("ПОЛНЫЙ ТЕКСТ СКИЛЛА");

    const missing = await loadSkill(spec, "unknown", blobs);
    expect(missing).toBeUndefined();
  });
});

describe("agent-spec: Ссылка на инструкции недоступна", () => {
  let stub: RunningStub;

  beforeAll(async () => {
    stub = await startStub();
  });

  afterAll(async () => {
    await stub.close();
  });

  it("buildAgentContext отклоняется как InstructionsUnavailableError со ссылкой", async () => {
    const cortex = new CortexClient(stub.clientOptions);
    const repo = new SpecRepository(cortex);
    const spec = await repo.get("supplier-monitor", 7);

    const blobs = new MemoryBlobStore();
    try {
      await buildAgentContext(spec, blobs);
      throw new Error("expected rejection");
    } catch (e) {
      expect(e).toBeInstanceOf(InstructionsUnavailableError);
      expect((e as InstructionsUnavailableError).ref).toBe(spec.instructions);
      expect((e as InstructionsUnavailableError).message).toContain(spec.instructions);
    }
  });
});

describe("agent-spec: Ключ объекта по ссылке", () => {
  it("blobKey извлекает ключ из blob-ссылки и бросает исключение для другой схемы", () => {
    expect(blobKey("blob://a/b.md")).toBe("a/b.md");
    expect(() => blobKey("https://x")).toThrow();
  });
});
