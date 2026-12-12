import { DocxKitError } from "./errors.js";
import {
  DocBlueprint,
  DocPatchOp,
  DocTableBlock,
  parseBlueprint,
  type DocBlueprintInput,
  type DocPatchOpInput,
} from "./schema.js";

/**
 * Atomically validates and applies a sequence of patch operations to a `DocBlueprint`.
 * Never mutates the input blueprint; if any operation fails or produces an invalid document,
 * throws `DocxKitError` (`BLOCK_NOT_FOUND` or `INVALID_PATCH`) with zero partial mutations.
 */
export function applyDocPatch(
  blueprint: DocBlueprint | DocBlueprintInput,
  ops: readonly DocPatchOpInput[],
): DocBlueprint {
  const base = parseBlueprint(blueprint);
  const parsedOps: DocPatchOp[] = [];
  for (let i = 0; i < ops.length; i += 1) {
    const res = DocPatchOp.safeParse(ops[i]);
    if (!res.success) {
      const issue = res.error.issues[0];
      const path = issue?.path.length ? issue.path.join(".") : "op";
      throw new DocxKitError("INVALID_PATCH", `ops[${i}].${path}: ${issue?.message ?? "invalid patch operation"}`, {
        opIndex: i,
        issues: res.error.issues,
      });
    }
    parsedOps.push(res.data);
  }

  const draft = structuredClone(base);

  const findBlockIndex = (blockId: string, opIndex: number): number => {
    const idx = draft.blocks.findIndex((b) => b.id === blockId);
    if (idx < 0) {
      throw new DocxKitError("BLOCK_NOT_FOUND", `ops[${opIndex}]: block "${blockId}" not found`, {
        opIndex,
        blockId,
      });
    }
    return idx;
  };

  for (let i = 0; i < parsedOps.length; i += 1) {
    const op = parsedOps[i]!;
    switch (op.op) {
      case "replace_section": {
        const idx = findBlockIndex(op.blockId, i);
        const target = draft.blocks[idx]!;
        if (target.type !== "heading") {
          throw new DocxKitError(
            "INVALID_PATCH",
            `ops[${i}]: replace_section target "${op.blockId}" must be a heading block (got "${target.type}")`,
            { opIndex: i, blockId: op.blockId },
          );
        }
        let endIdx = draft.blocks.length;
        for (let j = idx + 1; j < draft.blocks.length; j += 1) {
          const candidate = draft.blocks[j]!;
          if (candidate.type === "heading" && candidate.level <= target.level) {
            endIdx = j;
            break;
          }
        }
        const startIdx = op.includeHeading ? idx : idx + 1;
        draft.blocks.splice(startIdx, endIdx - startIdx, ...structuredClone(op.blocks));
        break;
      }
      case "replace_block": {
        const idx = findBlockIndex(op.blockId, i);
        draft.blocks[idx] = structuredClone(op.block);
        break;
      }
      case "insert_after": {
        const idx = findBlockIndex(op.blockId, i);
        draft.blocks.splice(idx + 1, 0, ...structuredClone(op.blocks));
        break;
      }
      case "insert_before": {
        const idx = findBlockIndex(op.blockId, i);
        draft.blocks.splice(idx, 0, ...structuredClone(op.blocks));
        break;
      }
      case "append": {
        draft.blocks.push(...structuredClone(op.blocks));
        break;
      }
      case "delete_block": {
        const idx = findBlockIndex(op.blockId, i);
        if (draft.blocks.length <= 1) {
          throw new DocxKitError("INVALID_PATCH", `ops[${i}]: cannot delete the last remaining block`, {
            opIndex: i,
            blockId: op.blockId,
          });
        }
        draft.blocks.splice(idx, 1);
        break;
      }
      case "update_table": {
        const idx = findBlockIndex(op.blockId, i);
        const target = draft.blocks[idx]!;
        if (target.type !== "table") {
          throw new DocxKitError(
            "INVALID_PATCH",
            `ops[${i}]: update_table target "${op.blockId}" must be a table block (got "${target.type}")`,
            { opIndex: i, blockId: op.blockId },
          );
        }
        const table = structuredClone(target);
        switch (op.action) {
          case "setCell": {
            const row = table.rows[op.rowIndex!];
            if (!row) {
              throw new DocxKitError("INVALID_PATCH", `ops[${i}]: rowIndex ${op.rowIndex} out of bounds`, {
                opIndex: i,
                rowIndex: op.rowIndex,
              });
            }
            if (op.colIndex! >= row.cells.length) {
              throw new DocxKitError("INVALID_PATCH", `ops[${i}]: colIndex ${op.colIndex} out of bounds`, {
                opIndex: i,
                colIndex: op.colIndex,
              });
            }
            row.cells[op.colIndex!] = structuredClone(op.cell!);
            break;
          }
          case "replaceRow": {
            if (op.rowIndex! >= table.rows.length) {
              throw new DocxKitError("INVALID_PATCH", `ops[${i}]: rowIndex ${op.rowIndex} out of bounds`, {
                opIndex: i,
                rowIndex: op.rowIndex,
              });
            }
            table.rows[op.rowIndex!] = structuredClone(op.row!);
            break;
          }
          case "appendRows": {
            table.rows.push(...structuredClone(op.rows!));
            break;
          }
          case "deleteRow": {
            if (op.rowIndex! >= table.rows.length) {
              throw new DocxKitError("INVALID_PATCH", `ops[${i}]: rowIndex ${op.rowIndex} out of bounds`, {
                opIndex: i,
                rowIndex: op.rowIndex,
              });
            }
            if (table.rows.length <= 1) {
              throw new DocxKitError("INVALID_PATCH", `ops[${i}]: cannot delete the last remaining row of table`, {
                opIndex: i,
              });
            }
            table.rows.splice(op.rowIndex!, 1);
            break;
          }
          case "replaceTable": {
            table.columns = structuredClone(op.columns!);
            table.rows = structuredClone(op.rows!);
            if (op.headerRow !== undefined) table.headerRow = op.headerRow;
            if (op.caption !== undefined) table.caption = op.caption;
            break;
          }
        }
        const checkedTable = DocTableBlock.safeParse(table);
        if (!checkedTable.success) {
          const issue = checkedTable.error.issues[0];
          throw new DocxKitError("INVALID_PATCH", `ops[${i}]: invalid table after update: ${issue?.message ?? "invalid"}`, {
            opIndex: i,
            issues: checkedTable.error.issues,
          });
        }
        draft.blocks[idx] = checkedTable.data;
        break;
      }
      case "set_meta": {
        draft.meta = { ...draft.meta, ...op.meta };
        break;
      }
      case "set_page": {
        draft.page = { ...draft.page, ...op.page };
        break;
      }
      case "set_header_footer": {
        draft.headerFooter = { ...draft.headerFooter, ...op.headerFooter };
        break;
      }
      case "set_theme": {
        draft.theme = op.theme;
        break;
      }
    }
  }

  const finalCheck = DocBlueprint.safeParse(draft);
  if (!finalCheck.success) {
    const issue = finalCheck.error.issues[0];
    const path = issue?.path.length ? issue.path.join(".") : "blueprint";
    throw new DocxKitError("INVALID_PATCH", `patched document invalid at ${path}: ${issue?.message ?? "invalid"}`, {
      issues: finalCheck.error.issues,
    });
  }
  return finalCheck.data;
}
