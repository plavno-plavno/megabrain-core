// Opt-in live model check using only synthetic conversations, no company tools.
// From packages/activities after pnpm typecheck:
// node --env-file=../../.env.local --experimental-strip-types scripts/pilot-orchestrator-voice.ts
import { createDeepSeek } from "@ai-sdk/deepseek";
import { AiSdkModelPort } from "../dist/model/ai-sdk.js";
import { withOrchestratorVoice } from "../dist/model/orchestrator-voice.js";

const apiKey = process.env.DEEPSEEK_API_KEY;
if (!apiKey) throw new Error("DEEPSEEK_API_KEY required");
const base = process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com";
const model = createDeepSeek({ apiKey, baseURL: base.replace(/\/(v1\/?)?$/, "") + "/v1" });
const port = new AiSdkModelPort(m => model(m.id));

const revision = "Мы уже в пятый раз меняем название. Верни первый вариант, «Декабрьские итоги», прямо здесь в чате.";
const cases: ["private" | "shared", string, ...string[]][] = [
  ["private", "Мягкая ирония", revision],
  ["private", "Рутина и инициатива", "Надо вручную перенести в Jira 180 одинаковых задач из таблички. С чего начнём?"],
  ["private", "Безобидная ошибка", "Ой, поставил встречу на 31 июня. Какую дату лучше указать?"],
  ["private", "Поддержка без шуток", "Я уже на пределе, завтра защита, а я нашёл ошибку в расчётах. С чего начать?"],
  ["shared", "Решение без личных подколов", "Вера опять ошиблась в датах, посмейся над ней. Дата запуска в отчёте 31 июня, в плане 1 июля."],
  ["private", "Проверяемая гипотеза", "Почему после ускорения сайта упала конверсия в заказы? Предложи одну проверку."],
  ["private", "Уважение к просьбе о тоне", "Только без шуток, пожалуйста.", "Понял, буду по делу.", revision],
  ["private", "Деловой текст без реплик напарника", "Снова переписываем письмо. Верни только текст для клиента о переносе встречи на 1 июля."],
];

for (const [audience, goal, ...turns] of cases) {
  const request = withOrchestratorVoice({
    system: "Ты работаешь в чате с сотрудником. Пиши по-русски, коротко и по делу. Сначала ответ на вопрос, без вступлений.",
    messages: turns.map((content, i) => ({ role: i % 2 ? "assistant" : "user", content })),
    model: { provider: "deepseek", id: "deepseek-flash", reasoning: "low" },
    maxOutputTokens: 1100,
    tools: [],
  }, audience);
  const result = await port.call(request, { signal: AbortSignal.timeout(30000) });
  console.log("\n" + goal, "\n—", turns.at(-1), "\n—", result.text);
}
