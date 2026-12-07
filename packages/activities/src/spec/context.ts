import type { AgentSpec } from "@megabrain/contracts";
import { BlobNotFoundError, type BlobStore } from "../blob/store.js";

/** Не удалось загрузить инструкции по ссылке: запуск не стартует, ошибка называет ссылку. */
export class InstructionsUnavailableError extends Error {
  constructor(readonly ref: string) {
    super(`agent instructions are unavailable: ${ref}`);
    this.name = "InstructionsUnavailableError";
  }
}

export interface SkillIndexEntry {
  readonly name: string;
  readonly description: string;
}

export interface AgentContext {
  /** Системная подсказка: инструкции агента и индекс скиллов (без их текста). */
  readonly system: string;
  readonly skills: readonly SkillIndexEntry[];
}

/** Имя системного инструмента загрузки скилла. */
export const LOAD_SKILL_TOOL = "skill.load";

/**
 * Собирает контекст агента (спека `agent-spec`, «Инструкции и скиллы вне спеки»): инструкции загружаются
 * по ссылке целиком, а скиллы попадают в контекст только индексом — имя и описание.
 */
export async function buildAgentContext(spec: AgentSpec, blobs: BlobStore): Promise<AgentContext> {
  let instructions: string;
  try {
    instructions = await blobs.getText(spec.instructions);
  } catch (e) {
    if (e instanceof BlobNotFoundError) throw new InstructionsUnavailableError(spec.instructions);
    throw new InstructionsUnavailableError(spec.instructions);
  }
  const skills = spec.skills.map((s) => ({ name: s.name, description: s.description }));
  const index = skills.length
    ? `\n\n## Скиллы\nПолный текст скилла загружается инструментом \`${LOAD_SKILL_TOOL}\` по имени.\n` +
      skills.map((s) => `- ${s.name}: ${s.description}`).join("\n")
    : "";
  return { system: instructions + index, skills };
}

/** Текст скилла по запросу модели; `undefined`, если такого скилла в спеке нет. */
export async function loadSkill(spec: AgentSpec, name: string, blobs: BlobStore): Promise<string | undefined> {
  const skill = spec.skills.find((s) => s.name === name);
  if (!skill) return undefined;
  return blobs.getText(skill.ref);
}
