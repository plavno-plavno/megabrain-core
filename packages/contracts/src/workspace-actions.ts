import { z } from "zod";

const spaceId = z.string().regex(/^spc_[a-zA-Z0-9_-]{1,60}$/);
const threadId = z.string().regex(/^thr_[a-zA-Z0-9_-]{1,96}$/);
const userId = z.string().regex(/^user:[1-9]\d{0,9}$/);
const title = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\p{C}]+$/u);
const description = z.string().trim().max(1000);
const role = z.enum(["viewer", "editor", "owner"]);
const invite = z.strictObject({ userId, role });
export const WorkspaceLookup = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("spaces") }),
  z.strictObject({ op: z.literal("people"), query: z.string().trim().min(2).max(100) }),
  z.strictObject({ op: z.literal("members"), spaceId }),
  z.strictObject({ op: z.literal("threads"), spaceId }),
]);
export const WorkspaceCommand = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("create_space"),
    title,
    description: description.optional(),
    members: z.array(invite).max(20),
    threads: z.array(title).max(8).optional(),
  }),
  z.strictObject({ op: z.literal("edit_space"), spaceId, title: title.optional(), description: description.optional() }),
  z.strictObject({ op: z.literal("archive_space"), spaceId }),
  z.strictObject({
    op: z.literal("members"),
    spaceId,
    changes: z
      .array(
        z.discriminatedUnion("kind", [
          z.strictObject({ kind: z.literal("add"), userId, role }),
          z.strictObject({ kind: z.literal("role"), userId, role }),
          z.strictObject({ kind: z.literal("remove"), userId }),
        ]),
      )
      .min(1)
      .max(20),
  }),
  z.strictObject({ op: z.literal("create_thread"), spaceId, title }),
  z.strictObject({ op: z.literal("rename_thread"), spaceId, threadId, title }),
  z.strictObject({ op: z.literal("archive_thread"), spaceId, threadId }),
  z.strictObject({ op: z.literal("post_message"), spaceId, threadId, text: z.string().trim().min(1).max(2000) }),
]);
export type WorkspaceCommand = z.infer<typeof WorkspaceCommand>;
export type WorkspaceLookup = z.infer<typeof WorkspaceLookup>;
