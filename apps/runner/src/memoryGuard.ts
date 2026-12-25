import { readFileSync } from "node:fs";
import { join } from "node:path";

// Agent tools share the runner's memory cgroup. When one of them fills it, the
// kernel first evicts every program's file pages, so the runner and all turns
// stall on disk reads for minutes before the OOM killer acts. The guard stops
// the largest process while there is still room to keep running.
// A large JSON parse can take a gigabyte in about a second, so look often. A
// check costs well under a millisecond while memory is fine.
export const MEMORY_GUARD_INTERVAL_MS = 250;
// Share of the limit that anonymous memory may use; the rest keeps programs'
// own file pages in memory.
export const MEMORY_GUARD_RATIO = 0.8;
// Smaller processes are not the cause, and most of them are harnesses.
export const MEMORY_GUARD_MIN_VICTIM_BYTES = 512 * 1024 * 1024;
// Longest wait for a killed process to release its memory. Checking before then
// would blame the next largest process, which may have done nothing wrong.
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

// Read synchronously: async reads share Node's few file threads with the
// runner's own disk work, so a disk stall would hold up the guard too. These
// files come from the kernel, not from disk.
function readOptional(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    // Processes exit while they are being read.
    return null;
  }
}

function statusNumber(status: string, field: string): number {
  return Number(new RegExp(`^${field}:\\s+(\\d+)`, "m").exec(status)?.[1] ?? 0);
}

// The cgroup v2 directory of this process, or null when it has no memory limit.
export function limitedCgroupDir(procRoot = "/proc", cgroupRoot = "/sys/fs/cgroup"): string | null {
  const path = /^0::(\/.*)$/m.exec(readOptional(join(procRoot, "self/cgroup")) ?? "")?.[1];
  if (!path) return null;
  const dir = join(cgroupRoot, path);
  const limit = Number(readOptional(join(dir, "memory.max"))?.trim());
  return Number.isFinite(limit) && limit > 0 ? dir : null;
}

// Whether a killed process has given its memory back. cgroup.procs can't tell:
// the kernel drops a dying process from it before freeing the memory. A zombie
// with no other threads left has freed it.
export function hasReleasedMemory(pid: number, procRoot = "/proc"): boolean {
  const status = readOptional(join(procRoot, String(pid), "status"));
  return !status || (/^State:\s+[ZX]/m.test(status) && statusNumber(status, "Threads") <= 1);
}

// Returns null while memory is fine. Over the threshold, kills the largest
// process in the cgroup; victim is null when none is large enough to blame.
export function checkMemory(options: MemoryGuardOptions): MemoryGuardResult | null {
  const { cgroupDir, procRoot = "/proc", protectedPids = [process.pid, process.ppid] } = options;
  const kill = options.kill ?? ((pid: number) => { process.kill(pid, "SIGKILL"); });
  // Read every time: the limit can change while the runner is up.
  const limitBytes = Number(readOptional(join(cgroupDir, "memory.max"))?.trim());
  const usedBytes = Number(/^anon (\d+)$/m.exec(readOptional(join(cgroupDir, "memory.stat")) ?? "")?.[1]);
  if (!(limitBytes > 0) || !Number.isFinite(limitBytes) || !(usedBytes >= limitBytes * MEMORY_GUARD_RATIO)) return null;

  let victim: MemoryGuardResult["victim"] = null;
  const pids = (readOptional(join(cgroupDir, "cgroup.procs")) ?? "").split("\n").filter(Boolean).map(Number);
  for (const pid of pids) {
    if (protectedPids.includes(pid)) continue;
    const status = readOptional(join(procRoot, String(pid), "status"));
    if (!status) continue;
    const bytes = statusNumber(status, "RssAnon") * 1024;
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

export function startMemoryGuard(
  intervalMs = MEMORY_GUARD_INTERVAL_MS,
  findCgroupDir: () => string | null = limitedCgroupDir,
  check: (options: MemoryGuardOptions) => MemoryGuardResult | null = checkMemory,
  released: (pid: number) => boolean = hasReleasedMemory
): () => void {
  if (process.platform !== "linux") return () => {};
  const cgroupDir = findCgroupDir();
  if (!cgroupDir) {
    console.info("Memory guard is off: the runner's service has no memory limit");
    return () => {};
  }
  let nextReportAt = 0;
  let stopped: { pid: number; waitUntil: number } | null = null;
  const timer = setInterval(() => {
    try {
      if (stopped && Date.now() < stopped.waitUntil && !released(stopped.pid)) return;
      stopped = null;
      const result = check({ cgroupDir });
      if (!result) return;
      const usage = `${mb(result.usedBytes)} of ${mb(result.limitBytes)} in use`;
      // The name only: a command line can hold secrets.
      if (result.victim) {
        stopped = { pid: result.victim.pid, waitUntil: Date.now() + MEMORY_GUARD_SETTLE_MS };
        console.error(`Memory guard stopped ${result.victim.name} (pid ${result.victim.pid}, ${mb(result.victim.bytes)}): ${usage}`);
      } else if (Date.now() >= nextReportAt) {
        nextReportAt = Date.now() + REPORT_INTERVAL_MS;
        console.error(`Memory guard: ${usage}, and no single process is large enough to stop`);
      }
    } catch (error) {
      console.error("Memory guard failed", error);
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
