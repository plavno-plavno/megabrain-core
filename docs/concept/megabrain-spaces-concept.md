# megabrain Spaces — Concept for Collaborative Multi-Agent Workspaces

**What it is:** shared collaborative workspaces where colleagues work together in integrated chat threads, share files and agent-produced artifacts/assets, and invoke multiple agents and MCP connections side by side.
**Components affected:** `megabrain-cortex`, `megabrain-core`, `megabrain-client`
**Status:** draft v0.1, 2026-12-10
**Related documents:** `megabrain2-concept.md` (§4, §6–11, §15), `megabrain-cortex-concept.md` (§3–6, §8–12), `megabrain-agent-builder-concept.md` (§3, §5.6, §8)

> Wireframes, schemas, and protocol payloads below are illustrative design specifications grounded in the current `megabrain-core`, `megabrain-cortex`, and `megabrain-client` codebases.
> Anchor scenario — **"Q4 Key Account Launch — Romashka"** (§3). Every authorization, runtime, and UI decision is checked against it.

---

## 1. What Spaces Is (and Is Not)

Today `megabrain2` is strictly single-player: every employee has one personal `HarnessWorkflow` (`harness/{tenant}/{user}`), one private `User Space` (`space/{tenant}/{user}/`), and flat personal conversation history. In real teams, people want a shared room where colleagues can drop source documents, talk with each other, tag specialized agents (`@sales-report`, `@order-desk`, `@analyst`), compare multiple agent outcomes side by side, and curate the resulting artifacts together.

**Collaborative Spaces** adds shared, multiplayer workspaces alongside each employee's private personal workspace without breaking any existing security boundary.

| Aspect | Personal Workspace (existing) | Collaborative Space (new) |
|---|---|---|
| **Identity** | Implicit per user (`space/{tenant}/{user}/`) | Explicit `Space` entity (`space:{id}`) with members & roster |
| **Chat & Runtime** | `HarnessWorkflow` (`harness/{tenant}/{user}`) | `SpaceThreadWorkflow` (`thread/{tenant}/{spaceId}/{threadId}`) + farm `AgentWorkflow`s |
| **Files & Artifacts** | `inbox/`, `docs/`, `artifacts/` owned by one user | Shared `inbox/`, `docs/`, `artifacts/`, pinned **Outcome Board**, `.derived/` |
| **Agents & MCPs** | All agents/tools granted to that user by Cortex | Curated **Space Roster** (agents + MCPs attached to the Space), intersected with caller's permissions |
| **Local Disk (`fs.*`)** | Allowed via user's Electron device (`roots`) | **Never** directly accessible to Space agents; local files enter only via explicit upload/promotion |
| **Primary UX** | 1:1 assistant chat + personal files | Group chat with `@agent` mentions, parallel agent runs, shared assets & outcomes |

### Space Roles

| Role | What they can do in the Space |
|---|---|
| **Space Owner** | Manage Space metadata, invite/remove members and departments, assign Space roles, attach/detach agents and MCP connections from the Space roster, pin/unpin artifacts, delete/archive the Space, run agents, upload/delete files. |
| **Space Editor** | Participate in threads, mention/run Space agents (including multi-agent comparisons), upload/edit/delete files and artifacts, pin outcomes, approve actions they initiated (subject to Cortex risk policy). |
| **Space Viewer** | Read threads, browse/download files and artifacts, view agent runs and outcomes. Cannot upload/delete files, trigger agent runs, or approve tool calls. |
| **Tenant Admin / Security Officer** | Tenant-level governance in Cortex Console: view Space metadata/membership/quotas, inspect metadata-only traces & audit logs, freeze/archive a Space, reassign orphaned Spaces on owner offboarding. |

### Non-Goals (Out of Scope for v1)

- **No visual node-graph workflow builder:** Consistent with `megabrain-agent-builder-concept.md` (§2), multi-agent work in Spaces uses `@mentions`, parallel comparison fan-out, and published `AgentSpec`s — not a drag-and-drop DAG editor.
- **No cross-user local filesystem access:** Colleague A's agent run in a Space never receives `fs.*` `device.call` access to Colleague A's (or Colleague B's) laptop. Local files enter a Space only via `files.upload` or explicit promotion from Personal Space.
- **No privilege escalation via Space membership:** Being invited to a Space never grants a user permission to run an agent or MCP tool that their own Cortex roles (`effective_user_role` + `authz_grant`) forbid.
- **No real-time collaborative rich-text co-editing (CRDT):** Files are versioned objects (`version_id`, S3 versioning) with attribution and upload/replacement, not Google Docs-style character-by-character co-editing.

---

## 2. Design Principles & Non-Negotiable Invariants

1. **Intersection Law (Zero Privilege Escalation).** Invoking an agent in a Space never exceeds either the caller's Cortex permissions or the Space's curated boundary:
   `effective run rights = User authz_grant ∩ AgentSpec ceiling ∩ Space roster/connection allowlist ∩ TenantPolicy`
2. **Human-First, Agent-Invited Chat.** Colleagues can discuss ideas, review artifacts, and reply to one another in Space threads with **zero LLM cost** until someone explicitly invokes an agent (`@agent`, slash action, or "Compare agents" action).
3. **Shared Assets, Verified Provenance.** Every file, version, and artifact in a Space keeps immutable provenance (`author_user`, `author_agent`, `author_run`, `sources`). All storage access continues to flow exclusively through `@megabrain/space` with Postgres RLS — never direct S3 or DB access from workflows or clients.
4. **Device Isolation.** Local `fs.*` tools stay bound to `harness/{tenant}/{user}` (`packages/activities/src/tools/device.ts`). Shared Space runs execute strictly on server queues (`llm`, `mcp`, `docs`, `space`, `web-fetch`, `notify`).
5. **Multiplayer-Safe Approvals.** Tool approvals in a Space follow the acting user's policy, escalate via the `steered` policy (`ApprovalContext.othersJoinedTurn`, already stubbed in `packages/workflows/src/agent/policy.ts`) when another colleague joins/intervenes mid-turn, and resolve atomically via synchronous Temporal Updates (`decideApprovalUpdate`) so concurrent clicks never double-execute.
6. **Fun, Outcome-Oriented Experimentation.** Users can pit multiple agents against the same shared inputs in parallel (`Compare` mode), watch live tool/streaming cards side by side in the thread, react/comment on outcomes, and promote winning outputs onto the Space's **Pinned Outcomes** board.

---

## 3. End-to-End Walkthrough Scenario: "Q4 Key Account Launch — Romashka"

A cross-functional team collaborates to prepare an expansion proposal and place an initial order for key account **Romashka**:

- **Elena (Account Lead — Space Owner):** Creates Space *"Q4 Launch: Romashka"*, invites **Dmitri** (Sales Analyst, Editor), **Olga** (Ops/Finance, Editor), and **Victor** (VP Sales, Viewer). Attaches demo agents already available on the stand (`sales-report`, `order-desk`, plus a general `analyst` synthesis agent) and MCP connections (`mcp:sales`, `mcp:erp`).
- **Dmitri** drags `romashka-brief.pdf` and `q3-notes.docx` into the Space. `@megabrain/space` stores them under the Space prefix and writes extracted text into `.derived/` (`untrusted: true`).
- **Elena** posts in thread *"Pricing & Proposal"*: `"@sales-report Pull Q3 order history for Romashka and summarize margin trends alongside @romashka-brief.pdf"`.
- **Everyone** watching the thread sees live `tool.started` / `tool.finished` (`mcp:sales`), streaming `assistant.delta`, and a generated `ArtifactCard` (`artifacts/sales-report/.../romashka-q3.md`) appear in real time.
- **Dmitri & Elena** exchange two quick human-only messages debating discount tiers (no LLM call triggered).
- **Olga** runs **Parallel Compare** (`@sales-report` vs `@analyst`) on `romashka-q3.md` + `romashka-brief.pdf` to generate two competing executive summaries; the team pins the stronger summary to **Pinned Outcomes**.
- **Olga** asks `@order-desk` to create the draft ERP order (`mcp:erp/create_order`, risk class `irreversible`). The run pauses for approval; because colleagues intervened in the thread (`steered`) and the tool is `irreversible`, approval requires confirmation before execution. **Victor** (Viewer) sees the live run and approval status but has no Approve/Send controls.

| Scenario Requirement | Concept Section |
|---|---|
| Shared Space creation, roles (`Owner`/`Editor`/`Viewer`), roster (`sales-report`, `order-desk`, `mcp:sales`, `mcp:erp`) | §4, §6 |
| Shared `romashka-brief.pdf` upload, `.derived/` extraction, `author_user` attribution | §4.2, §7 |
| Human-only messages without LLM calls; `@agent` invocation streaming to all Space members | §5.1–5.3 |
| Parallel multi-agent Compare fan-out producing side-by-side artifacts & Pinned Outcomes | §5.2, §7 |
| `User ∩ Agent ∩ Space` permission check (`order-desk` + `mcp:erp/create_order`) & `steered` / `irreversible` approval | §6.2–6.3 |
| Viewer read-only enforcement & metadata-only observability in Cortex | §6.2, §8 |

---

## 4. Domain Model & Storage Architecture

### 4.1 Entity Graph

```
Tenant (Organization)
 ├── User (user:{id})
 │    ├── Personal Space (implicit: personal:{userId}) + HarnessWorkflow
 │    └── Department (hierarchical, ancestors[])
 └── Space (space:{spaceId})
      ├── SpaceMember[]  ──▶ User or Department (role: owner | editor | viewer)
      ├── SpaceAgent[]   ──▶ Published Agent (agentId, enabled)
      ├── SpaceConnection[] ──▶ Connection (mcp:{id} / db, allowedTools?)
      ├── SpaceThread[]  ──▶ SpaceThreadWorkflow (thread/{tenant}/{spaceId}/{threadId})
      └── SpaceAssets (@megabrain/space)
           ├── Files & Versions (inbox/, docs/, artifacts/{agent}/{run}/, .derived/)
           ├── Artifacts & Pinned Outcomes (catalog + pinned flag + tags)
           ├── Collections (Phase 2: shared Vector DB index via IngestWorkflow)
           └── Datasets (Phase 2: shared JSON rows with RLS on space_id)
```

### 4.2 Evolving `@megabrain/space` (`megabrain-core/packages/space/`)

Today `megabrain-core/packages/space/src/migrations/001_space.sql` scopes all 5 tables (`spaces`, `files`, `uploads`, `grants`, `artifacts`) by `(tenant, owner)` with Postgres `FORCE ROW LEVEL SECURITY` policy `owner_only` (`owner = current_setting('mb.owner', true)`), and `ObjectStore` (`packages/space/src/store.ts`) keys S3 objects under `space/{tenant}/{owner}/{path}`.

To support both Personal Spaces and Collaborative Spaces cleanly without breaking existing data:

1. **Generalize `owner` → `space_id` in Space DB:**
   - Personal Space ID: `personal:{userId}` (e.g., `personal:user:42`), preserving existing behavior 1:1.
   - Collaborative Space ID: `shared:{spaceId}` (e.g., `shared:spc_01jf...`).
   - Primary key on `spaces` becomes `(tenant, space_id)` with `kind ('personal' | 'shared')`, `owner_user` (accountable owner), `quota_bytes`, `quota_files`.
   - RLS policy `owner_only` evolves to `space_scoped`:
     `tenant = current_setting('mb.tenant', true) AND space_id = current_setting('mb.space', true)`.
   - `SpaceDb.as(tenant, spaceId, fn)` sets `mb.tenant` and `mb.space` per transaction.

```sql
-- Illustrative migration 002_shared_spaces.sql (extends 001_space.sql)
ALTER TABLE spaces ADD COLUMN space_id text;
UPDATE spaces SET space_id = 'personal:' || owner WHERE space_id IS NULL;
ALTER TABLE spaces
  ALTER COLUMN space_id SET NOT NULL,
  ADD COLUMN kind text NOT NULL DEFAULT 'personal', -- 'personal' | 'shared'
  ADD COLUMN owner_user text;
UPDATE spaces SET owner_user = owner WHERE owner_user IS NULL;
ALTER TABLE spaces DROP CONSTRAINT spaces_pkey, ADD PRIMARY KEY (tenant, space_id);

-- Repeat space_id backfill + index migration across files, uploads, grants, artifacts
ALTER TABLE artifacts
  ADD COLUMN pinned boolean NOT NULL DEFAULT false,
  ADD COLUMN pinned_by text,
  ADD COLUMN pinned_at timestamptz,
  ADD COLUMN thread_id text,
  ADD COLUMN tags jsonb NOT NULL DEFAULT '[]';

-- RLS policy on spaces, files, uploads, grants, artifacts:
CREATE POLICY space_scoped ON files
  USING (tenant = current_setting('mb.tenant', true) AND space_id = current_setting('mb.space', true))
  WITH CHECK (tenant = current_setting('mb.tenant', true) AND space_id = current_setting('mb.space', true));
```
2. **S3 Key Layout (Backward-Compatible):**
   - Personal: `space/{tenant}/{user}/...` (unchanged).
   - Shared: `space/{tenant}/spaces/{spaceId}/{inbox|docs|artifacts|.derived}/...` (versioned bucket, presigned PUT/GET, `author_user` / `author_agent` / `author_run` / `sources` already present on `files`).
3. **Access Control in `buildSpaceServer` (`packages/space/src/server.ts`):**
   - Capability JWTs (`CapabilityTokenClaims`) gain optional `space_id` and `space_role` (`owner | editor | viewer | agent`).
   - Gateway HTTP calls on behalf of a Space member use a **space-scoped member capability token** (or Gateway-verified user + space grant) rather than the user's personal harness capability token (`packages/gateway/src/space-files.ts`).
   - **Member rules:** `owner`/`editor` can list, read, download, upload (`inbox/`, `docs/`), create/delete Space files, and pin/unpin artifacts; `viewer` can only list, read, and download.
   - **Agent rules (unchanged core invariant):** A farm `AgentWorkflow` running inside a Space can always write to its own `artifacts/{agentId}/{runId}/` (with `author_user` set to the triggering human!), and can read other Space files/prefixes **only** via active `grants` rows for its `run_id` created when the user attached assets or granted Space-read scope.
4. **Curated Artifacts & Pinned Outcomes:**
   - Extend `artifacts` in `001_space.sql` with `pinned boolean DEFAULT false`, `pinned_by text`, `pinned_at timestamptz`, `thread_id text`, and `tags jsonb DEFAULT '[]'` so teams can turn transient run outputs into a curated Space Outcome Board.
5. **Shared Collections & Datasets (Phase 2):**
   - Reuse `Collection` and `Dataset` (`megabrain2-concept.md` §11.3–11.4) replacing `owner` with `space_id` in Vector DB metadata filters and Postgres RLS, and keying `IngestWorkflow` as `ingest/{tenant}/{spaceId}/{collection}`.

---

## 5. Integrated Chat, Threads & Multi-Agent Runtime (`megabrain-core`)

### 5.1 Why `HarnessWorkflow` Cannot Serve Multiplayer Spaces

`agentWorkflow` (`packages/workflows/src/agent/agent-workflow.ts`) in `harness` mode is built around single-user invariants:
- `harnessWorkflowId` (`harness/{tenant}/{userId}`) encodes a single user's personal stream and cursor.
- `decideApprovalUpdate`, `switchConversationUpdate`, and `readConversationUpdate` assert `userId === input.userId`.
- Switching conversations fails if the assistant is busy (`switchConversationUpdate`), so two colleagues cannot work in two threads of the same Space concurrently.

### 5.2 `SpaceThreadWorkflow` + Farm `AgentWorkflow` Fan-Out

Each thread in a Space is backed by a lightweight, durable Temporal workflow **`SpaceThreadWorkflow`** (`thread/{tenant}/{spaceId}/{threadId}`), paired with existing farm **`AgentWorkflow`** runs (`run/{tenant}/{runId}`) when agents are invoked:

```
  Colleague A ──┐                                       ┌─▶ AgentWorkflow (sales-report)
  Colleague B ──┼─▶ Gateway ─▶ SpaceThreadWorkflow ─────┼─▶ AgentWorkflow (analyst)   [parallel Compare]
  Colleague C ──┘     ▲         (thread/{t}/{s}/{th})   └─▶ AgentWorkflow (order-desk)
                      │                 │
                      │                 ▼ publishStream (streamKey = thread/{t}/{s}/{th})
                      └────────── StreamHub / RedisStreamPort (fans out to all connected members)
```

How a Space thread works:
1. **Human-only turns:** A `thread.message` without `@agent` targets appends to the thread transcript (offloaded to S3 on `Continue-As-New`, just like `CarriedState` in `agent-workflow.ts`), emits `thread.message` on `StreamHub`, and **does not** start any LLM activity or consume tokens.
2. **`@agent` invocation:** Mentioning `@sales-report` (or selecting an agent in the composer) validates the caller's Space role (`owner`/`editor`) and authorizes a farm `AgentWorkflow` run via Cortex (`POST /internal/v1/runs` with `spaceId`, `threadId`, `userId`, `agentId`), passes the thread's recent context window (with explicit per-message human/agent attribution) + attached Space `grants`, and sets `AgentRunInput.streamKey` to the thread's `streamKey`.
3. **Parallel Multi-Agent Fan-Out ("Compare"):** Tagging multiple agents (`@sales-report @analyst`) or clicking **Compare** spawns N child `AgentWorkflow`s concurrently on `farm` queues. Each streams its own `responseId` / `runId` deltas, `tool.started`/`tool.finished`, and `ArtifactCard` into the same thread stream so colleagues watch multiple approaches side by side and pick/pin the best outcome.
4. **Concurrency & `othersJoinedTurn`:** Because `SpaceThreadWorkflow` tracks recent message authors in the thread, if another colleague posts into the thread while an agent turn is in progress, `SpaceThreadWorkflow` signals `othersJoinedTurn = true` on the active run — activating the existing `steered` approval policy (`packages/workflows/src/agent/policy.ts`).

### 5.3 Reusing `StreamHub` & Evolving the `megabrain.v1` Protocol

`StreamHub` + `RedisStreamPort` (`packages/stream/src/{hub,redis-stream}.ts`) already multiplex arbitrary `streamKey`s over a single `XREAD` loop and fan out events to **multiple concurrent subscribers** with independent cursors and `stream.snapshot` fallback.

Extensions to `packages/contracts/src/protocol.ts` and `packages/gateway/src/connection.ts`:
- **Multiplexed subscriptions:** `ClientConnection` evolves from 1 hardcoded `this.harnessId` subscription to a `Map<streamKey, Unsubscribe>` managed by `space.subscribe { spaceId, threadId, cursor? }` and `space.unsubscribe` (personal harness remains subscribed by default).
- **Space & thread targeting:**
  - `user.message` (or `thread.message`) gains optional `spaceId`, `threadId`, `mentions: string[]` (`agent:{id}` or `user:{id}`), and `compareAgents?: string[]`.
  - `files.*` (`files.list`, `files.upload`, `files.upload.confirm`, `files.download`, `files.delete`, plus `artifacts.pin`) gain optional `spaceId` (omitted = personal Space).
  - `threads.list`, `threads.create`, `threads.read` scoped by `spaceId`.
- **Attribution on messages & events:** `ShownMessage` and `StreamEvent` carry `author?: { kind: "user" | "agent", id: string, name: string, agentVersion?: number }` and `spaceId?`, `threadId?`, `runId?`.
- **Space Presence:** Add Redis hash `mb:space-presence:{tenant}:{spaceId}` (mirroring `PresenceRegistry` in `packages/stream/src/presence.ts`) so members see who is currently online/viewing the Space.

```jsonc
// Client -> Gateway: subscribe to a collaborative Space thread alongside personal harness
{ "type": "space.subscribe", "spaceId": "spc_01jf...", "threadId": "thr_pricing", "cursor": "1796640000000-0" }

// Client -> Gateway: human message or @agent / Compare invocation in a Space thread
{ "type": "user.message", "clientMessageId": "m-9", "spaceId": "spc_01jf...", "threadId": "thr_pricing", "text": "@sales-report @analyst compare margin options", "mentions": ["agent:sales-report", "agent:analyst"], "compareAgents": ["sales-report", "analyst"], "attachments": ["docs/romashka-brief.pdf"] }

// Client -> Gateway: Space-scoped files & thread management (omitting spaceId targets personal Space)
{ "type": "files.list", "requestId": "req-1", "spaceId": "spc_01jf...", "prefix": "docs/" }
{ "type": "threads.create", "requestId": "req-2", "spaceId": "spc_01jf...", "title": "Order Prep" }
{ "type": "threads.list", "requestId": "req-3", "spaceId": "spc_01jf..." }

// Gateway -> Client: ShownMessage / StreamEvent carries Space + author attribution
{ "id": "msg-44", "spaceId": "spc_01jf...", "threadId": "thr_pricing", "role": "user", "author": { "kind": "user", "id": "user:12", "name": "Elena" }, "text": "..." }
```

---

## 6. Governance, Permissions, MCPs & Approvals (`megabrain-cortex`)

### 6.1 New Entities in Cortex

Mirroring existing `User`, `Department`, `RoleEntity`, `Agent`, and `Connection` models in `megabrain-cortex/src/modules/`:

| Entity | Key Fields | Notes |
|---|---|---|
| **`Space`** | `id`, `tenant`, `slug`, `title`, `description`, `owner` (`User`), `status ('active' \| 'archived')`, `quotaBytes`, `createdAt` | Created via client (if user holds `space:create`) or Admin Console. |
| **`SpaceMember`** | `(spaceId, subjectType: 'user' \| 'department', subjectId, role: 'owner' \| 'editor' \| 'viewer')` | Supporting `department` reuses `Department.ancestors` so org units can share Spaces automatically. |
| **`SpaceAgent`** | `(spaceId, agentId, addedBy, addedAt)` | Only published, `active` agents can be attached; only agents user has `agent:run:{id}` for can be invoked. |
| **`SpaceConnection`** | `(spaceId, connectionId, allowedTools?: string[], addedBy)` | Optional tool subset further narrows what Space runs may call on `mcp:{id}`. |

### 6.2 Runtime Authorization & Token Flow

Extending `RunsService.authorize()` (`megabrain-cortex/src/modules/runs/runs.service.ts`) and `CapabilityTokenClaims` (`packages/contracts/src/cortex.ts`):

1. `AuthorizeRunRequest` (`POST /internal/v1/runs`) adds optional `spaceId` and `threadId`.
2. When `spaceId` is present, Cortex verifies:
   - Space exists and `status === 'active'`.
   - `userId` resolves (directly or via `Department.ancestors`) to `owner` or `editor` in `SpaceMember` (never `viewer`).
   - `agentId` is in `SpaceAgent` and `active`.
3. Cortex computes the effective tool set (`RunsService.compute()`):
   `AgentSpec.tools ∩ User authz_grant ∩ SpaceConnection (+ allowedTools) ∩ Admitted tools \ TenantPolicy.deniedTools`.
   - **Explicit Space exclusion:** `fs.*` local device tools are stripped for Space runs (`space_id` present).
4. Signed ES256 `CapabilityTokenClaims` adds `space_id?: string` and `space_role?: "owner" | "editor" | "viewer"`.
5. **Space member HTTP token** (for `files.*` and `artifacts.pin` via Gateway): Cortex issues/mints a short-lived space-member capability token (or Gateway checks `/internal/v1/spaces/{spaceId}/members/{userId}` cached in Redis + `pv` invalidation).

```jsonc
// POST /internal/v1/runs (AuthorizeRunRequest additions)
{ "runId": "run_812", "userId": "user:12", "agentId": "sales-report", "version": 3, "spaceId": "spc_01jf...", "threadId": "thr_pricing" }

// CapabilityTokenClaims additions (aud: "megabrain-run")
{ "sub": "user:12", "tenant": "acme", "run_id": "run_812", "agent": { "id": "sales-report", "version": 3 }, "space_id": "shared:spc_01jf...", "space_role": "editor", "tools": [...], "limits": {...}, "pv": 14 }
```

### 6.3 Internal Space APIs & Instant Revocation (`mb.cortex.events` + Temporal)

Add internal endpoints (protected by `TechnicalAccountGuard` + `@Internal('internal:runtime')`) for `megabrain-core` Gateway and Workers:

| Method | Path | Response | Errors |
|---|---|---|---|
| `GET` | `/internal/v1/spaces/{spaceId}` | `{ id, tenant, title, status, quotaBytes, agents: [agentId], connections: [{ id, allowedTools? }] }` | `404 not_found` |
| `GET` | `/internal/v1/spaces/{spaceId}/members/{userId}` | `{ spaceId, userId, role: "owner" \| "editor" \| "viewer", spaceToken? }` | `403 forbidden`, `404 not_found` |
| `GET` | `/internal/v1/users/{userId}/spaces` | `{ spaces: [{ id, title, role, status }] }` | `404 not_found` |

Publish Space governance events to `mb.cortex.events` (`OutboxService`) and signal affected Temporal workflows via Search Attribute `SA_SPACE`:

| Event `type` | Payload Fields | Runtime / Gateway Reaction |
|---|---|---|
| `space.member_removed` | `spaceId`, `userId` | Gateway drops user's `space.subscribe` stream & rejects `files.*`/`user.message`; Worker cancels active runs started by `userId` with `SA_SPACE=spaceId`. |
| `space.member_role_changed` | `spaceId`, `userId`, `role` | Signal `permissionsChanged` to active runs; downgrade to `viewer` drops write/invoke capability immediately. |
| `space.roster_changed` | `spaceId` | Signal `permissionsChanged` to active runs in `spaceId` to recompute allowed agents/MCPs. |
| `space.archived` | `spaceId` | Cancel active `SpaceThreadWorkflow` / `AgentWorkflow` runs matching `SA_SPACE=spaceId`, reject new messages/uploads. |

### 6.4 Multiplayer Approvals & MCP Auth Modes

> The [approval routing proposal](space-approval-routing.md) revisits the owner fallback and shared delivery below. It keeps action details private to the designated recipient and gives other participants a progress status.

- **Who approves:**
  - `read`: no approval (`never`).
  - `write` / `external`: the **initiating user** (must be `owner` or `editor`), unless `steered` triggers because colleagues joined the turn (`othersJoinedTurn = true`), in which case the initiator (or a Space Owner) must confirm with the updated context shown clearly.
  - `irreversible`: follows Cortex risk/spec policy — requires designated role/manager or two-person approval (`approval:decide:{scope}`).
  - **Race safety:** `decideApprovalUpdate` verifies `decider.userId` is eligible and atomically marks the request resolved, broadcasting `approval.resolved` to every connected Space member.
- **MCP Auth Modes in Shared Spaces:**
  - `service_account` (`packages/activities/src/tools/mcp/handler.ts`): works seamlessly across Space colleagues using the Space-allowed connection and Vault secret; every call logs the acting `userId` in audit metadata.
  - `user_account` (OAuth per user): executes strictly with the **invoking user's** OAuth token (never a colleague's token); if the user hasn't connected their account, the tool returns an actionable prompt to link their OAuth account in Settings.

---

## 7. Client Experience & Wireframes (`megabrain-client`)

### 7.1 Navigation & Space Workspace Layout

```
┌──────────────────────────────────────────────────────────────────────────────────────────┐
│  megabrain                                                                 ● Online      │
├────────────────────┬───────────────────────────────────────┬─────────────────────────────┤
│ [ Personal ]       │ # Pricing & Proposal      👥 4 online │ Space Context               │
│   Dialog           │   Agents: @sales-report @analyst      │                             │
│   My Files         │───────────────────────────────────────│ ★ Pinned Outcomes (2)       │
│   Local Folders    │ Elena (Owner)  14:02                  │  ▸ Q3 Margin Summary        │
│   Op Log           │   Uploaded romashka-brief.pdf.        │    by @sales-report · pinned│
│                    │   @sales-report summarize Q3 margin   │  ▸ Exec Proposal v2         │
│ ── Spaces ──── [+] │   trends with the brief.              │    by @analyst · pinned     │
│ ▸ Q4 Launch:       │                                       │                             │
│     Romashka    ●2 │ @sales-report (v3)  14:02             │ ── Active Runs (1) ──────   │
│   Vendor Audit     │   ┌─ Tool: mcp:sales/orders (ok) ───┐ │  ⏳ @order-desk           │
│   HR Onboarding    │   │ Margin dipped 2.1% in Q3...     │ │     Waiting approval        │
│                    │   │ ┌─────────────────────────────┐ │ │     [Review]              │
│ ── In Space ─────  │   │ │ 📄 romashka-q3.md           │ │ │                             │
│  # Pricing & Prop. │   │ │ [Open] [Save] [Pin Outcome] │ │ │ ── Space Roster ─────────   │
│  # Order Prep      │   │ └─────────────────────────────┘ │ │  Agents (3)                 │
│  📁 Files & Assets │   └─────────────────────────────────┘ │   ✓ @sales-report           │
│  🤖 Agents & MCPs  │                                       │   ✓ @analyst                │
│  👥 Members (4)    │ Olga (Editor)  14:05                  │   ✓ @order-desk             │
│                    │   [Compare: @sales-report vs @analyst]│  MCPs (2)                   │
│                    │   ┌─ @sales-report ──┬─ @analyst ───┐ │   ✓ mcp:sales (read)        │
│                    │   │ Option A...      │ Option B...  │ │   ⚠ mcp:erp (approval req)  │
│                    │   │ [Pin A]          │ [Pin B]      │ │                             │
├────────────────────┼───────────────────────────────────────┴─────────────────────────────┤
│ dmitri@company     │ Attach files or drop here…                                          │
│ Settings  [Logout] │ Message #Pricing & Proposal (use @ to invoke an agent)      [Send]  │
└────────────────────┴─────────────────────────────────────────────────────────────────────┘
```

### 7.2 Required `megabrain-client` Technical Evolutions

Grounded in existing client modules (`megabrain-client/src/` & `renderer/`):
- **IPC & Paths (`src/shared/ipc.ts`):** Add optional `spaceId` to `space.*`, `conversations.*`, `dialog.send`; keep `/^(inbox|docs|artifacts)\//` validation on relative paths while routing storage calls by `spaceId`.
- **Multi-Stream State (`src/main/core.ts`, `src/shared/dialog.ts`):** Store `DialogState` keyed by `streamKey` (personal harness + active Space threads) instead of a single global `DialogState`; add `author: { kind, id, name }` rendering (left-aligned cards with human avatar/badge vs agent badge, replacing the binary "user right / assistant left" assumption in `renderer/components/app.tsx`).
- **Space Files Browser (`renderer/components/space-files.tsx`, `src/main/space-files.ts`):**
  - Add a **Pinned Outcomes** tab alongside `inbox/`, `docs/`, `artifacts/`.
  - Render `f.author.user` alongside `f.author.agent` (already present in `SpaceFile` contract, currently hidden in UI).
  - Gate Upload / Delete / Pin buttons by the user's `spaceRole` (`viewer` sees read/open/save only).
- **Composer & Compare UX:** Add `@agent` autocomplete from the Space Roster, multi-select **Compare** toggle, and `@file` reference picker for files already in the Space (`docs/`, `inbox/`, `artifacts/`).
- **Approval Window (`src/main/approvals.ts`, `renderer/components/approval.tsx`):** Display `Space` + `Thread` + `Initiated by` + `Steered warning` ("Colleagues joined this turn") clearly inside the secure `approval` window before the user approves or rejects.

---

## 8. Observability, Traces & Audit (Spaces + Per-User Visibility in Cortex)

Collaborative Spaces make metadata observability in `megabrain-cortex` essential: admins and security officers need visibility into **who triggered what agent, in which Space, using which MCPs, and at what token cost** — without ever exposing private chats or document contents.

### 8.1 Event & Audit Streams (`megabrain-core` → Redpanda → `megabrain-cortex`)

1. **Extend `AgentEvent` (`packages/contracts/src/agent-events.ts`):**
   - Add optional fields: `spaceId`, `threadId`, `kind ("harness" | "farm" | "space_thread")`, `model ({ provider, id })`, `errorCode`, `decidedByUserId`, and `artifactPath?`.
   - Fix `SA_STATUS` updates in Temporal workflows (upsert status on transitions) and add `SA_SPACE` Search Attribute for filtering/cancellation by Space.
   - Ensure `classify()` (`auto` approval) logs its token usage and emits `approval.decided` (`decidedBy: "auto"`).
2. **Add `mb.space.events` & `mb.audit`:**
   - `@megabrain/space` publishes metadata-only events (`space.file_uploaded`, `space.file_deleted`, `space.artifact_pinned`, `space.grant_created/revoked`) to `mb.space.events`.
   - Security-relevant actions across Gateway, Space-service, and Cortex (including Space membership changes, approval decisions, and any break-glass access) flow to `mb.audit`.
3. **Cortex Event Consumer & Postgres Projections:**
   - Add a Redpanda consumer (`kafkajs`) in `megabrain-cortex` idempotently writing `mb.agent.events` (deduped by `event.id`) into `agent_run`, `agent_run_event`, `agent_watch`, and `usage_daily` tables — queryable by **user**, **department** (`ancestors`), **agent**, and **Space**.
   - Combine Postgres historical projections (durable beyond Temporal's 7-day retention) with Cortex's existing `@temporalio/client` (`ProvisioningService`) for live running workflow status and operator cancellation.

### 8.2 Two-Tier Privacy Model in Cortex Admin Console

| Viewer Role | What They See in Cortex Admin UI (`admin/`) | Strictly Hidden |
|---|---|---|
| **`client-admin` & `security-officer`** | Per-user & per-Space **metadata traces**: run timeline, turn/step counts, tool names (`mcp:erp/create_order`), outcomes (`ok`/`failed`/`denied`), latencies, approval policies/deciders, token/model usage, Space storage quota & member list, unified Audit log (`GET /v1/audit` + `mb.audit`). | Chat transcripts, prompts, assistant replies, tool arguments, Space file contents, draft agent texts. |
| **`unit-head` (Department Manager)** | Same **metadata traces & usage rollups**, strictly row-scoped to their `Department.ancestors` subtree and department-linked Spaces. | Users/Spaces outside their department; any message or file content. |
| **Space Members (in `megabrain-client`)** | Full thread conversation, tool cards, and Space files/artifacts (scoped by Space membership). | Other Spaces they don't belong to; other members' Personal Spaces. |
| **Break-Glass / Legal Hold (Enterprise)** | Optional audited export for compliance only with dedicated permission + mandatory `reason` logged to `mb.audit`. | Casual/unlogged browsing. |

---

## 9. Risks & Open Questions

| # | Risk / Open Question | Mitigation / Decision Needed |
|---|---|---|
| 1 | **Cross-user prompt injection via shared Space files** (Dmitri uploads a poisoned PDF that Olga's `@order-desk` run reads) | Preserve `untrusted: true` on `.derived/` and `space.read`; force approval on external/write/irreversible calls after reading untrusted Space files (`localReadInTurn`-style taint flag extended to `spaceReadInTurn`). |
| 2 | **User-account OAuth MCPs in shared Spaces** (e.g., personal Gmail/Calendar MCP) | Execute `user_account` MCPs strictly with the **triggering user's** Vault/OAuth credential; consider blocking `user_account` connections from Space rosters in v1 (`service_account` only) or clearly marking them per-user. |
| 3 | **Privilege leakage through shared artifacts** (Viewer reads an `mcp:erp` report generated by an Editor) | Explicit team collaboration model: artifacts saved into a Space are intentionally visible to all Space members. Cortex Admin warns when attaching high-sensitivity MCPs to Spaces with broad `Department` Viewers. |
| 4 | **Concurrent file/artifact overwrites** | S3 versioning + Postgres `files.current` keeps every prior version recoverable; show `author_user` + `version_id` in UI and add optimistic conflict warning on same-path uploads. |
| 5 | **Runaway token burn from group chat / multi-agent Compare** | Human messages do not trigger LLMs; enforce per-Space and per-User daily token budgets in Cortex + cap Compare fan-out (e.g., max 3–4 agents per turn) + per-run `TenantPolicy` limits. |
| 6 | **Notification fatigue** | Default Space notifications to `@mentions`, pending approvals, and subscribed threads (`mb.notify`); mute unmentioned chatter by default. |
| 7 | **Space Owner leaves the company (offboarding)** | Cortex offboarding flow (`ShutdownService`) reassigns Space ownership to the departing owner's `Department` head or flags orphaned Spaces for Admin Console transfer. |
| 8 | **Personal Space migration & backwards compatibility** | `personal:{userId}` maps cleanly to existing `(tenant, owner)` rows and `space/{tenant}/{user}/` S3 keys via SQL migration backfill, requiring zero re-uploads. |

---

## 10. Phased Roadmap

### Phase 1 — Collaborative Space MVP
- **Cortex:** Add `Space`, `SpaceMember` (users), `SpaceAgent`, `SpaceConnection`; extend `RunsService.authorize()` with `spaceId` + `User ∩ Agent ∩ Space` intersection; add internal Space endpoints & `space.*` events on `mb.cortex.events`.
- **Core:** Migrate `packages/space` RLS from `owner` to `space_id` (`personal:*` / `shared:*`); implement `SpaceThreadWorkflow` (human messages + single `@agent` invocation); add `space.subscribe` multiplexing and message `author` attribution to Gateway & `StreamHub`.
- **Client:** Add Spaces sidebar, Space thread view with `@agent` mentions, shared `Files & Assets` tab with `author_user` attribution and role-gated actions.

### Phase 2 — Multiplayer Intelligence, Outcomes & Observability
- **Multi-Agent Fun & Outcomes:** Parallel `Compare` fan-out in `SpaceThreadWorkflow`, side-by-side response cards, **Pinned Outcomes** board (`artifacts.pinned`), `@file` picker in composer.
- **Safety & Governance:** Wire `othersJoinedTurn` for `steered` approvals; `spaceReadInTurn` taint guard; `Department`-level Space membership.
- **Shared Knowledge & Observability:** Shared Space `Collections` (`IngestWorkflow`) and `Datasets`; Cortex Redpanda consumer for `mb.agent.events` + `mb.space.events`; Cortex Admin Console **Users → Activity/Traces**, **Spaces**, **Agent Run Journal**, and **Audit Log** UI screens.

### Phase 3 — Enterprise Scale & Autonomous Team Workflows
- Scheduled & event-triggered **Space Service Agents** (`WatchWorkflow` / `Schedule` / Redpanda triggers outputting directly into Space threads & Artifact Boards).
- Cross-Space artifact publishing (promote approved outcome from a team Space to a department/company Space).
- Legal hold, configurable Space retention policies, and SIEM export of `mb.audit`.
