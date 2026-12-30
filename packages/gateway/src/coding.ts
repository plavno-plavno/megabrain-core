import { createHash, randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import type { SessionTokenClaims } from "@megabrain/contracts/cortex";
import type { RuntimePort } from "./runtime-port.js";
import type { SpaceAccessPort } from "./space-access.js";

type Project = {
  id: string;
  provider: "codex";
  label: string;
  owner: string;
  name: string;
  device: string;
};
type Task = {
  id: string;
  revision: number;
  space: string;
  thread: string;
  project: string;
  author: string;
  sender: string;
  owner: string;
  recipient: string;
  label: string;
  brief: string;
  discussion: string[];
  result?: string;
  updated: number;
  state:
    | "queued"
    | "question"
    | "running"
    | "review"
    | "declined"
    | "cancelled"
    | "failed"
    | "published";
};

export class CodingError extends Error {
  constructor(readonly code: number) {
    super("coding");
  }
}

function field(v: unknown, limit = 200) {
  if (
    typeof v !== "string" ||
    !v.trim() ||
    v.length > limit ||
    // eslint-disable-next-line no-control-regex -- reject control and bidi override characters in native prompts
    /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(v)
  )
    throw new CodingError(400);
  return v.trim();
}

const lifetime = 14 * 86400;
// Guard both the exact consent revision and the registration in the same operation.
// Never drop an outstanding request to make room for a new one.
const store = `
if (redis.call('get',KEYS[1]) or '') ~= ARGV[1] then return 0 end
if ARGV[2] ~= '' and redis.call('hget',KEYS[2],ARGV[3]) ~= ARGV[2] then return 0 end
for i=3,4 do
  redis.call('zremrangebyscore',KEYS[i],'-inf',ARGV[6])
  if ARGV[1]=='' and redis.call('zcard',KEYS[i]) >= 200 then return 0 end
end
redis.call('set',KEYS[1],ARGV[4],'EX',ARGV[7])
for i=3,4 do
  redis.call('zadd',KEYS[i],ARGV[5],KEYS[1])
  redis.call('expire',KEYS[i],ARGV[7])
end
if ARGV[8]=='closed' then redis.call('zrem',KEYS[4],KEYS[1]) end
return 1`;

export async function codingCommand(
  redis: Redis,
  runtime: Pick<RuntimePort, "listSpaceThreads">,
  access: SpaceAccessPort | undefined,
  {
    tenant,
    sub,
    device_id,
  }: Pick<SessionTokenClaims, "tenant" | "sub" | "device_id">,
  c: Record<string, unknown>,
  scope?: unknown,
) {
  const key = (...parts: string[]) =>
    "mb:coding:" + JSON.stringify([tenant, ...parts]);
  const member = async (space: string, user: string) => {
    const m = await access?.getMember(tenant, space, user);
    return m && m.userId === user && m.spaceId === space && ["editor", "owner"].includes(m.role) ? m : undefined;
  };
  const tasks = async (index: string): Promise<Task[]> => {
    const ids = await redis.zrevrange(index, 0, 199);
    return ids.length
      ? (await redis.mget(...ids)).flatMap((x) =>
          x ? [JSON.parse(x) as Task] : [],
        )
      : [];
  };
  const inbox = (owner: string) => key("inbox", owner);
  if (c.action === "inbox") {
    const rows = await tasks(inbox(sub));
    const allowed = new Set<string>();
    await Promise.all(
      [...new Set(rows.map((t) => t.space))].map(async (s) => {
        if (await member(s, sub)) allowed.add(s);
      }),
    );
    return {
      tasks: rows
        .filter((t) => allowed.has(t.space) && t.owner === sub)
        .map(({ space, thread, state, id }) => ({ space, thread, state, id })),
    };
  }
  const space = field(scope);
  const me = await member(space, sub);
  if (!me) throw new CodingError(403);
  const catalog = key("projects", space);
  const projectView = ({ device, ...p }: Project) => ({
    ...p,
    local: p.owner === sub && device === device_id,
  });
  if (c.action === "register") {
    if (!device_id || c.provider !== "codex") throw new CodingError(403);
    const project: Project = {
      id: randomUUID(),
      provider: "codex",
      label: field(c.label, 60),
      owner: sub,
      name: me.userName || sub,
      device: device_id,
    };
    if (
      !(await redis.eval(
        "if redis.call('hlen',KEYS[1])>=100 then return 0 end return redis.call('hset',KEYS[1],ARGV[1],ARGV[2])",
        1,
        catalog,
        project.id,
        JSON.stringify(project),
      ))
    )
      throw new CodingError(409);
    return projectView(project);
  }
  if (c.action === "remove") {
    const id = field(c.project);
    const p = await redis.hget(catalog, id);
    if (!p || (JSON.parse(p).owner !== sub && me.role !== "owner"))
      throw new CodingError(403);
    await redis.hdel(catalog, id);
    return {};
  }
  const thread = field(c.thread);
  const board = key("thread", space, thread);
  if (c.action === "list") {
    const all = (await redis.hvals(catalog)).map(
      (x) => JSON.parse(x) as Project,
    );
    const projects = await Promise.all(
      all.map(async (p) =>
        (await member(space, p.owner)) ? projectView(p) : null,
      ),
    );
    return { projects: projects.filter(Boolean), tasks: await tasks(board) };
  }
  const create = c.action === "create";
  const id = create
    ? createHash("sha256")
        .update(key(space, thread, sub, field(c.request)))
        .digest("hex")
    : field(c.id);
  const task = key("task", id);
  const old = await redis.get(task);
  if (create && old) {
    const t: Task = JSON.parse(old);
    if (t.project === c.project && t.brief === c.brief) return t;
    throw new CodingError(409);
  }
  if (!create && !old) throw new CodingError(404);
  const prior: Task | undefined = old ? JSON.parse(old) : undefined;
  if (
    prior &&
    (prior.space !== space ||
      prior.thread !== thread ||
      prior.revision !== c.revision)
  )
    throw new CodingError(409);
  const project = prior?.project ?? field(c.project);
  const registration = await redis.hget(catalog, project);
  const p: Project | undefined = registration
    ? JSON.parse(registration)
    : undefined;
  const now = Date.now();
  let next: Task;
  if (!prior) {
    if (!p || !(await member(space, p.owner))) throw new CodingError(403);
    if (
      !(await runtime.listSpaceThreads(tenant, space)).some(
        (x) => x.id === thread && x.spaceId === space,
      )
    )
      throw new CodingError(404);
    next = {
      id,
      revision: 1,
      space,
      thread,
      project,
      author: sub,
      sender: me.userName || sub,
      owner: p.owner,
      recipient: p.name,
      label: p.label,
      brief: field(c.brief, 2400),
      discussion: [],
      updated: now,
      state: "queued",
    };
  } else {
    const { state, owner, author } = prior;
    next = { ...prior, revision: prior.revision + 1, updated: now };
    const developer = sub === owner;
    const device =
      developer && !!p && p.owner === sub && p.device === device_id;
    if (
      c.action === "cancel" &&
      (developer || author === sub || me.role === "owner") &&
      ["queued", "question", "running", "review"].includes(state)
    ) {
      next.state = "cancelled";
    } else if (
      c.action === "decline" &&
      developer &&
      ["queued", "question"].includes(state)
    )
      next.state = "declined";
    else if (
      !p ||
      !(await member(space, author)) ||
      !(await member(space, owner))
    )
      throw new CodingError(403);
    else if (c.action === "check" && device) return prior;
    else if (
      c.action === "ask" &&
      developer &&
      state === "queued" &&
      next.discussion.length < 8
    ) {
      next.discussion.push(field(c.text, 500));
      next.state = "question";
    } else if (
      c.action === "answer" &&
      author === sub &&
      state === "question"
    ) {
      next.discussion.push(field(c.text, 500));
      next.state = "queued";
    } else if (c.action === "start" && device && state === "queued")
      next.state = "running";
    else if (c.action === "finish" && device && state === "running")
      next.state = c.success === true ? "review" : "failed";
    else if (c.action === "publish" && device && state === "review") {
      next.result = field(c.text, 2400);
      next.state = "published";
    } else throw new CodingError(403);
  }
  const active = ["queued", "question", "running", "review"].includes(
    next.state,
  );
  if (
    !(await redis.eval(
      store,
      4,
      task,
      catalog,
      board,
      inbox(next.owner),
      old ?? "",
      registration ?? "",
      project,
      JSON.stringify(next),
      now,
      now - lifetime * 1000,
      lifetime,
      active ? "open" : "closed",
    ))
  )
    throw new CodingError(409);
  return next;
}
