import { readFile } from "node:fs/promises";
import { join } from "node:path";

// Agent tools share the runner's memory cgroup. When one of them fills it, the
// kernel first evicts every program's file pages, so the runner and all turns
// stall on disk reads for minutes before the OOM killer acts. The guard stops
// the largest process while there is still room to keep running.
export const MEMORY_GUARD_INTERVAL_MS = 1_000;
// Share of the limit that anonymous memory may use; the rest keeps programs'
// own file pages in memory.
export const MEMORY_GUARD_RATIO = 0.8;
// Smaller processes are not the cause, and most of them are harnesses.
export const MEMORY_GUARD_MIN_VICTIM_BYTES = 512 * 1024 * 1024;
// A killed process can take seconds to release its memory. Checking again too
// soon would blame the next largest process, which did nothing wrong.
export const MEMORY_GUARD_SETTLE_MS = 5_000;
const REPORT_INTERVAL_MS = 60_000;

export interface MemoryGuardOptions {
  cgroupDir: string;
  procRoot?: string;
  protectedPids?: number[];
  kill?: (pid: number) => void;
}

export interface MemoryGuardResult {
  usedBytes: number;
  limitBytes: number;
  victim: { pid: number; name: string; bytes: number } | null;
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    // Processes exit while they are being read.
    return null;
  }
}

function statusKb(status: string, field: string): number {
  return Number(new RegExp(`^${field}:\\s+(\\d+)`, "m").exec(status)?.[1] ?? 0);
}

// The cgroup v2 directory of this process, or null when it has no memory limit.
export async function limitedCgroupDir(procRoot = "/proc", cgroupRoot = "/sys/fs/cgroup"): Promise<string | null> {
  const path = /^0::(\/.*)$/m.exec((await readOptional(join(procRoot, "self/cgroup"))) ?? "")?.[1];
  if (!path) return null;
  const dir = join(cgroupRoot, path);
  const limit = Number((await readOptional(join(dir, "memory.max")))?.trim());
  return Number.isFinite(limit) && limit > 0 ? dir : null;
}

// Returns null while memory is fine. Over the threshold, kills the largest
// process in the cgroup; victim is null when none is large enough to blame.
export async function checkMemory(options: MemoryGuardOptions): Promise<MemoryGuardResult | null> {
  const { cgroupDir, procRoot = "/proc", protectedPids = [process.pid, process.ppid] } = options;
  const kill = options.kill ?? ((pid: number) => { process.kill(pid, "SIGKILL"); });
  // Read every time: the limit can change while the runner is up.
  const limitBytes = Number((await readOptional(join(cgroupDir, "memory.max")))?.trim());
  const usedBytes = Number(/^anon (\d+)$/m.exec((await readOptional(join(cgroupDir, "memory.stat"))) ?? "")?.[1]);
  if (!(limitBytes > 0) || !Number.isFinite(limitBytes) || !(usedBytes >= limitBytes * MEMORY_GUARD_RATIO)) return null;

  let victim: MemoryGuardResult["victim"] = null;
  const pids = ((await readOptional(join(cgroupDir, "cgroup.procs"))) ?? "").split("\n").filter(Boolean).map(Number);
  for (const pid of pids) {
    if (protectedPids.includes(pid)) continue;
    const status = await readOptional(join(procRoot, String(pid), "status"));
    if (!status) continue;
    const bytes = statusKb(status, "RssAnon") * 1024;
    if (bytes < MEMORY_GUARD_MIN_VICTIM_BYTES || (victim && bytes <= victim.bytes)) continue;
    victim = { pid, name: /^Name:\s+(.+)$/m.exec(status)?.[1] ?? "unknown", bytes };
  }
  if (victim) {
    try {
      kill(victim.pid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  return { usedBytes, limitBytes, victim };
}

const mb = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;

export async function startMemoryGuard(
  intervalMs = MEMORY_GUARD_INTERVAL_MS,
  findCgroupDir: () => Promise<string | null> = limitedCgroupDir,
  check: (options: MemoryGuardOptions) => Promise<MemoryGuardResult | null> = checkMemory
): Promise<() => void> {
  if (process.platform !== "linux") return () => {};
  const cgroupDir = await findCgroupDir();
  if (!cgroupDir) {
    console.info("Memory guard is off: the runner's service has no memory limit");
    return () => {};
  }
  let busy = false;
  let nextReportAt = 0;
  let nextCheckAt = 0;
  const timer = setInterval(() => {
    if (busy || Date.now() < nextCheckAt) return;
    busy = true;
    check({ cgroupDir })
      .then((result) => {
        if (!result) return;
        const usage = `${mb(result.usedBytes)} of ${mb(result.limitBytes)} in use`;
        // The name only: a command line can hold secrets.
        if (result.victim) {
          nextCheckAt = Date.now() + MEMORY_GUARD_SETTLE_MS;
          console.error(`Memory guard stopped ${result.victim.name} (pid ${result.victim.pid}, ${mb(result.victim.bytes)}): ${usage}`);
        } else if (Date.now() >= nextReportAt) {
          nextReportAt = Date.now() + REPORT_INTERVAL_MS;
          console.error(`Memory guard: ${usage}, and no single process is large enough to stop`);
        }
      })
      .catch((error) => console.error("Memory guard failed", error))
      .finally(() => { busy = false; });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
