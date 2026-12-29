import { chmod, mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pruneHeartbeatRollouts } from "./heartbeatRollouts.js";

const DAY = 24 * 60 * 60 * 1000;
let home: string | undefined;

afterEach(async () => {
  if (home) await rm(home, { recursive: true, force: true });
  home = undefined;
});

async function file(path: string, ageMs: number, now: number): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, "{}\n");
  const time = new Date(now - ageMs);
  await utimes(path, time, time);
}

describe("heartbeat rollout retention", () => {
  it("removes rollouts past retention and their emptied day folders, keeping recent ones and other files", async () => {
    home = await mkdtemp(join(tmpdir(), "heartbeat-rollouts-"));
    const now = Date.now();
    const oldDay = join(home, "sessions", "2026", "10", "10");
    const newDay = join(home, "sessions", "2026", "10", "20");
    await file(join(oldDay, "rollout-old.jsonl"), 10 * DAY, now);
    await file(join(newDay, "rollout-new.jsonl"), DAY, now);
    await file(join(newDay, "notes.txt"), 10 * DAY, now);

    expect(await pruneHeartbeatRollouts(home, now)).toBe(1);
    expect(await readdir(join(home, "sessions", "2026", "10"))).toEqual(["20"]);
    expect((await readdir(newDay)).sort()).toEqual(["notes.txt", "rollout-new.jsonl"]);
  });

  it("removes old Claude Code transcripts with their session folders, keeping recent ones and memory", async () => {
    home = await mkdtemp(join(tmpdir(), "heartbeat-rollouts-"));
    const now = Date.now();
    const project = join(home, ".claude", "projects", "-srv-aisevak");
    const old = "11111111-1111-4111-8111-111111111111";
    const recent = "22222222-2222-4222-8222-222222222222";
    await file(join(project, `${old}.jsonl`), 10 * DAY, now);
    await file(join(project, old, "subagents", "agent-1.jsonl"), 10 * DAY, now);
    await file(join(project, `${recent}.jsonl`), DAY, now);
    await file(join(project, recent, "subagents", "agent-1.jsonl"), 10 * DAY, now);
    await file(join(project, "memory", "MEMORY.md"), 30 * DAY, now);
    await file(join(project, "notes.jsonl"), 30 * DAY, now);

    expect(await pruneHeartbeatRollouts(home, now)).toBe(1);
    expect((await readdir(project)).sort()).toEqual([recent, `${recent}.jsonl`, "memory", "notes.jsonl"].sort());
    expect(await readdir(join(project, "memory"))).toEqual(["MEMORY.md"]);
  });

  it.skipIf(process.getuid?.() === 0)("prunes the other projects when one can't be read", async () => {
    home = await mkdtemp(join(tmpdir(), "heartbeat-rollouts-"));
    const now = Date.now();
    const projects = join(home, ".claude", "projects");
    const name = "11111111-1111-4111-8111-111111111111.jsonl";
    for (const project of ["a", "b", "c"]) await file(join(projects, project, name), 10 * DAY, now);
    await chmod(join(projects, "b"), 0o000);
    try { expect(await pruneHeartbeatRollouts(home, now)).toBe(2); }
    finally { await chmod(join(projects, "b"), 0o700); }
    expect(await readdir(join(projects, "b"))).toEqual([name]);
  });

  it.skipIf(process.getuid?.() === 0)("prunes the other transcripts when one's session folder can't be removed", async () => {
    home = await mkdtemp(join(tmpdir(), "heartbeat-rollouts-"));
    const now = Date.now();
    const project = join(home, ".claude", "projects", "a");
    const ids = [1, 2, 3].map((n) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`);
    for (const id of ids) await file(join(project, `${id}.jsonl`), 10 * DAY, now);
    const locked = join(project, ids[1]!);
    await file(join(locked, "subagents", "agent.jsonl"), 10 * DAY, now);
    await chmod(join(locked, "subagents"), 0o500);
    try { expect(await pruneHeartbeatRollouts(home, now)).toBe(2); }
    finally { await chmod(join(locked, "subagents"), 0o700); }
    expect((await readdir(project)).sort()).toEqual([ids[1], `${ids[1]}.jsonl`]);
  });

  it("does nothing when the home has no sessions yet", async () => {
    home = await mkdtemp(join(tmpdir(), "heartbeat-rollouts-"));
    expect(await pruneHeartbeatRollouts(home)).toBe(0);
  });
});
