import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeAllAcpSessions, runAcpTurn } from "./acpClient.js";

// Like claude-agent-acp, this harness runs one process per open session until
// session/close. Every prompt replies with the pids of the open sessions.
// "bg" reports background work with the tool response in FAKE_TOOL (by default
// a background command), in the shape claude-agent-acp 0.119.0 uses.
const FAKE_HARNESS = `const readline = require('node:readline');
const { spawn } = require('node:child_process');
const open = new Map();
let created = 0;
const out = (m) => console.log(JSON.stringify(m));
const start = (id) => { if (!open.has(id)) open.set(id, spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] })); };
const update = (sessionId, update) => out({method:'session/update',params:{sessionId,update}});
readline.createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  const sid = m.params.sessionId;
  if (m.method === 'initialize') { out({id:m.id,result:{agentCapabilities:{sessionCapabilities:process.env.NO_CLOSE ? {} : {close:{}}}}}); return; }
  if (m.method === 'session/new') { const id = 's' + (++created); start(id); out({id:m.id,result:{sessionId:id}}); return; }
  if (m.method === 'session/load') { if (process.env.LOAD_FAILS) out({id:m.id,error:{message:'cannot load'}}); else {
    start(sid);
    // LIVE_DURING_LOAD: another session is active while this one loads.
    // REPLAY_BG: this session's transcript contains a background command.
    if (process.env.LIVE_DURING_LOAD) update(process.env.LIVE_DURING_LOAD, {sessionUpdate:'agent_message_chunk',content:{type:'text',text:'still working'}});
    if (process.env.REPLAY_BG) update(sid, {sessionUpdate:'tool_call_update',toolCallId:'t0',_meta:{claudeCode:{toolName:'Bash',toolResponse:{backgroundTaskId:'b0'}}}});
    setTimeout(() => out({id:m.id,result:{}}), Number(process.env.LOAD_MS || 0));
  } return; }
  if (m.method === 'session/close') {
    if (process.env.NO_CLOSE) { out({method:'unexpected_close'}); return; }
    if (process.env.CLOSE_FAILS) { out({id:m.id,error:{message:'cannot close'}}); return; }
    open.get(sid)?.kill(); open.delete(sid); out({id:m.id,result:{}}); return;
  }
  if (m.method === 'session/prompt') {
    if (m.params.prompt[0].text === 'bg') update(sid, {sessionUpdate:'tool_call_update',toolCallId:'t1',_meta:{claudeCode:JSON.parse(process.env.FAKE_TOOL || '{"toolName":"Bash","toolResponse":{"backgroundTaskId":"b1"}}')}});
    update(sid, {sessionUpdate:'pids',pids:Object.fromEntries([...open].map(([id, child]) => [id, child.pid]))});
    update(sid, {sessionUpdate:'usage_update',used:1,size:2,cost:{amount:0.5,currency:'USD'}});
    out({id:m.id,result:m.params.prompt[0].text === 'fail' ? undefined : {stopReason:'end_turn'},error:m.params.prompt[0].text === 'fail' ? {message:'boom'} : undefined});
    return;
  }
  out({id:m.id,result:{}});
});`;

let home: string;
let pids: Record<string, number>;
let costs: number[];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "aisevak-acp-close-"));
  await writeFile(join(home, "fake.cjs"), FAKE_HARNESS);
  pids = {};
  costs = [];
});
afterEach(async () => { vi.restoreAllMocks(); await closeAllAcpSessions(); await rm(home, { recursive: true, force: true }); });

function turn(overrides: Partial<Parameters<typeof runAcpTurn>[0]> = {}) {
  return runAcpTurn({
    binary: process.execPath, args: [join(home, "fake.cjs")], cwd: home, runtimeHome: home,
    model: "auto", prompt: "hello", threadId: null, env: process.env, secrets: [],
    onLine: async (line) => {
      const message = JSON.parse(line);
      const update = message.params?.update;
      if (update?.sessionUpdate === "pids") pids = { ...pids, ...update.pids };
      if (update?.sessionUpdate === "usage_update") costs.push(message.aisevakTurnCost);
    },
    onThreadId: async () => {}, shouldCancel: async () => false,
    ...overrides
  });
}

function alive(pid: number | undefined): boolean {
  if (!pid) throw new Error("The harness reported no pid for this session");
  try { process.kill(pid, 0); return true; } catch { return false; }
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it("releases the process of each finished one-shot session and keeps its cost reading", async () => {
  for (const id of ["s1", "s2", "s3"]) {
    expect(await turn({ oneShot: true })).toMatchObject({ status: "completed", threadId: id });
    await vi.waitFor(() => expect(alive(pids[id])).toBe(false), 5_000);
  }
  expect(costs).toEqual([0.5, 0.5, 0.5]);
});

it("releases a one-shot session whose turn failed", async () => {
  expect((await turn({ oneShot: true, prompt: "fail" })).status).toBe("failed");
  await vi.waitFor(() => expect(alive(pids.s1)).toBe(false), 5_000);
});

it("keeps a resumable session open and closes it when a new session replaces it", async () => {
  await turn();
  await turn({ threadId: "s1" });
  await pause(200);
  expect(alive(pids.s1)).toBe(true);
  // A context refresh cleared the stored session.
  await turn();
  await vi.waitFor(() => expect(alive(pids.s1)).toBe(false), 5_000);
  expect(alive(pids.s2)).toBe(true);
  // A closed session can still be resumed.
  expect(await turn({ threadId: "s1" })).toMatchObject({ status: "completed", threadId: "s1" });
});

it.each([
  { toolName: "Bash", toolResponse: { backgroundTaskId: "b1" } },
  { toolName: "Agent", toolResponse: { status: "async_launched", isAsync: true, agentId: "a1" } },
  { toolName: "Agent", toolResponse: { status: "async_launched", agentId: "a1" } },
  { toolName: "Workflow", toolResponse: { status: "async_launched", taskId: "w1", taskType: "local_workflow", runId: "wf_1" } },
  { toolName: "Monitor", toolResponse: { taskId: "m1", timeoutMs: 0, persistent: true } }
])("keeps a finished session with background work until it goes quiet: $toolName $toolResponse", async (tool) => {
  const env = { ...process.env, FAKE_TOOL: JSON.stringify(tool) };
  await turn({ oneShot: true, prompt: "bg", retiredSessionIdleMs: 1_000, env });
  await pause(300);
  expect(alive(pids.s1)).toBe(true);
  await vi.waitFor(() => expect(alive(pids.s1)).toBe(false), 5_000);
});

it("does not close a session with background work that a later turn resumed", async () => {
  await turn({ oneShot: true, prompt: "bg", retiredSessionIdleMs: 500 });
  await turn({ threadId: "s1" });
  await pause(900);
  expect(alive(pids.s1)).toBe(true);
});

it("counts a finished session's activity while another session loads", async () => {
  const env = { ...process.env, LIVE_DURING_LOAD: "s1", LOAD_MS: "1400" };
  await turn({ env, prompt: "bg" });
  await turn({ env, retiredSessionIdleMs: 2_000 });
  await pause(1_200);
  // s1 reports activity as this load starts, and its first 2 seconds pass
  // before the load ends.
  await turn({ env, threadId: "s2" });
  expect(alive(pids.s1)).toBe(true);
  await vi.waitFor(() => expect(alive(pids.s1)).toBe(false), 5_000);
});

it("does not take a background command in a replayed transcript for running work", async () => {
  const env = { ...process.env, REPLAY_BG: "1" };
  await turn({ env });
  await turn({ env, threadId: "s1" });
  await turn({ env });
  await vi.waitFor(() => expect(alive(pids.s1)).toBe(false), 5_000);
});

it("keeps a failed close of an old session out of the current turn", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const env = { ...process.env, CLOSE_FAILS: "1" };
  await turn({ env });
  const lines: string[] = [];
  const result = await turn({ env, onLine: async (line) => { lines.push(line); } });
  expect(result).toMatchObject({ status: "completed", threadId: "s2" });
  expect(warn).toHaveBeenCalledWith("Could not close a finished ACP session", { sessionId: "s1", error: "cannot close" });
  expect(lines.filter((line) => line.includes("cannot close"))).toEqual([]);
  expect(result.rawStdout).not.toContain("cannot close");
});

it("closes a session the harness still holds but could not load again", async () => {
  const env = { ...process.env, LOAD_FAILS: "1" };
  await turn({ env });
  expect(await turn({ env, threadId: "s1" })).toMatchObject({ status: "completed", threadId: "s2" });
  await vi.waitFor(() => expect(alive(pids.s1)).toBe(false), 5_000);
});

it("does not send session/close to a harness that does not offer it", async () => {
  const env = { ...process.env, NO_CLOSE: "1" };
  await turn({ oneShot: true, env });
  const lines: string[] = [];
  await turn({ oneShot: true, env, onLine: async (line) => { lines.push(line); } });
  expect(lines.some((line) => line.includes("unexpected_close"))).toBe(false);
  expect(alive(pids.s1)).toBe(true);
});
