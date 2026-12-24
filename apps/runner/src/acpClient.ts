import {
  acpPermissionDecision,
  buildAcpInitializeParams,
  extractAcpSessionId,
  redactSecrets
} from "@aisevak/core";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { acpPromptContent } from "./promptImages.js";
import { parseUsageLimit } from "./providerLimits.js";
import type { AppServerTurnInput, AppServerTurnOptions, AppServerTurnResult } from "./appServerClient.js";

export interface AcpTurnOptions extends Omit<AppServerTurnOptions, "codexBinary" | "codexHome"> {
  /** Permission mode set on every turn, so it never depends on the adapter's default. */
  sessionMode?: string;
  binary: string;
  args: string[];
  runtimeHome: string;
  authMethodId?: string | null;
  // Skip the ACP `authenticate` request for harnesses that read credentials
  // from their environment and only advertise interactive login methods.
  skipAuthenticate?: boolean;
  // ACP `authenticate` parameter (sent as _meta.api_key). Devin requires this —
  // it intentionally does not read CLI credentials in ACP mode.
  apiKey?: string | null;
  // The session's last stored cost reading. ACP harnesses report cost as the
  // session's running total, which claude-agent-acp restores when a new
  // process loads the session, so a resumed session's spend is measured from it.
  sessionCostBaseline?: (sessionId: string) => Promise<number | undefined>;
  // Extra identity for the cached harness process. Drivers that take their
  // credential or model from the environment (Claude Code) set this so a new
  // credential or model starts a fresh process instead of reusing the old one.
  connectionTag?: string | null;
  // How long a finished session that started background work may stay quiet
  // before it is closed.
  retiredSessionIdleMs?: number;
}

const sessions = new Map<string, PersistentAcpSession>();
const ACP_SESSION_IDLE_MS = 30 * 60_000;

function stopReasonOf(result: unknown): unknown {
  return result && typeof result === "object" ? (result as { stopReason?: unknown }).stopReason : undefined;
}

export async function runAcpTurn(options: AcpTurnOptions): Promise<AppServerTurnResult> {
  const key = options.runtimeHome;
  await closeIdleAcpSessions(key);
  let session = sessions.get(key);
  if (session && !session.matches(options)) {
    sessions.delete(key);
    await session.close();
    session = undefined;
  }
  if (!session) {
    session = new PersistentAcpSession(options, () => {
      if (sessions.get(key) === session) sessions.delete(key);
    });
    sessions.set(key, session);
  }
  return session.runTurn(options);
}

export async function closeAllAcpSessions(): Promise<void> {
  const active = [...sessions.values()];
  sessions.clear();
  await Promise.all(active.map((session) => session.close()));
}

export async function closeIdleAcpSessions(exceptKey?: string, idleMs = ACP_SESSION_IDLE_MS): Promise<void> {
  const now = Date.now();
  const stale: Array<Promise<void>> = [];
  for (const [key, session] of sessions) {
    if (key !== exceptKey && !session.isRunning && now - session.lastUsedAt > idleMs) {
      sessions.delete(key);
      stale.push(session.close());
    }
  }
  await Promise.all(stale);
}

export function cachedAcpProcessIds(homes: string[] = [...sessions.keys()]): number[] {
  return homes.flatMap(home => { const pid = sessions.get(home)?.processId; return pid ? [pid] : []; });
}
export async function closeIdleAcpSession(home: string): Promise<boolean> {
  const session = sessions.get(home);
  if (!session) return true;
  if (session.isRunning) return false;
  await session.close();
  if (sessions.get(home) === session) sessions.delete(home);
  return true;
}

export function acpConnectionKey(options: AcpTurnOptions): string {
  return JSON.stringify([
    options.binary,
    options.args,
    options.cwd,
    options.runtimeHome,
    options.apiKey ?? null,
    options.connectionTag ?? null
  ]);
}

interface PendingRequest {
  method: string;
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
}

// Requests whose failure the session recovers from: authentication is
// best-effort, model/option changes fall back or are skipped, and a failed
// session/load starts a fresh session.
const RECOVERABLE_ACP_METHODS = new Set(["authenticate", "session/set_model", "session/set_config_option", "session/load"]);

export function acpSupportsImages(initializeResult: unknown): boolean {
  const capabilities = (initializeResult as { agentCapabilities?: { promptCapabilities?: { image?: unknown } } } | null)
    ?.agentCapabilities;
  return capabilities?.promptCapabilities?.image === true;
}

function acpSupportsSessionClose(initializeResult: unknown): boolean {
  const capabilities = (initializeResult as { agentCapabilities?: { sessionCapabilities?: { close?: unknown } } } | null)
    ?.agentCapabilities;
  return Boolean(capabilities?.sessionCapabilities?.close);
}

// claude-agent-acp reports work that outlives its tool call in the tool's
// response: a background command's task id, or "async_launched" for a subagent
// or a local workflow. A monitor returns only a task id, so it goes by name.
function startsBackgroundWork(message: Record<string, unknown>): boolean {
  const update = (message.params as { update?: { _meta?: { claudeCode?: { toolName?: unknown; toolResponse?: unknown } } } } | undefined)?.update;
  const tool = update?._meta?.claudeCode;
  if (tool?.toolName === "Monitor") return true;
  const response = tool?.toolResponse as { backgroundTaskId?: unknown; isAsync?: unknown; status?: unknown } | null | undefined;
  return Boolean(response && typeof response === "object" &&
    (response.backgroundTaskId || response.isAsync === true || response.status === "async_launched"));
}

class PersistentAcpSession {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly connectionKey: string;
  private stdoutBuffer = "";
  private rawStderr = "";
  private nextId = 1;
  private closed = false;
  private initializePromise: Promise<void> | null = null;
  // From the `initialize` result: whether `session/prompt` accepts image blocks.
  private supportsImages = false;
  // From the `initialize` result: whether the harness accepts `session/close`.
  private supportsSessionClose = false;
  // Sessions that started background work, which closing them would kill.
  private readonly backgroundSessions = new Set<string>();
  // Finished sessions kept open for their background work, by the timer that
  // closes them once they go quiet.
  private readonly retiredSessions = new Map<string, NodeJS.Timeout>();
  private sessionId: string | null = null;
  // The last cost total seen per session, so each reading can carry the
  // spend since the previous one.
  private readonly reportedCost = new Map<string, number>();
  // The session whose stored history session/load is replaying, if any.
  private replaying: string | null = null;
  lastUsedAt = Date.now();
  isRunning = false;
  private lastActivityAt = Date.now();
  private readonly closePromise: Promise<{ code: number | null; error?: Error }>;
  private onNotification: ((line: string) => Promise<void>) | null = null;
  // The last turn's receiver for what the harness does between turns.
  private onBackgroundLine: ((line: string) => Promise<void>) | null = null;
  private backgroundSecrets: Array<string | null | undefined> = [];

  get processId(): number | undefined { return this.child.pid; }

  constructor(
    private readonly initial: AcpTurnOptions,
    onClose: () => void
  ) {
    this.connectionKey = acpConnectionKey(initial);
    this.child = spawn(initial.binary, initial.args, {
      cwd: initial.cwd,
      env: initial.env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.closePromise = new Promise((resolve) => {
      this.child.on("error", (error) => {
        this.rejectPending(error);
        resolve({ code: null, error });
      });
      this.child.on("close", (code) => {
        this.rejectPending(new Error(`ACP harness exited with code ${code ?? "null"}`));
        resolve({ code });
        onClose();
      });
    });
    this.child.stdin.on("error", (error) => {
      this.rejectPending(error);
      void this.close().catch(() => undefined);
    });
    this.child.stdout.on("data", (chunk) => {
      this.stdoutBuffer += String(chunk);
      const lines = this.stdoutBuffer.split(/\r?\n/);
      this.stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) this.handleLine(line);
    });
    this.child.stderr.on("data", (chunk) => {
      this.rawStderr += String(chunk);
    });
  }

  matches(options: AcpTurnOptions): boolean {
    return !this.closed && this.child.exitCode === null && this.child.signalCode === null &&
      this.connectionKey === acpConnectionKey(options);
  }

  private apiKey: string | null = null;

  async runTurn(options: AcpTurnOptions): Promise<AppServerTurnResult> {
    if (this.isRunning) throw new Error("ACP session already has an active turn");
    this.isRunning = true;
    // The harness process is reused across turns; report only this turn's stderr.
    const stderrStart = this.rawStderr.length;
    let seq = 0;
    let promptMayHaveBeenPresented = false;
    let cancelRequested = false;
    const rawLines: string[] = [];
    let loadingSession = false;
    let monitor: NodeJS.Timeout | null = null;
    let injectTask: Promise<void> = Promise.resolve();
    let cancelTask: Promise<void> = Promise.resolve();
    const emit = async (line: string) => {
      if (loadingSession) {
        try {
          const raw = JSON.parse(line);
          if (raw && typeof raw === "object") line = JSON.stringify({ ...raw, aisevakReplay: true });
        } catch { /* Keep malformed output for the controlled parse-error path. */ }
      }
      seq += 1;
      rawLines.push(line);
      await options.onLine(redactSecrets(line, options.secrets), seq);
    };

    this.onNotification = emit;
    this.onBackgroundLine = options.onBackgroundLine ?? null;
    this.backgroundSecrets = options.secrets;
    this.lastUsedAt = Date.now();
    this.apiKey = options.apiKey ?? null;
    try {
      await this.initialize(options.authMethodId, options.skipAuthenticate === true);
      // No stored session means a new conversation: a context refresh or an
      // ownership change cleared it. The process may still hold the previous
      // session; continuing it would silently undo the refresh and write the
      // old id back (a long-lived thread kept one session for days).
      // Either way, a session this turn does not continue is finished here.
      if (this.sessionId && this.sessionId !== options.threadId) {
        this.retireSession(this.sessionId, options.retiredSessionIdleMs);
        this.sessionId = null;
      }
      if (options.threadId) {
        this.keepSession(options.threadId);
        loadingSession = true;
        this.replaying = options.threadId;
        try {
          await this.request("session/load", {
            sessionId: options.threadId,
            cwd: options.cwd,
            mcpServers: []
          });
          this.sessionId = options.threadId;
        } catch (error) {
          if (this.closed) throw error;
          // A provider usage limit is not a lost session: fail the turn and
          // keep the session so the delivery resumes it after the reset.
          if (parseUsageLimit(error instanceof Error ? error.message : String(error))) throw error;
          console.warn("ACP session/load failed; starting a fresh session and orphaning prior context", {
            threadId: options.threadId,
            error: error instanceof Error ? error.message : String(error)
          });
          this.sessionId = null;
          // The process may still hold the session it could not load again.
          this.retireSession(options.threadId, options.retiredSessionIdleMs);
        } finally {
          loadingSession = false;
          this.replaying = null;
        }
      }
      let createdSession = false;
      if (!this.sessionId) {
        const created = await this.request("session/new", { cwd: options.cwd, mcpServers: [] });
        this.sessionId = extractAcpSessionId(created) ?? null;
        createdSession = true;
      }
      if (!this.sessionId) throw new Error("ACP harness did not return a session id");
      if (!this.reportedCost.has(this.sessionId)) {
        // A new session starts at zero; a resumed one from its last stored
        // reading. Without one, its first reading only sets the baseline.
        const baseline = createdSession
          ? 0
          : await options.sessionCostBaseline?.(this.sessionId).catch(() => undefined);
        if (baseline !== undefined) this.reportedCost.set(this.sessionId, baseline);
      }
      await options.onThreadId(this.sessionId);
      await this.applyModel(options);
      // After the model, because a model change can change the mode. A failure
      // fails the turn: it must not run under another permission policy.
      if (options.sessionMode) {
        await this.request("session/set_mode", { sessionId: this.sessionId, modeId: options.sessionMode });
      }

      // Read image attachments before taking the launch fence, which holds row
      // locks until the prompt is sent. acpPromptContent never throws.
      const prompt = await acpPromptContent(options.prompt, this.supportsImages);
      const release = await options.onBeforeTurnStart?.();
      if (options.onBeforeTurnStart && !release) {
        return {
          status: "interrupted",
          threadId: this.sessionId,
          turnId: null,
          rawStdout: rawLines.join("\n"),
          rawStderr: this.rawStderr.slice(stderrStart),
          exitCode: null,
          error: "provider turn cancelled because run ownership changed before launch",
          promptMayHaveBeenPresented: false
        };
      }

      const promptRequest = this.request("session/prompt", {
        sessionId: this.sessionId,
        prompt
      }, true);
      void promptRequest.catch(() => undefined);
      promptMayHaveBeenPresented = true;
      try {
        await release?.();
      } catch (error) {
        await this.close().catch(() => undefined);
        await promptRequest.catch(() => undefined);
        throw error;
      }

      await options.onTurnAccepted?.();

      // Cancellation and input injection are polled on separate guarded
      // paths. An injected session/prompt stays open for its whole turn, so
      // folding the cancel check into the injection pass would stop honoring
      // Stop and ownership fencing until that turn ended. One injection runs
      // at a time so overlapping ticks cannot claim several inputs or send
      // concurrent prompts, and it is drained (with cancel still polled)
      // before the run finalizes so its outcome is recorded first.
      const failMonitor = (error: unknown) => {
        this.rejectPending(error instanceof Error ? error : new Error(String(error)));
        void this.close().catch(() => undefined);
      };
      let turnFinished = false;
      let cancelBusy = false;
      let injectBusy = false;
      const pollCancel = () => {
        if (cancelBusy || cancelRequested) return;
        cancelBusy = true;
        cancelTask = (async () => {
          if (!(await options.shouldCancel())) return;
          cancelRequested = true;
          await this.request("session/cancel", { sessionId: this.sessionId }).catch(() => this.close());
        })()
          .catch(failMonitor)
          .finally(() => {
            cancelBusy = false;
          });
      };
      let inputKilled = false;
      const pollInput = () => {
        if (injectBusy || turnFinished || cancelRequested || !options.nextInput) return;
        injectBusy = true;
        injectTask = (async () => {
          const input = await options.nextInput?.();
          if (!input) return;
          try {
            const injected = await this.request("session/prompt", {
              sessionId: this.sessionId,
              prompt: await acpPromptContent(input.message, this.supportsImages)
            }, true);
            // A killed harness answers an injected prompt "cancelled" too. That
            // input was not handled: leave it 'delivering' (boot recovery after
            // a runner stop redelivers it; otherwise the turn's end fails it)
            // and fail the turn, whose main prompt may already have ended.
            if (stopReasonOf(injected) === "cancelled" && !cancelRequested) {
              inputKilled = true;
              return;
            }
            await options.onInputHandled?.(input);
          } catch (error) {
            await options.onInputHandled?.(input, error instanceof Error ? error.message : String(error));
          }
        })()
          .catch(failMonitor)
          .finally(() => {
            injectBusy = false;
          });
      };
      monitor = setInterval(() => {
        pollCancel();
        pollInput();
      }, 750);

      let promptResult: unknown;
      try {
        promptResult = await promptRequest;
      } finally {
        turnFinished = true;
      }
      await injectTask;
      clearInterval(monitor);
      monitor = null;
      await cancelTask;
      if (this.closed) throw new Error("ACP session closed while handling a mid-turn input");
      // A harness that is killed (for example when its runner stops) answers
      // the open prompt with stopReason "cancelled". Unless we asked for the
      // cancel, that turn did not complete: report it as failed so it is
      // retried or redelivered instead of recorded as a success.
      if ((stopReasonOf(promptResult) === "cancelled" || inputKilled) && !cancelRequested) {
        return {
          status: "failed",
          threadId: this.sessionId,
          turnId: this.sessionId,
          rawStdout: rawLines.join("\n"),
          rawStderr: this.rawStderr.slice(stderrStart),
          exitCode: null,
          error: "The harness ended the turn as cancelled without a cancel request (it was likely stopped with its runner)",
          promptMayHaveBeenPresented
        };
      }

      return {
        status: cancelRequested ? "interrupted" : "completed",
        threadId: this.sessionId,
        turnId: this.sessionId,
        rawStdout: rawLines.join("\n"),
        rawStderr: this.rawStderr.slice(stderrStart),
        exitCode: 0,
        error: null,
        promptMayHaveBeenPresented
      };
    } catch (error) {
      // Keep polling cancel while an in-flight injection drains.
      await injectTask;
      if (monitor) clearInterval(monitor);
      monitor = null;
      await cancelTask;
      return {
        status: cancelRequested ? "interrupted" : "failed",
        threadId: this.sessionId ?? "",
        turnId: null,
        rawStdout: rawLines.join("\n"),
        rawStderr: this.rawStderr.slice(stderrStart),
        exitCode: null,
        error: error instanceof Error ? error.message : String(error),
        promptMayHaveBeenPresented
      };
    } finally {
      this.isRunning = false;
      this.lastUsedAt = Date.now();
      this.onNotification = null;
      if (options.oneShot && this.sessionId) {
        this.retireSession(this.sessionId, options.retiredSessionIdleMs);
        this.sessionId = null;
      }
    }
  }

  // Each open session holds its own harness process (Claude Code runs one per
  // session), so a session nothing continues is closed. Its transcript stays,
  // and session/load can still resume it. A session with background work is
  // closed only after it has been quiet for as long as an idle harness is kept.
  private retireSession(sessionId: string, idleMs = ACP_SESSION_IDLE_MS): void {
    if (this.closed || !this.supportsSessionClose) return;
    this.keepSession(sessionId);
    if (!this.backgroundSessions.has(sessionId)) {
      this.closeSession(sessionId);
      return;
    }
    const timer = setTimeout(() => this.closeSession(sessionId), idleMs);
    timer.unref();
    this.retiredSessions.set(sessionId, timer);
  }

  private keepSession(sessionId: string): void {
    clearTimeout(this.retiredSessions.get(sessionId));
    this.retiredSessions.delete(sessionId);
  }

  private closeSession(sessionId: string): void {
    this.retiredSessions.delete(sessionId);
    this.backgroundSessions.delete(sessionId);
    void this.request("session/close", { sessionId }).catch((error: unknown) => {
      if (this.closed) return;
      console.warn("Could not close a finished ACP session", {
        sessionId,
        error: error instanceof Error ? error.message : String(error)
      });
    });
  }

  private noteSessionActivity(message: Record<string, unknown>): void {
    const sessionId = (message.params as { sessionId?: unknown } | undefined)?.sessionId;
    // A replayed transcript describes work that ended with its old process.
    // Other sessions are live while one loads.
    if (typeof sessionId !== "string" || sessionId === this.replaying) return;
    if (startsBackgroundWork(message)) this.backgroundSessions.add(sessionId);
    this.retiredSessions.get(sessionId)?.refresh();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.retiredSessions.values()) clearTimeout(timer);
    this.retiredSessions.clear();
    this.rejectPending(new Error("ACP session closed"));
    this.child.kill("SIGTERM");
    await this.closePromise;
  }

  private async initialize(authMethodId?: string | null, skipAuthenticate = false): Promise<void> {
    if (!this.initializePromise) {
      this.initializePromise = (async () => {
        const result = await this.request("initialize", buildAcpInitializeParams());
        this.supportsImages = acpSupportsImages(result);
        this.supportsSessionClose = acpSupportsSessionClose(result);
        const methods = Array.isArray((result as { authMethods?: unknown }).authMethods)
          ? ((result as { authMethods: Array<{ id?: string }> }).authMethods ?? [])
          : [];
        const methodId =
          authMethodId && methods.some((method) => method.id === authMethodId)
            ? authMethodId
            : methods[0]?.id;
        if (!skipAuthenticate && (methodId || this.apiKey)) {
          await this.request("authenticate", {
            ...(methodId ? { methodId } : {}),
            ...(this.apiKey ? { _meta: { api_key: this.apiKey } } : {})
          }).catch(() => undefined);
        }
      })();
    }
    return this.initializePromise;
  }

  private async applyModel(options: AcpTurnOptions): Promise<void> {
    if (!this.sessionId || !options.model || options.model === "auto" || options.model === "default") return;
    await this.request("session/set_model", { sessionId: this.sessionId, modelId: options.model }).catch(
      async () => {
        await this.request("session/set_config_option", {
          sessionId: this.sessionId,
          configId: "model",
          value: options.model
        }).catch(() => undefined);
      }
    );
    const effort = options.modelOptions?.find((option) => option.id === "reasoningEffort")?.value;
    if (typeof effort === "string" && effort) {
      await this.request("session/set_config_option", {
        sessionId: this.sessionId,
        configId: "effort",
        value: effort
      }).catch(() => undefined);
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    this.lastActivityAt = Date.now();
    let message: Record<string, unknown> | null = null;
    try {
      message = JSON.parse(trimmed) as Record<string, unknown>;
    } catch { /* Malformed output still reaches the event log as a parse error. */ }
    if (message) this.noteSessionActivity(message);
    const recovered =
      message?.method === undefined &&
      message?.id !== undefined &&
      Boolean(message.error) &&
      RECOVERABLE_ACP_METHODS.has(this.pending.get(String(message.id))?.method ?? "");
    // Between turns, a notification is a cycle the harness started on its own
    // (it never answers a request of ours): it goes to the last turn's
    // background receiver when there is one.
    const background = !this.onNotification && !this.replaying && !this.closed &&
      typeof message?.method === "string" && message.id === undefined
      ? this.onBackgroundLine
      : null;
    if (background) this.lastUsedAt = Date.now();
    // Only readings delivered to a turn (or a recorded background cycle) move
    // the baseline, so unrecorded spend shows up in the next turn's first reading.
    const turnCost = message && !this.replaying && (this.onNotification || background) ? this.costSincePreviousReading(message) : undefined;
    const persisted = recovered
      ? JSON.stringify({ ...message, aisevakRecovered: true })
      : turnCost !== undefined
        ? JSON.stringify({ ...message, aisevakTurnCost: turnCost })
        : trimmed;
    // The reply to closing an old session is not part of the current turn.
    const closeReply = message?.method === undefined && message?.id !== undefined &&
      this.pending.get(String(message.id))?.method === "session/close";
    if (!closeReply) void this.onNotification?.(persisted).catch((error: unknown) => {
      this.rejectPending(error instanceof Error ? error : new Error(String(error)));
      void this.close().catch(() => undefined);
    });
    if (background) {
      void background(redactSecrets(persisted, this.backgroundSecrets)).catch((error: unknown) => {
        console.warn("Could not record a background ACP cycle", error instanceof Error ? error.message : String(error));
      });
    }
    if (!message) return;
    if (typeof message.method === "string" && message.id !== undefined) {
      if (message.method === "session/request_permission") {
        this.send({
          jsonrpc: "2.0",
          id: message.id,
          result: acpPermissionDecision((message.params ?? {}) as Record<string, unknown>)
        });
      } else {
        this.send({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: `Unsupported ACP method ${message.method}` }
        });
      }
      return;
    }
    if (message.id !== undefined) {
      const id = String(message.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      clearTimeout(pending.timeout);
      if (message.error && typeof message.error === "object") {
        pending.reject(new Error(String((message.error as { message?: string }).message ?? "ACP request failed")));
      } else {
        pending.resolve((message.result as Record<string, unknown>) ?? {});
      }
    }
  }

  private costSincePreviousReading(message: Record<string, unknown>): number | undefined {
    if (message.method !== "session/update") return undefined;
    const params = message.params as { sessionId?: unknown; update?: { sessionUpdate?: unknown; cost?: { amount?: unknown } } } | undefined;
    const amount = params?.update?.cost?.amount;
    if (params?.update?.sessionUpdate !== "usage_update" || typeof amount !== "number" || !Number.isFinite(amount)) return undefined;
    const session = typeof params.sessionId === "string" ? params.sessionId : "";
    const previous = this.reportedCost.get(session);
    this.reportedCost.set(session, amount);
    if (previous === undefined) return undefined;
    // A lower total means the harness started counting again.
    return amount >= previous ? amount - previous : amount;
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    idleAware = false
  ): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error("ACP session closed"));
    const id = this.nextId++;
    // session/prompt stays open for the whole turn and turns legitimately run
    // longer than 15 minutes, so it uses an idle window instead: keep waiting
    // while the session keeps emitting events, and only give up after
    // ACP_PROMPT_IDLE_MS of complete silence.
    const idleAwareMs = 60 * 60_000;
    const arm = (): NodeJS.Timeout =>
      setTimeout(
        () => {
          const pending = this.pending.get(String(id));
          if (!pending) return;
          if (idleAware && Date.now() - this.lastActivityAt < idleAwareMs) {
            pending.timeout = arm();
            return;
          }
          this.pending.delete(String(id));
          pending.reject(new Error(`Timed out waiting for ACP ${method}`));
        },
        idleAware ? idleAwareMs : 15 * 60_000
      );
    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      this.pending.set(String(id), { method, resolve, reject, timeout: arm() });
    });
    this.send({ jsonrpc: "2.0", id, method, params });
    return promise;
  }

  private send(message: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private rejectPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timeout);
      pending.reject(error);
      this.pending.delete(id);
    }
  }
}

export type { AppServerTurnInput };
