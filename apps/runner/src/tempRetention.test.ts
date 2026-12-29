import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, lutimes, mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeStaleTemp, retentionPolicyFromEnv } from "./retention.js";
import { livePathsUnder } from "./worktreeCleanup.js";

const DAY = 86_400_000;
// A file's change time can't be set, so the sweeps run on a clock 40 days ahead:
// files made here count as untouched since their modification time or 40 days ago.
const clock = () => Date.now() + 40 * DAY;
let root: string;

beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), "temp-retention-"))); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

/** Create a file and age it and every directory above it, up to the root. */
async function file(path: string, days: number): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), "x");
  await age(path, days);
}
async function age(path: string, days: number): Promise<void> {
  const time = new Date(clock() - days * DAY);
  for (let current = join(root, path); current !== root; current = dirname(current)) await utimes(current, time, time);
}
const sweep = (live: string[] = [], inBudget = () => true) =>
  removeStaleTemp(root, 14, clock, inBudget, async () => live.map((path) => join(root, path)));

describe("temp directory retention", () => {
  it("removes what nothing changed in the window and keeps recent work, however deep", async () => {
    await file("old-review/repo/src/index.ts", 20);
    await file("old.log", 20);
    await file("recent.log", 2);
    await file("active/repo/src/deep/index.ts", 20);
    await utimes(join(root, "active/repo/src/deep/index.ts"), new Date(clock()), new Date(clock()));
    expect(await sweep()).toEqual({ removed: 2, complete: true });
    expect((await readdir(root)).sort()).toEqual(["active", "recent.log"]);
  });

  it("keeps entries a process uses and directories holding a socket", async () => {
    await file("venv/bin/tool", 20);
    await file("venv-old/bin/tool", 20);
    await mkdir(join(root, "agent"));
    const server = createServer().listen(join(root, "agent", "s"));
    await once(server, "listening");
    await age("agent/s", 20);
    try {
      expect((await sweep(["venv/bin/tool"])).removed).toBe(1);
      expect((await readdir(root)).sort()).toEqual(["agent", "venv"]);
    } finally { server.close(); }
  });

  it("keeps files that just arrived with old modification times", async () => {
    await file("unpacked/src/index.ts", 0);
    const old = new Date(Date.now() - 400 * DAY);
    for (const path of ["unpacked/src/index.ts", "unpacked/src", "unpacked"]) await utimes(join(root, path), old, old);
    expect((await removeStaleTemp(root, 14, Date.now, () => true, async () => [])).removed).toBe(0);
    expect((await sweep()).removed).toBe(1);
  });

  it("keeps an entry a process starts using during the sweep, and stops if processes can't be read", async () => {
    await file("claimed/tool", 20);
    let reads = 0;
    const claimedLater = async () => (++reads === 1 ? [] : [join(root, "claimed", "tool")]);
    expect((await removeStaleTemp(root, 14, clock, () => true, claimedLater)).removed).toBe(0);
    reads = 0;
    const unreadable = async () => { if (++reads === 1) return []; throw new Error("Cannot verify liveness of process 1"); };
    await expect(removeStaleTemp(root, 14, clock, () => true, unreadable)).rejects.toThrow("Cannot verify");
    expect(await readdir(root)).toEqual(["claimed"]);
  });

  it("keeps an entry that gets new work while processes are being read", async () => {
    await file("resumed/old.txt", 20);
    let reads = 0;
    const writeOnSecondRead = async () => {
      if (++reads === 2) await file("resumed/new.txt", 0);
      return [];
    };
    expect((await removeStaleTemp(root, 14, clock, () => true, writeOnSecondRead)).removed).toBe(0);
    expect((await readdir(join(root, "resumed"))).sort()).toEqual(["new.txt", "old.txt"]);
  });

  it("finds command-line paths with spaces, through a link, relative, or inside shell text", async () => {
    const proc = join(root, "proc");
    const temp = join(root, "temp");
    const alias = join(root, "alias");
    await file("temp/linked/main.cjs", 1);
    await file("temp/relative/main.cjs", 1);
    await symlink(temp, alias);
    await mkdir(join(proc, "1", "fd"), { recursive: true });
    await symlink(root, join(proc, "1", "cwd"));
    await symlink("/usr/bin/node", join(proc, "1", "exe"));
    await writeFile(join(proc, "1", "maps"), "");
    await writeFile(join(proc, "1", "cmdline"), ["node", `${temp}/my worker/main.cjs`, `${alias}/linked/main.cjs`,
      "temp/relative/main.cjs", `cd ${temp}/shell; ls "${alias}/quoted"`, ""].join("\0"));
    const live = await livePathsUnder(temp, alias, proc);
    for (const name of ["my worker", "linked", "relative/main.cjs", "shell", "quoted"]) expect(live).toContain(join(temp, name));
  });

  it("removes a link without touching its target", async () => {
    await file("target/keep.txt", 2);
    await mkdir(join(root, "links"));
    await symlink(join(root, "target"), join(root, "links", "target"));
    const old = new Date(clock() - 20 * DAY);
    await lutimes(join(root, "links", "target"), old, old);
    await utimes(join(root, "links"), old, old);
    expect((await sweep()).removed).toBe(1);
    expect((await lstat(join(root, "target", "keep.txt"))).isFile()).toBe(true);
  });

  it("checks a kept entry again once its latest change leaves the window", async () => {
    await file("kept/a.txt", 10);
    expect((await sweep()).removed).toBe(0);
    const later = (days: number) => removeStaleTemp(root, 14, () => clock() + days * DAY, () => true, async () => []);
    expect((await later(3)).removed).toBe(0);
    expect((await later(5)).removed).toBe(1);
  });

  it("stops when out of budget, and does nothing unless enabled", async () => {
    await file("old.log", 20);
    expect(await sweep([], () => false)).toEqual({ removed: 0, complete: false });
    expect(await removeStaleTemp(root, 0, Date.now)).toEqual({ removed: 0, complete: true });
    expect(retentionPolicyFromEnv({}).tempDays).toBe(0);
    expect(retentionPolicyFromEnv({ AISEVAK_TEMP_RETENTION_DAYS: "14" }).tempDays).toBe(14);
    expect(await readdir(root)).toEqual(["old.log"]);
  });

  it("finds a loaded library with no open file", async () => {
    const proc = join(root, "proc");
    await mkdir(join(proc, "1", "fd"), { recursive: true });
    await symlink("/", join(proc, "1", "cwd"));
    await symlink("/usr/bin/python3", join(proc, "1", "exe"));
    await writeFile(join(proc, "1", "cmdline"), "python3\0");
    await writeFile(join(proc, "1", "maps"), `7f00-7f01 r-xp 00000000 103:01 42    ${root}/venv/lib/my lib.so\n7f02-7f03 rw-p 00000000 00:00 0 [heap]\n`);
    expect(await livePathsUnder(root, root, proc)).toEqual([join(root, "venv/lib/my lib.so")]);
  });

  it.runIf(process.platform === "linux")("finds a process's directory and the paths on its command line", async () => {
    await mkdir(join(root, "cwd"));
    const child = spawn(process.execPath, ["-e", "console.log(1); setInterval(() => {}, 1000)", "--", `--config=${root}/tool/config.json`],
      { cwd: join(root, "cwd"), stdio: ["ignore", "pipe", "ignore"] });
    try {
      await once(child.stdout!, "data");
      const live = await livePathsUnder(root);
      expect(live).toContain(join(root, "cwd"));
      expect(live).toContain(join(root, "tool"));
    } finally { child.kill("SIGKILL"); }
  }, 30_000);
});
