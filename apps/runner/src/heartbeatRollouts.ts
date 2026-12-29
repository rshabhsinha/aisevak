import type { Dirent } from "node:fs";
import { readdir, rm, rmdir, stat } from "node:fs/promises";
import { join } from "node:path";

// Every dispatcher heartbeat starts a fresh conversation, so nothing resumes an
// old heartbeat transcript; a few days are kept for debugging. Codex writes
// them under sessions/, Claude Code under .claude/projects/<project>/.
export const HEARTBEAT_ROLLOUT_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;

export async function pruneHeartbeatRollouts(
  codexHome: string,
  now = Date.now(),
  retentionMs = HEARTBEAT_ROLLOUT_RETENTION_MS
): Promise<number> {
  const cutoffMs = now - retentionMs;
  return await pruneRollouts(join(codexHome, "sessions"), cutoffMs, false)
    + await pruneClaudeTranscripts(join(codexHome, ".claude", "projects"), cutoffMs);
}

const CLAUDE_TRANSCRIPT = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/;

/** Only session files are removed: a project folder also holds the agent's memory. */
async function pruneClaudeTranscripts(projectsDir: string, cutoffMs: number): Promise<number> {
  let removed = 0;
  for (const project of await entriesOf(projectsDir)) {
    if (!project.isDirectory()) continue;
    const dir = join(projectsDir, project.name);
    // One project or transcript that fails must not keep the others.
    const warn = (path: string, error: unknown) =>
      console.warn(`Could not prune heartbeat transcripts in ${path}: ${error instanceof Error ? error.message : String(error)}`);
    const entries = await entriesOf(dir).catch((error: unknown) => { warn(dir, error); return []; });
    for (const entry of entries) {
      const session = CLAUDE_TRANSCRIPT.exec(entry.name)?.[1];
      if (!session || !entry.isFile()) continue;
      const path = join(dir, entry.name);
      try {
        if ((await stat(path)).mtimeMs >= cutoffMs) continue;
        // The session's subagent transcripts and tool output sit beside it. They
        // go first, so a failure leaves the transcript for the next attempt.
        await rm(join(dir, session), { recursive: true, force: true });
        await rm(path, { force: true });
        removed += 1;
      } catch (error) {
        warn(path, error);
      }
    }
  }
  return removed;
}

async function entriesOf(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function pruneRollouts(dir: string, cutoffMs: number, removeIfEmpty: boolean): Promise<number> {
  let removed = 0;
  for (const entry of await entriesOf(dir)) {
    const path = join(dir, entry.name);
    // Dirent never reports a symlink as a directory or file, so links are left alone.
    if (entry.isDirectory()) removed += await pruneRollouts(path, cutoffMs, true);
    else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name) && (await stat(path)).mtimeMs < cutoffMs) {
      await rm(path, { force: true });
      removed += 1;
    }
  }
  // rmdir only succeeds on an empty directory.
  if (removeIfEmpty) await rmdir(dir).catch(() => undefined);
  return removed;
}
