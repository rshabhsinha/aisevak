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

  /** A /proc with one process, run from `cwd`. */
  async function fakeProc(cwd: string, args: string[], extra: { maps?: string; environ?: string } = {}): Promise<string> {
    const proc = await mkdtemp(join(root, "proc-"));
    await mkdir(join(proc, "1", "fd"), { recursive: true });
    await symlink(cwd, join(proc, "1", "cwd"));
    await symlink("/usr/bin/node", join(proc, "1", "exe"));
    await writeFile(join(proc, "1", "maps"), extra.maps ?? "");
    await writeFile(join(proc, "1", "environ"), extra.environ ?? "");
    await writeFile(join(proc, "1", "cmdline"), [...args, ""].join("\0"));
    return proc;
  }

  it.each([
    ["a name with a space", "my worker", "TEMP/my worker/main.cjs"],
    ["a linked temp directory", "linked", "ALIAS/linked/main.cjs"],
    ["a redirect", "tool", "TEMP/tool>/dev/null"],
    ["a pipe", "piped", "TEMP/piped|cat"],
    ["an escaped space", "spaced dir", "TEMP/spaced\\ dir/run"],
    ["quotes inside a path", "quoted dir", "cd TEMP/'quoted dir'; ls"],
    ["doubled slashes in an option", "dir", "--config=TEMP//dir/run"],
    ["a dot segment", "dotted", "TEMP/./dotted/run"],
    ["an odd name", "a;b=(c)", "TEMP/a;b=(c)/run"],
    ["a relative path", "relative", "temp/relative/run"],
    ["a relative path in an option", "relative", "--config=temp/relative/run"],
    ["a relative path in shell text", "venv", "read signal; cat temp/venv/lib/data.txt"],
    ["a quoted relative path in shell text", "my venv", "read signal; cat 'temp/my venv/data.txt'"],
    ["a partly quoted relative path", "my venv", "read signal; cat temp/'my venv'/lib/data.txt"],
    ["quotes in the middle of a name", "my venv", "read signal; cat temp/my' 'venv/lib/data.txt"],
    ["a folder the script enters later", "my venv", "read signal; cd temp; cat 'my venv/data.txt'"],
    ["a short name used later", "v1", "read signal; cd temp && ls v1"],
    ["a short name with a space", "a b", "read signal; cd temp && ls 'a b'"],
    ["a short name with a symbol", "c+d", "read signal; cd temp; ls c+d/x"],
    ["a short accented name", "é1", "read signal; cd temp; ls é1"],
    ["a short name after an escaped line break", "v1", '{"cmd":"cd temp\\nv1/run"}'],
    ["a relative path in escaped quotes", "my venv", '{"cmd":"cat \\"temp/my venv/data.txt\\""}'],
    ["an escaped relative path in shell text", "my venv", "read signal; cat temp/my\\ venv/data.txt|wc"]
  ])("finds %s on the command line", async (_label, name, argument) => {
    const temp = join(root, "temp");
    const alias = join(root, "alias");
    await mkdir(join(temp, name), { recursive: true });
    await mkdir(join(temp, "unrelated"));
    await symlink(temp, alias);
    const proc = await fakeProc(root, ["sh", argument.replace("TEMP", temp).replace("ALIAS", alias)]);
    const live = await livePathsUnder(temp, alias, proc);
    expect(live.some((path) => path === join(temp, name) || path.startsWith(join(temp, name, "/")))).toBe(true);
    expect(live.some((path) => path.startsWith(join(temp, "unrelated")))).toBe(false);
  });

  it("finds a virtualenv run by relative path or through a link, and one named in the environment", async () => {
    const temp = join(root, "temp");
    for (const name of ["venv", "venv-linked", "venv-env"]) {
      await mkdir(join(temp, name, "bin"), { recursive: true });
      await symlink(process.execPath, join(temp, name, "bin", "python"));
    }
    await symlink(join(temp, "venv-linked"), join(root, "elsewhere"));
    const proc = await fakeProc(temp, ["venv/bin/python", join(root, "elsewhere", "bin", "python")],
      { environ: `HOME=/root\0PYTHONPATH=/usr/lib:${temp}/venv-env/lib\0` });
    const live = await livePathsUnder(temp, temp, proc);
    for (const name of ["venv", "venv-linked", "venv-env"]) {
      expect(live.some((path) => path !== temp && path.startsWith(join(temp, name))), name).toBe(true);
    }
    expect(live).toContain(join(temp, "venv", "bin", "python"));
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

  it("finds relative and linked paths in environment lists, and names used from the temp directory itself", async () => {
    const temp = join(root, "temp");
    for (const name of ["relative", "linked", "inside"]) await mkdir(join(temp, name, "lib"), { recursive: true });
    await symlink(join(temp, "linked"), join(root, "elsewhere"));
    const has = (live: string[], name: string) => live.some((path) => path.startsWith(join(temp, name)));
    const fromParent = await livePathsUnder(temp, temp, await fakeProc(root, ["python3"],
      { environ: `PYTHONPATH=/usr/lib:temp/relative/lib:${root}/elsewhere/lib\0` }));
    expect([has(fromParent, "relative"), has(fromParent, "linked"), has(fromParent, "inside")]).toEqual([true, true, false]);
    const fromTemp = await livePathsUnder(temp, temp, await fakeProc(temp, ["sh", "-c", "read signal; cat inside/lib/x"]));
    expect(has(fromTemp, "inside")).toBe(true);
  });

  it.each([
    ["escaped quotes", '\\"a b\\", '],
    ["unclosed quotes", `"it's `],
    ["backslashes", "\\\\\\"],
    ["slashes and dots", "/./."],
    ["temp paths", "TEMP/some name "],
    ["entry names", "entry-name-"]
  ])("reads a long command line full of %s without blocking", async (_label, piece) => {
    const temp = join(root, "temp");
    await mkdir(join(temp, "used"), { recursive: true });
    for (let n = 0; n < 200; n += 1) await writeFile(join(temp, `entry-name-${"x".repeat(n)}${n}`), "");
    const text = piece.replace("TEMP", temp).repeat(Math.ceil(500_000 / piece.length));
    const proc = await fakeProc(root, ["node", text, `${temp}/used/x`]);
    let last = performance.now();
    let blocked = 0;
    const timer = setInterval(() => { blocked = Math.max(blocked, performance.now() - last); last = performance.now(); }, 10);
    const live = await livePathsUnder(temp, temp, proc);
    blocked = Math.max(blocked, performance.now() - last);
    clearInterval(timer);
    expect(live).toContain(join(temp, "used"));
    expect(blocked).toBeLessThan(5_000);
  }, 60_000);

  it("does not take a short name inside a longer word as used", async () => {
    const temp = join(root, "temp");
    await mkdir(join(temp, "v1"), { recursive: true });
    expect(await livePathsUnder(temp, temp, await fakeProc(root, ["sh", "-c", "ls v10 rev1 v1é"]))).toEqual([]);
  });

  it("finds a mapped file whose name holds a newline, or the characters \\\\012", async () => {
    const maps = `7f00-7f01 r--p 0 103:01 42    ${root}/a\\012b/lib.so\n`;
    const live = await livePathsUnder(root, root, await fakeProc("/", ["node"], { maps }));
    expect(live).toContain(join(root, "a\nb/lib.so"));
    expect(live).toContain(join(root, "a\\012b/lib.so"));
  });

  it("finds a loaded library with no open file", async () => {
    const proc = await fakeProc("/", ["python3"],
      { maps: `7f00-7f01 r-xp 00000000 103:01 42    ${root}/venv/lib/my lib.so\n7f02-7f03 rw-p 00000000 00:00 0 [heap]\n` });
    expect(await livePathsUnder(root, root, proc)).toEqual([join(root, "venv/lib/my lib.so")]);
  });

  it.runIf(process.platform === "linux")("finds a process's directory and the paths on its command line", async () => {
    await mkdir(join(root, "cwd"));
    await mkdir(join(root, "tool"));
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
