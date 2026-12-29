import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, readFile, readlink, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
const exec = promisify(execFile);
async function git(cwd: string, args: string[]) {
  return (await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], {cwd, timeout:30_000, maxBuffer:4*1024*1024})).stdout;
}
export function pathContains(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}
export async function assertNoSymlinks(path: string): Promise<void> {
  let current = resolve(path);
  while (true) {
    try { if ((await lstat(current)).isSymbolicLink()) throw new Error("Symlink paths are protected from automatic cleanup"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const parent = dirname(current); if (parent === current) return; current = parent;
  }
}

// Check this service user's cwd and open files, including detached terminals.
// Unknown liveness for an existing service process defers deletion.
export async function hasLiveWorktreeProcess(path: string, ignoredPids: number[] = [], processRoot = "/proc"): Promise<boolean> {
  if (processRoot === "/proc" && process.platform !== "linux") throw new Error("Automatic process liveness checks require Linux");
  const uid = process.getuid?.();
  for (const entry of await readdir(processRoot)) {
    if (!/^\d+$/.test(entry) || ignoredPids.includes(Number(entry))) continue;
    const proc = join(processRoot, entry);
    try {
      if ((await stat(proc)).uid !== uid) continue;
      const status = await readFile(join(proc, "status"), "utf8");
      const parentPid = Number(/^PPid:\s+(\d+)/m.exec(status)?.[1]);
      if (ignoredPids.includes(parentPid)) return true;
      const cwd = await readlink(join(proc, "cwd"));
      if (pathContains(path, cwd)) return true;
      for (const fd of await readdir(join(proc, "fd"))) {
        try { if (pathContains(path, await readlink(join(proc, "fd", fd)))) return true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
    } catch (error) {
      if (await processIsGone(proc, error)) continue;
      throw new Error(`Cannot verify liveness of process ${entry}`);
    }
  }
  return false;
}

/** Whether reading `proc` failed with `error` because the process has ended. */
async function processIsGone(proc: string, error: unknown): Promise<boolean> {
  const missing = (failure: unknown) => ["ENOENT", "ESRCH"].includes((failure as NodeJS.ErrnoException).code ?? "");
  if (!missing(error)) return false;
  // cwd disappears after a multithreaded process's main thread exits, even
  // while surviving threads still hold the checkout. Only a gone process or a
  // confirmed zombie is safe to skip.
  try {
    await stat(proc);
    const status = await readFile(join(proc, "status"), "utf8");
    return /^State:\s+[ZX]\b/m.test(status) && /^Threads:\s+1\s*$/m.test(status);
  } catch (checkError) {
    if (!missing(checkError)) return false;
    try { await stat(proc); return false; } catch (gone) { return missing(gone); }
  }
}

/**
 * Paths under `root` this service user's processes use: working directory,
 * program, open files, loaded libraries, and entries of `root` named on the
 * command line or in the environment (a script, virtualenv or library may have
 * no open file). Shell text can spell a path in too many ways to parse, so an
 * entry counts as named wherever its name appears: this may add entries nobody
 * uses. A path through a link elsewhere is resolved from the text as written, so
 * one that is partly quoted, or relative to a folder entered later, is missed.
 * `alias` is another spelling of `root`. Throws when a process can't be read.
 */
export async function livePathsUnder(root: string, alias = root, processRoot = "/proc"): Promise<string[]> {
  const uid = process.getuid?.();
  const paths = new Set<string>();
  const add = (path: string) => { if (isAbsolute(path) && pathContains(root, path)) paths.add(resolve(path)); };
  const names = new Map<string, string[]>();
  let longest = 0;
  for (const name of await readdir(root)) {
    const text = plainText(name);
    names.set(text, [...(names.get(text) ?? []), name]);
    longest = Math.max(longest, text.length);
  }
  // Name lengths by first characters, so a long text needs few lookups.
  const lengths = new Map<string, Set<number>>();
  for (const text of names.keys()) {
    if (text.length < NAME_HEAD) continue;
    const head = text.slice(0, NAME_HEAD);
    lengths.set(head, (lengths.get(head) ?? new Set()).add(text.length));
  }
  const shortNames = [...names.keys()].filter((text) => text.length > 0 && text.length < NAME_HEAD);
  const spellings = [...new Set([root, alias])].map((spelling) => `${plainText(spelling)}/`);
  // The runner's other work, such as renewing leases, goes on during a long text.
  let worked = performance.now();
  const breathe = async () => {
    if (performance.now() - worked < 50) return;
    await new Promise((done) => setImmediate(done));
    worked = performance.now();
  };
  const addNamedIn = async (raw: string) => {
    const text = plainText(raw);
    const following = new Set<string>();
    for (const spelling of spellings) {
      for (let at = text.indexOf(spelling); at !== -1; at = text.indexOf(spelling, at + 1)) {
        const start = at + spelling.length;
        following.add(text.slice(start, start + longest).split("/", 1)[0]!);
      }
    }
    const addName = (candidate: string) => { for (const name of names.get(candidate) ?? []) add(join(root, name)); };
    // Any beginning of what follows may be the entry's name.
    for (const rest of following) {
      await breathe();
      for (let end = 0; end <= rest.length; end += 1) {
        addName(rest.slice(0, end));
      }
    }
    for (let at = 0; at + NAME_HEAD <= text.length; at += 1) {
      if (at % 128 === 0) await breathe();
      for (const length of lengths.get(text.slice(at, at + NAME_HEAD)) ?? []) addName(text.slice(at, at + length));
    }
    // A shorter name is part of too many words: no letter or digit may touch it.
    // An escaped line break or tab ends a word too.
    for (const spaced of new Set([text, plainText(raw.replace(/\\[nrt]/g, " "))])) {
      for (const name of shortNames) {
        await breathe();
        for (let at = spaced.indexOf(name); at !== -1; at = spaced.indexOf(name, at + 1)) {
          if (LETTER_OR_DIGIT.test(spaced[at - 1] ?? "") || LETTER_OR_DIGIT.test(spaced[at + name.length] ?? "")) continue;
          addName(name);
          break;
        }
      }
    }
  };
  // Processes share most of their environment: resolve each path once.
  const resolved = new Set<string>();
  const addResolved = async (path: string) => {
    if (resolved.has(path)) return;
    resolved.add(path);
    add(path);
    // A virtualenv's python is itself a link out of it, so the path as given
    // and its resolved folder count too.
    for (const target of [path, dirname(path)]) add(await realpath(target).catch(() => ""));
  };
  // Most words are not paths: one without a slash is only looked up if the
  // working directory has an entry of that name.
  const listings = new Map<string, Set<string> | null>();
  const addWord = async (cwd: string, word: string) => {
    if (!word.includes("/")) {
      if (!listings.has(cwd)) listings.set(cwd, await readdir(cwd).then((found) => new Set(found), () => null));
      if (listings.get(cwd)?.has(word) === false && word !== "..") return;
    }
    await addResolved(resolve(cwd, word));
  };
  for (const entry of await readdir(processRoot)) {
    if (!/^\d+$/.test(entry)) continue;
    const proc = join(processRoot, entry);
    try {
      if ((await stat(proc)).uid !== uid) continue;
      const cwd = await readlink(join(proc, "cwd"));
      add(cwd);
      add(await readlink(join(proc, "exe")));
      const commandLine = await readFile(join(proc, "cmdline"), "utf8");
      const environment = await readFile(join(proc, "environ"), "utf8");
      for (const text of [...commandLine.split("\0"), ...environment.split("\0")]) {
        await breathe();
        await addNamedIn(text);
        // Relative paths, and paths through some other link.
        for (const value of pathCandidates(text)) await addWord(cwd, value);
      }
      for (const line of (await readFile(join(proc, "maps"), "utf8")).split("\n")) {
        const start = line.indexOf("/");
        if (start === -1) continue;
        add(line.slice(start));
        // The kernel writes a newline in a name as \012, but a backslash as itself.
        add(line.slice(start).replaceAll("\\012", "\n"));
      }
      for (const fd of await readdir(join(proc, "fd"))) {
        try { add(await readlink(join(proc, "fd", fd))); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
    } catch (error) {
      if (await processIsGone(proc, error)) continue;
      throw new Error(`Cannot verify liveness of process ${entry}`);
    }
  }
  return [...paths];
}

const NAME_HEAD = 4;
const LETTER_OR_DIGIT = /[\p{L}\p{N}_]/u;

/**
 * Every part of an argument or variable that could be a path: the whole, an
 * option's value, list items, words and quoted text. An argument can be very
 * long, so the patterns must stay linear: an escaped character is one unit.
 */
function pathCandidates(text: string): Set<string> {
  const parts = [text, text.slice(text.indexOf("=") + 1)];
  for (const [, single, double] of text.matchAll(/\\.|'([^']*)'|"((?:\\.|[^"\\])*)"/gs)) parts.push(single ?? double ?? "");
  // Quotes that are themselves escaped, as in a command inside JSON.
  for (const [, , quoted] of text.matchAll(/\\(['"])(.*?)\\\1/gs)) parts.push(quoted!);
  for (const word of plainText(text).split(/[\s`:;,=|&<>(){}]+/)) parts.push(word);
  for (const [word] of text.matchAll(/(?:\\.|[^\s'"`:;,=|&<>(){}\\])+/gs)) parts.push(word, word.replace(/\\(.)/g, "$1"));
  return new Set(parts.filter((part) => part !== "" && part.length < 4096));
}

/** Without shell quoting and escapes, and with `//` and `/./` as one slash. */
function plainText(text: string): string {
  return text.replace(/[\\'"]/g, "").replace(/\/(?:\.?\/)+/g, "/");
}

export async function removeCleanManagedWorktree(options: {
  root: string; repo: string; path: string; branch: string;
  hasLiveProcess?: (path: string) => Promise<boolean>;
}): Promise<void> {
  const path = resolve(options.path), root = resolve(options.root, "worktrees");
  if (!pathContains(root, path) || path === root) throw new Error("Only managed linked worktrees may be removed");
  try { await lstat(path); } catch(error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  await assertNoSymlinks(path);
  await assertNoSymlinks(options.repo);
  if (!(await lstat(join(path, ".git"))).isFile()) throw new Error("Primary repositories are protected");
  const entries = (await git(options.repo, ["worktree", "list", "--porcelain", "-z"])).split("\0\0").map(entry => entry.split("\0"));
  const index = entries.findIndex(entry => entry.includes(`worktree ${path}`));
  const registered = entries[index];
  if (index <= 0 || !registered || registered.some(field => field === "locked" || field.startsWith("locked ")) || !registered.includes(`branch refs/heads/${options.branch}`)) {
    throw new Error("Worktree ownership, branch or registration is unverified");
  }
  const common = async (cwd: string) => realpath(resolve(cwd, (await git(cwd, ["rev-parse", "--git-common-dir"])).trim()));
  if (await common(path) !== await common(options.repo)) throw new Error("Worktree points to a different repository");
  if (await realpath(path) !== path) throw new Error("Noncanonical worktree path is protected");
  const status = await git(path, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"]);
  const changes = status.split("\0").filter(Boolean);
  if (changes.some(change => !change.startsWith("!! node_modules/"))) throw new Error("Dirty, untracked or unknown ignored files are protected");
  const head = (await git(path, ["rev-parse", "HEAD"])).trim();
  if (await (options.hasLiveProcess ?? hasLiveWorktreeProcess)(path)) throw new Error("Live processes still use this worktree");
  if ((await git(path, ["rev-parse", "HEAD"])).trim() !== head || await git(path, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"]) !== status) {
    throw new Error("Worktree changed during cleanup");
  }
  // No --force, branch deletion, repository deletion or history deletion.
  await git(options.repo, ["worktree", "remove", "--", path]);
}

export async function recreateManagedWorktree(repo: string, path: string, branch: string, defaultBranch: string): Promise<void> {
  const existing = (await git(repo, ["branch", "--list", branch])).trim();
  // Prune only missing worktree registrations. Preserve an existing branch's
  // unmerged/unpushed commits when recreating a previously cleaned checkout.
  await git(repo, ["worktree", "prune"]);
  await git(repo, existing ? ["worktree", "add", "--", path, branch]
    : ["worktree", "add", "-b", branch, "--", path, `origin/${defaultBranch}`]);
}
