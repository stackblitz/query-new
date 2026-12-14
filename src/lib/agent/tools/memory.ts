import { db } from '@/lib/db';
import { agentMemories, profiles } from '@/lib/db/schema';
import { eq, and, isNull, like } from 'drizzle-orm';

export interface MemoryCommand {
  command: 'view' | 'create' | 'str_replace' | 'insert' | 'delete' | 'rename';
  path: string;
  // create
  file_text?: string;
  // str_replace
  old_str?: string;
  new_str?: string;
  // insert
  insert_line?: number;
  insert_text?: string;
  // rename
  old_path?: string;
  new_path?: string;
}

function validatePath(path: string): string {
  // Must start with /memories
  if (!path.startsWith('/memories')) {
    throw new Error('Path must start with /memories');
  }
  // No path traversal
  if (path.includes('..')) {
    throw new Error('Path traversal (..) is not allowed');
  }
  return path;
}

function addLineNumbers(content: string): string {
  return content
    .split('\n')
    .map((line, i) => `${String(i + 1).padStart(4)}│ ${line}`)
    .join('\n');
}

// A unique violation on (user_id, org_id, path): the path already exists in this
// org (a racing create, or a rename onto an existing path).
function isPathTaken(err: unknown): boolean {
  const code = (e: unknown) => (e as { code?: string } | null)?.code;
  return code(err) === '23505' || code((err as { cause?: unknown } | null)?.cause) === '23505';
}

const pathTaken = (path: string) => `Error: File already exists at ${path}. Use a different path.`;

export const MEMORY_READ_ONLY = 'Error: memory is read-only in this run, so nothing was saved. Continue without saving.';

/**
 * `orgId` is the run's org: every read and write stays inside it. `readOnly`
 * (eval, workflow and paper runs, surfaceWritesMemories) refuses every command but view.
 */
export async function executeMemoryCommand(
  userId: string,
  orgId: string,
  command: MemoryCommand,
  opts: { readOnly?: boolean } = {},
): Promise<string> {
  if (opts.readOnly && command.command !== 'view') return MEMORY_READ_ONLY;
  try {
    const path = validatePath(command.path);

    switch (command.command) {
      case 'view': {
        // Check if it's a directory (ends with / or is exactly /memories)
        const isDirectory = path.endsWith('/') || path === '/memories';
        if (isDirectory) {
          const prefix = path.endsWith('/') ? path : path + '/';
          const rows = await db
            .select({ path: agentMemories.path })
            .from(agentMemories)
            .where(and(eq(agentMemories.orgId, orgId), eq(agentMemories.userId, userId), like(agentMemories.path, `${prefix}%`)));

          if (rows.length === 0) {
            return `Directory ${path} is empty or does not exist.`;
          }

          const listing = rows.map((r) => r.path).join('\n');
          return `Contents of ${path}:\n${listing}`;
        }

        // File view
        const [row] = await db
          .select({ content: agentMemories.content })
          .from(agentMemories)
          .where(and(eq(agentMemories.orgId, orgId), eq(agentMemories.userId, userId), eq(agentMemories.path, path)));

        if (!row) {
          return `File not found: ${path}`;
        }
        return addLineNumbers(row.content);
      }

      case 'create': {
        if (!command.file_text) {
          return 'Error: file_text is required for create command';
        }

        // Check if exists
        const [existing] = await db
          .select({ id: agentMemories.id })
          .from(agentMemories)
          .where(and(eq(agentMemories.orgId, orgId), eq(agentMemories.userId, userId), eq(agentMemories.path, path)));

        if (existing) {
          return `Error: File already exists at ${path}. Use str_replace to modify it.`;
        }

        const fileText = command.file_text;
        let created: boolean;
        try {
          created = await db.transaction(async (tx) => {
            // A run can outlive its author's account deletion, which deletes their memories
            // holding the profile row FOR UPDATE; FOR SHARE waits for it, then sees deleted_at.
            const [author] = await tx
              .select({ id: profiles.id })
              .from(profiles)
              .where(and(eq(profiles.id, userId), isNull(profiles.deletedAt)))
              .for('share');
            if (!author) return false;
            await tx.insert(agentMemories).values({
              orgId,
              userId,
              path,
              content: fileText,
            });
            return true;
          });
        } catch (err) {
          if (isPathTaken(err)) return pathTaken(path);
          throw err;
        }
        if (!created) return 'Error: this account has been deleted, so nothing can be saved to its memory.';

        return `Created ${path}`;
      }

      case 'str_replace': {
        if (!command.old_str || command.new_str === undefined) {
          return 'Error: old_str and new_str are required for str_replace command';
        }

        const [row] = await db
          .select({ content: agentMemories.content })
          .from(agentMemories)
          .where(and(eq(agentMemories.orgId, orgId), eq(agentMemories.userId, userId), eq(agentMemories.path, path)));

        if (!row) {
          return `File not found: ${path}`;
        }

        if (!row.content.includes(command.old_str)) {
          return `Error: old_str not found in ${path}`;
        }

        const newContent = row.content.replace(command.old_str, command.new_str);

        await db
          .update(agentMemories)
          .set({ content: newContent, updatedAt: new Date() })
          .where(and(eq(agentMemories.orgId, orgId), eq(agentMemories.userId, userId), eq(agentMemories.path, path)));

        return `Updated ${path}`;
      }

      case 'insert': {
        const textToInsert = command.insert_text ?? command.new_str;
        if (command.insert_line === undefined || !textToInsert) {
          return 'Error: insert_line and insert_text are required for insert command';
        }

        const [row] = await db
          .select({ content: agentMemories.content })
          .from(agentMemories)
          .where(and(eq(agentMemories.orgId, orgId), eq(agentMemories.userId, userId), eq(agentMemories.path, path)));

        if (!row) {
          return `File not found: ${path}`;
        }

        const lines = row.content.split('\n');
        const insertIdx = Math.max(0, Math.min(command.insert_line, lines.length));
        lines.splice(insertIdx, 0, textToInsert);
        const newContent = lines.join('\n');

        await db
          .update(agentMemories)
          .set({ content: newContent, updatedAt: new Date() })
          .where(and(eq(agentMemories.orgId, orgId), eq(agentMemories.userId, userId), eq(agentMemories.path, path)));

        return `Inserted at line ${command.insert_line} in ${path}`;
      }

      case 'delete': {
        await db
          .delete(agentMemories)
          .where(and(eq(agentMemories.orgId, orgId), eq(agentMemories.userId, userId), eq(agentMemories.path, path)));

        return `Deleted ${path}`;
      }

      case 'rename': {
        if (!command.new_path) {
          return 'Error: new_path is required for rename command';
        }

        const newPath = validatePath(command.new_path);

        try {
          await db
            .update(agentMemories)
            .set({ path: newPath, updatedAt: new Date() })
            .where(and(eq(agentMemories.orgId, orgId), eq(agentMemories.userId, userId), eq(agentMemories.path, path)));
        } catch (err) {
          if (isPathTaken(err)) return pathTaken(newPath);
          throw err;
        }

        return `Renamed ${path} to ${newPath}`;
      }

      default:
        return `Unknown command: ${command.command}`;
    }
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : 'Memory operation failed'}`;
  }
}
