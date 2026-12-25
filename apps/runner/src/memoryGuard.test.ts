import { execFileSync } from "node:child_process";
import { closeSync, constants, openSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkMemory, hasReleasedMemory, limitedCgroupDir, MEMORY_GUARD_SETTLE_MS, startMemoryGuard } from "./memoryGuard.js";

const MB = 1024 * 1024;
let root: string;

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "memory-guard-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function host(anonMb: number, processes: Record<number, [string, number]>, max = String(1000 * MB)) {
  await writeFile(join(root, "memory.max"), `${max}\n`);
  await writeFile(join(root, "memory.stat"), `anon ${anonMb * MB}\nfile ${900 * MB}\nanon_thp 0\n`);
  await writeFile(join(root, "cgroup.procs"), `${Object.keys(processes).join("\n")}\n`);
  for (const [pid, [name, rssMb]] of Object.entries(processes)) {
    await mkdir(join(root, pid), { recursive: true });
    await writeFile(join(root, pid, "status"), `Name:\t${name}\nVmRSS:\t  999999999 kB\nRssAnon:\t  ${rssMb * 1024} kB\n`);
  }
  const kill = vi.fn();
  return { kill, check: () => checkMemory({ cgroupDir: root, procRoot: root, protectedPids: [1], kill }) };
}

describe("checkMemory", () => {
  it("leaves processes alone below the threshold, however much file cache is used", async () => {
    const { kill, check } = await host(799, { 2: ["python3", 700] });
    expect(check()).toBeNull();
    expect(kill).not.toHaveBeenCalled();
  });

  it("stops only the largest process at the threshold", async () => {
    const { kill, check } = await host(800, { 2: ["claude", 90], 3: ["python3", 600], 4: ["rustc", 550] });
    expect(check()?.victim).toEqual({ pid: 3, name: "python3", bytes: 600 * MB });
    expect(kill.mock.calls).toEqual([[3]]);
  });

  it("never stops the runner or a process too small to be the cause", async () => {
    const { kill, check } = await host(950, { 1: ["node", 800], 2: ["claude", 150] });
    expect(check()?.victim).toBeNull();
    expect(kill).not.toHaveBeenCalled();
  });

  it("skips a process that exited after it was listed", async () => {
    const { kill, check } = await host(900, { 3: ["python3", 600] });
    await writeFile(join(root, "cgroup.procs"), "2\n3\n");
    check();
    expect(kill.mock.calls).toEqual([[3]]);
  });

  it("accepts a victim that exits before the signal, and reports other failures", async () => {
    const { kill, check } = await host(900, { 3: ["python3", 600] });
    kill.mockImplementationOnce(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
    expect(check()?.victim?.pid).toBe(3);
    kill.mockImplementationOnce(() => { throw Object.assign(new Error("denied"), { code: "EPERM" }); });
    expect(() => check()).toThrow("denied");
  });

  it("does nothing when the limit is removed", async () => {
    const { kill, check } = await host(900, { 3: ["python3", 600] }, "max");
    expect(check()).toBeNull();
    expect(kill).not.toHaveBeenCalled();
  });
});

describe.runIf(process.platform === "linux")("checkMemory during a disk stall", () => {
  it("still stops the process when every file thread is blocked", async () => {
    const { kill, check } = await host(900, { 3: ["python3", 600] });
    const fifos = Array.from({ length: Number(process.env.UV_THREADPOOL_SIZE) || 4 }, (_, i) => join(root, `fifo${i}`));
    execFileSync("mkfifo", fifos);
    // Opening a FIFO that has no writer blocks its file thread.
    const reads = fifos.map((fifo) => readFile(fifo));
    let poolFree = false;
    const probe = stat(root).then(() => { poolFree = true; });
    try {
      await Promise.race([check(), new Promise((resolve) => setTimeout(resolve, 300))]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(poolFree).toBe(false);
      expect(kill.mock.calls).toEqual([[3]]);
    } finally {
      const writers = fifos.map((fifo) => openSync(fifo, constants.O_RDWR));
      await new Promise((resolve) => setTimeout(resolve, 50));
      writers.forEach((fd) => closeSync(fd));
      await Promise.all([...reads, probe]);
    }
  });
});

describe("limitedCgroupDir", () => {
  it("finds the service's cgroup only when it has a memory limit", async () => {
    await mkdir(join(root, "self"));
    await writeFile(join(root, "self/cgroup"), "0::/runner.service\n");
    await mkdir(join(root, "runner.service"));
    await writeFile(join(root, "runner.service/memory.max"), "max\n");
    expect(limitedCgroupDir(root, root)).toBeNull();
    await writeFile(join(root, "runner.service/memory.max"), "5905580032\n");
    expect(limitedCgroupDir(root, root)).toBe(join(root, "runner.service"));
  });
});

describe("hasReleasedMemory", () => {
  it("is true only once the process is gone or is a zombie with no other threads", async () => {
    const status = (state: string, threads: number) => writeFile(join(root, "3/status"), `Name:\tpython3\nState:\t${state}\nThreads:\t${threads}\n`);
    expect(hasReleasedMemory(3, root)).toBe(true);
    await mkdir(join(root, "3"));
    await status("R (running)", 1);
    expect(hasReleasedMemory(3, root)).toBe(false);
    await status("Z (zombie)", 4);
    expect(hasReleasedMemory(3, root)).toBe(false);
    await status("Z (zombie)", 1);
    expect(hasReleasedMemory(3, root)).toBe(true);
  });
});

describe.runIf(process.platform === "linux")("startMemoryGuard", () => {
  const start = (released: () => boolean) => {
    const check = vi.fn(() => ({ usedBytes: 900 * MB, limitBytes: 1000 * MB, victim: { pid: 3, name: "python3", bytes: 600 * MB } }));
    return { check, stop: startMemoryGuard(250, () => root, check, released) };
  };
  let log: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.useFakeTimers();
    log = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    log.mockRestore();
    vi.useRealTimers();
  });

  it("checks again as soon as the stopped process has released its memory", () => {
    let released = false;
    const { check, stop } = start(() => released);
    vi.advanceTimersByTime(1_000);
    expect(check).toHaveBeenCalledTimes(1);
    released = true;
    vi.advanceTimersByTime(250);
    expect(check).toHaveBeenCalledTimes(2);
    stop();
    vi.advanceTimersByTime(20_000);
    expect(check).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0]?.[0]).toBe("Memory guard stopped python3 (pid 3, 600 MB): 900 MB of 1000 MB in use");
  });

  it("stops waiting after the limit if the memory is never released", () => {
    const { check, stop } = start(() => false);
    vi.advanceTimersByTime(250 + MEMORY_GUARD_SETTLE_MS - 1);
    expect(check).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(check).toHaveBeenCalledTimes(2);
    stop();
  });
});
