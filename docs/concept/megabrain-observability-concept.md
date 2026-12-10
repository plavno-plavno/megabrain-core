# megabrain Observability — Concept for Per-User Agent Traces, Run Logs & Audit

**What it is:** durable metadata-only observability of agent runs, tool calls, approvals, watches, token usage, and admin audit across users, departments, agents, and Spaces in the Cortex Admin Console.
**Components affected:** `megabrain-core`, `megabrain-cortex`
**Status:** draft v0.1, 2026-12-10
**Related documents:** `megabrain2-concept.md` (§9, §11.9), `megabrain-cortex-concept.md` (§4, §9.2, §10–12), `megabrain-agent-builder-concept.md` (§6, §8, §10), `megabrain-spaces-concept.md` (§8)

> Schemas, SQL read-models, and Admin Console wireframes below are grounded in the existing `mb.agent.events` relay (`megabrain-core`) and `audit_record` / `run_grant` / `admin/` modules (`megabrain-cortex`).
> Anchor scenario — **"Investigating Elena's Q4 Launch Runs & Stopping a Stuck Farm Task"** (§3).

---

## 1. Role & Scope

Today `megabrain-core` already emits strict metadata-only lifecycle events (`mb.agent.events`) to Redpanda via `agent-events-relay.ts`, and `megabrain-cortex` stores capability grants (`run_grant`) and control-plane admin logs (`audit_record`). However:

- **Nothing consumes `mb.agent.events`:** Cortex has no Kafka consumer, no run/trace projection tables, and no per-user or per-agent run UI.
- **Temporal cannot be the history store:** The stand Temporal namespace retention is 7 days (`infra/stand/scripts/temporal-init.sh`), `Continue-As-New` rotates long-lived `HarnessWorkflow` and `WatchWorkflow` histories, and `SA_STATUS` is set once at start without `upsertSearchAttributes`.
- **Existing audit API has no UI:** `GET /v1/audit` (`admin:audit:read`) exists in Cortex, yet `admin/components/console.tsx` has no Audit, Activity, Runs, or Usage screens, and `unit-head` has unscoped `admin:users:read`.

| Included | Explicitly Excluded |
|---|---|
| Metadata-only run lineage (`parentRunId`), turns, steps, tool names/outcomes/latencies, approval policies/decisions, token/model usage, watch checks | Dialog transcripts, user prompts, assistant replies, tool arguments, Space file contents, and draft agent texts in Tier-1 views |
| Live running workflow status & audited operator cancellation via Temporal | Replacing client-side local `oplog.ts` or exposing raw user machine paths |
| Row-scoped `unit-head` visibility via `Department.ancestors` | OpenTelemetry / Prometheus infrastructure metrics (separate infra ops concern) |
| Metadata-only Space summary (`usedBytes`, counts) for User Cards & Spaces | Unlogged admin browsing of private Space files (break-glass is Phase 3) |

---

## 2. Principles & Two-Tier Privacy Model

1. **Metadata-Only by Default (Tier 1).** Every trace and usage screen in Cortex Admin Console answers *who ran what, when, with which agent/version/tools, what was approved or denied, how long it took, and how many tokens it cost* — without ever storing or displaying prompts, replies, tool inputs/outputs, file contents, or secrets (`megabrain2-concept.md` §9.4, `megabrain-agent-builder-concept.md` §7).
2. **Owner & Break-Glass Separation (Tier 2).** Full conversation text and tool arguments stay in the user's own client (or the author's own Builder dry-run). Any future enterprise legal-hold / break-glass inspection requires a separate dedicated permission, mandatory `reason`, and an immutable audit entry.
3. **Projection for History, Temporal for Live Control.** Historical run lists, timelines, and usage rollups read from Postgres projections fed idempotently by `mb.agent.events` (outliving Temporal's 7-day retention). Live running checks and "Stop run" actions use Cortex's `@temporalio/client`.
4. **Org-Tree Isolation.** A Department Head (`unit-head`) sees metadata traces and token usage **only** for users whose `departmentId` falls inside the manager's `Department.ancestors` subtree.
5. **Non-Blocking Emission.** Event emission piggybacks on workflow `publishStream` → Redis outbox (`mb:agent-events:outbox`) → Redpanda (`mb.agent.events`). Outages in Redpanda or Cortex never stall agent turns.

| Role | What They See in Cortex Admin UI (`admin/`) | Scope & Restrictions |
|---|---|---|
| **`client-admin`** | Users → Runs/Usage/Watches/Space Summary, Global Activity, Runs/Traces, Audit, Spaces | Full tenant, **metadata-only**; can cancel running workflows (audited). |
| **`security-officer`** | Same Tier-1 metadata traces + full Audit Log + Access Review | Full tenant, **metadata-only**; cannot edit agents; can emergency-stop users/agents/runs. |
| **`unit-head`** | Users → Runs/Usage/Watches for subordinates | **Strictly row-scoped** to `Department.ancestors` subtree; metadata-only. |
| **`agent-author`** | Agent Builder → Run Journal & Run Metadata Trace for agents they can read/edit | Metadata-only for production runs by other employees; full dry-run output for their own tests only. |
| **`employee`** | No Admin Console access (`admin: []`) | Sees full own dialogs/artifacts in `megabrain-client` only. |

---

## 3. Anchor Scenario: "Investigating Elena's Q4 Launch Runs & Stopping a Stuck Task"

1. **Department Head** opens **Users → Elena** in Cortex Admin Console and switches to the **Activity & Usage** tab. Because Elena is in the Department Head's `Department.ancestors` subtree, they see her 7-day token usage by model (`deepseek-chat`), 12 runs, and 1 active `farm` run (`@order-desk`) currently waiting on `approval`.
2. **Security Officer** notices an `outcome: "denied"` spike on Elena's card, clicks into `run_812` (**Metadata Trace "Ход"**), and sees the ordered timeline:
   - `run.started` (`kind: "space_thread"`, `spaceId: "spc_01jf..."`, `agent: sales-report@v3`, `model: deepseek/deepseek-chat`)
   - `tool.called` (`mcp:sales/orders`, `ok`, `420ms`)
   - `tool.called` (`mcp:erp/create_order`, `denied`, `12ms`, `errorCode: "permission_denied"`)
   - `turn.completed` (`steps: 3`, `1,840 tokens`)
   No prompt text, customer names, or file contents appear anywhere on screen.
3. **Client Admin** opens **Activity → Running**, filters to `status = running`, sees a runaway child farm run (`run_905`, `parentRunId: harness/acme/user:12`), clicks **Stop Run**, enters reason `"Runaway retry loop"`, and Cortex sends Temporal `cancelSignal` + writes an `audit_record` entry visible in **Audit Log**.

---

## 4. Event & Telemetry Contract Extensions (`megabrain-core`)

### 4.1 Additive `AgentEvent` Extensions (`packages/contracts/src/agent-events.ts`)

Extend `AgentEvent` (`schema: 1` backward-compatible optional fields, keeping `.strict()` with zero content/argument fields):

| Event Type(s) | New Optional Field | Purpose |
|---|---|---|
| `base` (`all`) | `kind?: "harness" \| "farm" \| "space_thread"` | Distinguish personal harness vs farm vs Space thread runs |
| `base` (`all`) | `spaceId?: string`, `threadId?: string`, `conversationId?: string` | Group traces by collaborative Space, thread, or personal conversation |
| `run.started`, `turn.completed`, `run.completed` | `model?: { provider: string; id: string }` | Per-model cost & token attribution |
| `tool.called` | `errorCode?: string`, `artifactPath?: string` | Metadata-only failure reason (`timeout`, `tool_unavailable`, `denied`) and produced Space artifact path (no contents) |
| `approval.decided` | `decidedByUserId?: string` | Identify who approved/rejected in Space/role approvals |
| `run.completed` | `reason?: string` | Short metadata reason (`cancelled_by_admin`, `run_revoked`, `max_steps`) |

Also unify `agentEventId()` in `packages/contracts/src/agent-events.ts` with the `${workflowId}@${runId}#${seq}` format already emitted by `agent-workflow.ts` and `watch-workflow.ts`.

### 4.2 Workflow Emission & Temporal Visibility Fixes (`packages/workflows/`, `packages/activities/`)

1. **`classify()` (`auto` approval) accounting (`agent-workflow.ts`):** Emit `approval.decided` (`decidedBy: "auto"`, `decision: "approved" | "rejected"`) and fold classifier token usage into `turn.completed` / `run.completed` totals.
2. **`tool_unavailable` logging (`agent-workflow.ts`):** When `toolActivity` returns `undefined`, emit `tool.called` (`outcome: "failed"`, `errorCode: "tool_unavailable"`).
3. **Farm `turn.completed` flushing:** Emit `turn.completed` immediately on every turn (or alongside `task.update`) so long multi-turn farm runs stream live progress into Cortex projections.
4. **Live Search Attributes (`SA_STATUS`, `SA_AGENT`, `SA_SPACE`):**
   - Call `upsertSearchAttributes({ [SA_STATUS]: [status] })` on state transitions (`running`, `idle`, `waiting_approval`, `paused`, `completed`, `failed`, `cancelled`).
   - Set `SA_AGENT = "watch"` on `WatchWorkflow` starts (`packages/activities/src/watch/tools.ts`).
   - Add `SA_SPACE` keyword search attribute (`infra/stand/scripts/temporal-init.sh`) for Space-scoped runs.

### 4.3 Metadata-Only Space Summary (`packages/space/`)

Add a technical-token endpoint on `@megabrain/space`:
- `GET /v1/internal/spaces/{tenant}/{spaceId}/summary` → `{ spaceId, usedBytes, maxBytes, fileCount, artifactCount, activeGrantCount }`.
- Returns **only aggregate numbers**, zero filenames or file contents, allowing Cortex User Cards and Space Cards to display quota usage without violating Space RLS privacy.

---

## 5. Cortex Event Ingestion & Read-Model Projections (`megabrain-cortex`)

### 5.1 Redpanda Consumer (`ObservabilityConsumer`)

Mirroring `OutboxPublisher` (`src/modules/outbox/outbox.publisher.ts`), add a `kafkajs` consumer group (`cortex-observability`) reading `mb.agent.events`:

```
  megabrain-core                Redpanda                  megabrain-cortex (Postgres)
  agentWorkflow ──outbox──▶ mb.agent.events ──consumer──▶ agent_run (upsert by run_id)
                                                      ├──▶ agent_run_event (dedupe by event.id)
                                                      ├──▶ agent_watch (upsert by watch_id)
                                                      └──▶ usage_daily (atomic increment)
```

### 5.2 Postgres Read-Model Schema

| Table | Primary Key / Unique | Key Columns |
|---|---|---|
| **`agent_run`** | `run_id` (PK) | `tenant`, `user_id`, `department_id`, `agent_id`, `agent_version`, `kind`, `parent_run_id`, `space_id`, `thread_id`, `conversation_id`, `model_provider`, `model_id`, `status`, `error_code`, `steps`, `input_tokens`, `output_tokens`, `total_tokens`, `duration_ms`, `started_at`, `completed_at` |
| **`agent_run_event`** | `event_id` (PK, dedupe) | `run_id`, `seq`, `type`, `at`, `tool`, `tool_call_id`, `outcome`, `error_code`, `duration_ms`, `request_id`, `policy`, `decision`, `decided_by`, `decided_by_user_id`, `turn`, `steps`, `usage_json`, `artifact_path` |
| **`agent_watch`** | `watch_id` (PK) | `tenant`, `user_id`, `department_id`, `status`, `checks`, `reason`, `expires_at`, `created_at`, `completed_at` |
| **`usage_daily`** | `(day, tenant, user_id, agent_id, model_id, space_id)` | `department_id`, `runs_count`, `turns_count`, `tool_calls_count`, `denied_count`, `input_tokens`, `output_tokens`, `total_tokens` |

- On `run.started`, join `user` to snapshot `department_id` and enrich with `run_grant` (`RunGrant`) if present.
- All writes run inside an idempotent transaction checking `event_id` before updating counters on `agent_run` / `usage_daily` so at-least-once Redpanda redelivery never double-counts tokens.

### 5.3 Shared `TemporalModule` for Live Status & Cancellation

Extract the lazy Temporal `@temporalio/client` setup out of `ProvisioningService` (`src/modules/provisioning/provisioning.service.ts`) into a shared `TemporalModule` (`src/modules/temporal/`):
- Query live running workflows by `tenant`, `owner`, `agent`, `space` (`ExecutionStatus = 'Running'`) to reconcile crashes or stalled runs not yet closed in `agent_run`.
- `cancelRun(runId, actor, reason)` sends `cancelSignal` to the Temporal workflow and appends an `audit_record` entry (`action: 'run.cancelled'`).

---

## 6. Admin APIs & RBAC Scoping (`megabrain-cortex`)

### 6.1 Endpoints

| Method & Path | Permission | Purpose |
|---|---|---|
| `GET /v1/admin/users/:id/runs` | `admin:users:read` + subtree check | Paginated runs for a user (`status`, `agentId`, `kind`, `spaceId`, `from`, `to`) |
| `GET /v1/admin/users/:id/usage` | `admin:users:read` + subtree check | Daily & per-agent/model token rollups for a user |
| `GET /v1/admin/users/:id/watches` | `admin:users:read` + subtree check | Active and recent watches for a user |
| `GET /v1/admin/users/:id/space-summary` | `admin:users:read` + subtree check | Proxies metadata-only Space summary from `@megabrain/space` |
| `GET /v1/admin/runs` | `admin:runs:read` | Global activity & run history (`userId`, `departmentId`, `agentId`, `spaceId`, `status`, `from`, `to`) |
| `GET /v1/admin/runs/:runId` | `admin:runs:read` / `users:read` / `agents:read` (scoped) | Run header + ordered `agent_run_event` trace timeline + child runs (`parentRunId`) + granted tools summary from `run_permission_set` |
| `POST /v1/admin/runs/:runId/cancel` | `admin:runs:stop` | Mandatory `reason`, sends Temporal `cancelSignal`, writes `audit_record` |
| `GET /v1/admin/agents/:id/runs` | `admin:agents:read` | Live data backing Agent Builder **Run Journal** (`Журнал запусков`) |
| `GET /v1/audit` (enhanced) | `admin:audit:read` | Add filters: `actor`, `action`, `from`, `to`, `page`, `limit` |

### 6.2 `unit-head` Department Subtree Enforcement

Close the current unscoped `admin:users:read` gap:
- When a caller lacks global `admin:audit:read` / `admin:runs:read` and holds `unit-head` scoped access (`admin:users:read` within their org unit), `UsersController` and `ObservabilityController` resolve the caller's managed department IDs (`WHERE :callerDeptId = ANY(d.ancestors) OR d.id = :callerDeptId`) and filter user lists, user cards, runs, and usage to users in those departments (`403` on out-of-subtree `:id`).

---

## 7. Cortex Admin Console UI Wireframes (`megabrain-cortex/admin/`)

### 7.1 User Card → Activity, Runs & Usage Tab

```
┌ Пользователь: elena@company.local ──────────────────────────────────────────┐
│ [ Профиль и роли ]  [ Устройства (2) ]  [ Активность и расход ]            │
├─────────────────────────────────────────────────────────────────────────────┤
│ За 7 дней:  12 запусков  │  48,210 токенов (deepseek-chat)  │ 1 отказ tool │
│ Личное пространство: 184 МБ / 5 ГБ · 42 файла · 9 артефактов               │
├─────────────────────────────────────────────────────────────────────────────┤
│ Фильтр: [ Все статусы ▾ ] [ Все агенты ▾ ] [ Все контуры ▾ ]               │
│ Запуск      Агент              Контур/Space     Токены   Длит.   Статус    │
│ run_905     order-desk v2      Space: Romashka   2,140   45s     ⏳ Ждёт   [Стоп] │
│ run_812     sales-report v3    Space: Romashka   1,840   6.2s    ✓ Готово  │
│ harness..   harness v1         Личный            4,910   —       ● Активен │
└─────────────────────────────────────────────────────────────────────────────┘
```

### 7.2 Run Detail → Metadata Trace Timeline ("Ход")

```
┌ Запуск: run_812 ── sales-report v3 · elena@company.local · Space: Romashka ─┐
│ Модель: deepseek/deepseek-chat │ Расход: 1,210 in / 630 out (1,840 всего)   │
│ Дочерние запуски: нет          │ Политика: Tenant v14                        │
├──────────────────────────────────────────────────────────────────────────────┤
│ Ход (только метаданные — тексты диалога и аргументы скрыты):                 │
│  14:02:01  ▶ run.started          space_thread · thr_pricing                │
│  14:02:01  ⚙ tool.called          mcp:sales/orders          ok      420 ms   │
│  14:02:02  ✋ approval.requested   mcp:erp/create_order      steered          │
│  14:02:14  ✓ approval.decided     approved (user: elena)                     │
│  14:02:15  ⚙ tool.called          mcp:erp/create_order      denied   12 ms   │
│                                   code: permission_denied                    │
│  14:02:16  📄 artifact            artifacts/sales-report/run_812/report.md   │
│  14:02:16  ■ turn.completed       turn 1 · 3 шага · 1,840 токенов            │
└──────────────────────────────────────────────────────────────────────────────┘
```

### 7.3 Global Activity, Audit Log & Agent Builder Run Journal

- **Activity (`Активность`):** Live/recent runs across the tenant with status badges, filters (`user`, `agent`, `space`, `status`), and audited **Stop** action.
- **Audit Log (`Журнал аудита`):** Wires existing `GET /v1/audit` into a dedicated `admin:audit:read`-gated section with filters for `actor`, `action`, `subjectType`, `subjectId`, and date range.
- **Agent Builder Run Journal (`Журнал запусков`):** Removes `"journal"` from `HIDDEN` in `admin/components/builder/editor.tsx` for published agents and feeds it from `GET /v1/admin/agents/:id/runs` instead of `PAYMENTS_RECON` fixtures.

---

## 8. Risks & Open Questions

| # | Risk / Open Question | Mitigation / Decision Needed |
|---|---|---|
| 1 | **Consumer lag or Cortex downtime during `mb.agent.events` bursts** | Redpanda retains events; `ObservabilityConsumer` processes idempotently by `event_id` and catches up automatically without blocking `megabrain-core`. |
| 2 | **`agent_run_event` table growth over months** | Monthly time-range partitioning or configurable retention pruning (e.g., 90 days for granular events, 1+ year for `usage_daily` rollups). |
| 3 | **Stale `running` state if a worker crashes before emitting `run.completed`** | Live Activity view reconciles against Temporal `ExecutionStatus` via `TemporalModule` and marks orphaned runs `timed_out`/`failed`. |
| 4 | **`unit-head` viewing Space runs where colleagues span departments** | A `unit-head` only sees runs where the **initiating `user_id`** belongs to their `Department.ancestors` subtree. |
| 5 | **Enterprise SIEM export & break-glass compliance** | Keep Tier-1 metadata-only strictly enforced in Phase 1; add `mb.audit` topic + SIEM sink and audited break-glass transcript view in Phase 3. |

---

## 9. Phased Roadmap

### Phase 1 — Per-User Observability & Audit Foundation
- **`megabrain-core`:** Additive `AgentEvent` fields (`kind`, `model`, `conversationId`, `spaceId`, `threadId`, `errorCode`, `decidedByUserId`, `artifactPath`), `classify()` / `tool_unavailable` / farm flush fixes, Temporal `SA_STATUS` upserts + `SA_AGENT="watch"` + `SA_SPACE`, and internal Space summary endpoint.
- **`megabrain-cortex`:** `ObservabilityConsumer` (`mb.agent.events` → `agent_run`, `agent_run_event`, `agent_watch`, `usage_daily`), shared `TemporalModule`, User/Run/Agent observability APIs, `unit-head` `Department.ancestors` row scoping, enhanced `GET /v1/audit`, and Admin Console UI (**User Activity & Usage**, **Run Trace**, **Global Activity**, **Audit Log**, live **Builder Run Journal**).

### Phase 2 — Quota Budgets & Space Event Streams
- Enforce daily/monthly token budgets per role/department/Space using `usage_daily`.
- Add `mb.space.events` from `@megabrain/space` so file uploads, pins, and grant changes appear on Space & User timelines.

### Phase 3 — Enterprise Compliance
- Unified `mb.audit` Redpanda topic + SIEM export (JSONL / webhook / syslog).
- Optional, dual-approved break-glass transcript inspection logged immutably to `mb.audit`.
