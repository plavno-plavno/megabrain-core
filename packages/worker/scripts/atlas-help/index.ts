import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { BlobStore } from "@megabrain/activities";
import type { AgentSpec } from "@megabrain/contracts";

const name = "meridian-help";
const description = "Как пользоваться Meridian и Атласом. Обзор, интерфейс, роли, диалоги, пространства, файлы, контексты, Telegram, поручения, уведомления, установка и решение проблем.";
const routing = "Когда спрашивают, как пользоваться Meridian, что ты умеешь в приложении, зачем нужна функция, где её найти или почему она недоступна, сначала загрузи meridian-help через skill.load, если справки ещё нет в диалоге. В режиме справки только объясняй, не обращайся к данным и не выполняй действия из примеров. Для обычных рабочих задач не загружай справку.";

// Content-addressed objects let old versions keep their instructions and guide on rollback.
export async function atlasHelp(
  blobs: Pick<BlobStore, "putText">,
  instructions: string,
  skills: AgentSpec["skills"] = [],
) {
  const guide = readFileSync(new URL("./meridian-help.md", import.meta.url), "utf8").trim();
  if (!instructions.trim() || !guide) throw new Error("Atlas instructions and guide must not be empty");
  const store = async (file: string, text: string) => {
    const digest = createHash("sha256").update(text).digest("hex");
    const ref = `blob://specs/harness/${digest}/${file}.md`;
    await blobs.putText(ref, text);
    return ref;
  };
  const body = instructions.includes(routing) ? instructions : instructions.trimEnd() + "\n" + routing;
  return {
    instructions: await store("instructions", body),
    skills: [...skills.filter((s) => s.name !== name), { name, description, ref: await store(name, guide) }],
  };
}
