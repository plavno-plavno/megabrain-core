/* global process, console */
/**
 * Тестовый воркер подготовки пользователя для интеграционных тестов megabrain-cortex (cortex, задачи 8.1–8.4).
 * Исполняет настоящий `provisionUserWorkflow` из `@megabrain/workflows`; activity — заглушки, состояние
 * пишутся в файл, чтобы тест cortex проверял пространства, квоты и harness'ы. В cortex нет `@temporalio/worker`.
 *
 * Окружение: TEMPORAL_ADDRESS, TEMPORAL_NAMESPACE, STATE_FILE, PROVISION_TASK_QUEUE (по умолчанию `harness`).
 * Поведение задаётся пользователем: `space-flaky` — первые две попытки создания пространства падают,
 * `space-broken` — создание пространства падает всегда (без повторов).
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { NativeConnection, Worker } from "@temporalio/worker";
import { ApplicationFailure } from "@temporalio/common";
import { workflowsPath } from "@megabrain/workflows";

const env = process.env;
const file = env.STATE_FILE;
const load = () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { spaces: {}, harnesses: {}, attempts: {} });
const save = (s) => writeFileSync(file, JSON.stringify(s));
const mode = (userId) => (load().modes ?? {})[userId];

const activities = {
  async createUserSpace({ tenant, userId, quotas }) {
    const s = load();
    const key = `${tenant}/${userId}`;
    s.attempts[key] = (s.attempts[key] ?? 0) + 1;
    save(s);
    if (mode(userId) === "space-broken") throw ApplicationFailure.nonRetryable("space service rejected the request", "SpaceError");
    if (mode(userId) === "space-flaky" && s.attempts[key] <= 2) throw new Error("space service is unavailable");
    const created = !s.spaces[key];
    s.spaces[key] = { quotaBytes: quotas?.spaceBytes ?? null, count: (s.spaces[key]?.count ?? 0) + (created ? 1 : 0) };
    save(s);
    return { created };
  },
  async startHarness({ tenant, userId }) {
    const s = load();
    const workflowId = `harness/${tenant}/${userId}`;
    const started = !s.harnesses[workflowId];
    s.harnesses[workflowId] = (s.harnesses[workflowId] ?? 0) + (started ? 1 : 0);
    save(s);
    return { workflowId, started };
  },
};

const connection = await NativeConnection.connect({ address: env.TEMPORAL_ADDRESS ?? "127.0.0.1:7233" });
const namespace = env.TEMPORAL_NAMESPACE;
const workers = await Promise.all([
  Worker.create({ connection, namespace, taskQueue: env.PROVISION_TASK_QUEUE ?? "harness", workflowsPath }),
  Worker.create({ connection, namespace, taskQueue: "tools-system", activities }),
]);
process.on("SIGTERM", () => workers.forEach((w) => w.shutdown()));
console.log("provision-test-worker ready");
await Promise.all(workers.map((w) => w.run()));
await connection.close();
