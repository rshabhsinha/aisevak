import { buildCodexAppServerArgs } from "@aisevak/core";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { codexUserInput } from "./promptImages.js";

type JsonRpcId = string | number;

interface JsonRpcMessage {
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

interface PendingRequest {
  method: string;
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
}

class JsonRpcResponseError extends Error {}

export interface AppServerTurnInput {
  id: string;
  message: string;
  messageDeliveryId?: string | null;
  assignmentId?: string | null;
}

export interface AppServerTurnOptions {
  codexBinary: string;
  cwd: string;
  codexHome: string;
  model: string;
  modelOptions?: Array<{ id: string; value: string | number | boolean }>;
  prompt: string;
  threadId?: string | null;
  /** ACP only. No later turn resumes this session, so it is closed when the turn ends. */
  oneShot?: boolean;
  env: NodeJS.ProcessEnv;
  secrets: Array<string | null | undefined>;
  onLine: (line: string, seq: number) => Promise<void>;
  onThreadId: (threadId: string) => Promise<void>;
  /**
   * Acquire a short-lived ownership fence immediately before the provider turn
   * is sent. The returned release function runs after the request is written.
   * Returning null keeps a stale ownership generation from presenting its prompt.
   */
  onBeforeTurnStart?: () => Promise<(() => Promise<void>) | null>;
  onTurnAccepted?: () => Promise<void>;
  shouldCancel: () => Promise<boolean>;
  cancelGraceMs?: number;
  nextInput?: () => Promise<AppServerTurnInput | null>;
  onInputHandled?: (input: AppServerTurnInput, error?: string) => Promise<void>;
  /**
   * ACP only. Receives what the harness emits after this turn ended and before
   * the next one starts: a cycle the harness started on its own, such as
   * Claude Code continuing once a background command it launched finishes.
   * Lines arrive redacted. Errors are the receiver's to handle.
   */
  onBackgroundLine?: (line: string) => Promise<void>;
}

export interface AppServerTurnResult {
  status: "completed" | "failed" | "interrupted";
  threadId: string;
  turnId: string | null;
  rawStdout: string;
  rawStderr: string;
  exitCode: number | null;
  error: string | null;
  promptMayHaveBeenPresented: boolean;
}

interface TurnState {
  options: AppServerTurnOptions;
  threadId: string | null;
  turnId: string | null;
  seq: number;
  rawStdout: string;
  stderrStart: number;
  promptMayHaveBeenPresented: boolean;
  completed: boolean;
  finalStatus: AppServerTurnResult["status"] | null;
  finalError: string | null;
  cancelRequested: boolean;
  eventChain: Promise<void>;
  eventError: Error | null;
  resolveCompleted: () => void;
  completedPromise: Promise<void>;
}

const sessions = new Map<string, PersistentAppServer>();
const idleSessionMs = positiveNumber(process.env.CODEX_APP_SERVER_IDLE_MS, 60 * 60 * 1000);
const backgroundRecheckMs = Math.min(idleSessionMs, 10 * 60 * 1000);
const defaultCancelGraceMs = positiveNumber(process.env.CODEX_APP_SERVER_CANCEL_GRACE_MS, 15_000);

export async function runCodexAppServerTurn(options: AppServerTurnOptions): Promise<AppServerTurnResult> {
  let session = sessions.get(options.codexHome);
  if (session && !session.matches(options)) {
    sessions.delete(options.codexHome);
    await session.close();
    session = undefined;
  }
  if (!session) {
    session = new PersistentAppServer(options, () => {
      if (sessions.get(options.codexHome) === session) sessions.delete(options.codexHome);
    });
    sessions.set(options.codexHome, session);
  }
  return session.runTurn(options);
}

export async function closeAllCodexAppServers(): Promise<void> {
  const active = [...sessions.values()];
  sessions.clear();
  await Promise.all(active.map((session) => session.close()));
}

export function cachedCodexProcessIds(homes: string[] = [...sessions.keys()]): number[] {
  return homes.flatMap(home => { const pid = sessions.get(home)?.processId; return pid ? [pid] : []; });
}
export async function closeIdleCodexSession(home: string): Promise<boolean> {
  const session = sessions.get(home);
  if (!session) return true;
  if (session.isRunning) return false;
  await session.close();
  if (sessions.get(home) === session) sessions.delete(home);
  return true;
}
export async function setCodexThreadArchived(options: Pick<AppServerTurnOptions, "codexBinary"|"cwd"|"codexHome"|"env">,
  threadId: string, archived: boolean): Promise<void> {
  const session = new PersistentAppServer({...options, model:"auto", prompt:"", secrets:[],
    onLine:async()=>{}, onThreadId:async()=>{}, shouldCancel:async()=>false}, ()=>{});
  try { await session.setArchived(threadId, archived); }
  finally { await session.close(); }
}

class PersistentAppServer {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly connectionKey: string;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly loadedThreads = new Set<string>();
  private readonly turnStates = new Map<string, TurnState>();
  private readonly redactionSecrets = new Set<string>();
  private readonly closePromise: Promise<{ code: number | null; error?: Error }>;
  private stdoutBuffer = "";
  private rawStderr = "";
  private nextId = 1;
  private activeTurn: TurnState | null = null;
  private initializePromise: Promise<void> | null = null;
  private closingPromise: Promise<void> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(options: AppServerTurnOptions, onClose: () => void) {
    this.connectionKey = appServerConnectionKey(options);
    this.addSecrets(options.secrets);
    this.child = spawn(options.codexBinary, buildCodexAppServerArgs(), {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"]
    });

    this.closePromise = new Promise((resolve) => {
      this.child.on("error", (error) => {
        this.rejectPending(error);
        resolve({ code: null, error });
      });
      this.child.on("close", (code) => {
        this.rejectPending(new Error(`app-server exited with code ${code ?? "null"}`));
        resolve({ code });
        onClose();
      });
    });

    this.child.stdin.on("error", (error) => {
      this.quarantine(error);
    });

    this.child.stdout.on("data", (chunk) => {
      this.stdoutBuffer += String(chunk);
      const lines = this.stdoutBuffer.split(/\r?\n/);
      this.stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        try {
          this.handleLine(line);
        } catch (error) {
          this.quarantine(error);
          break;
        }
      }
    });
    this.child.stderr.on("data", (chunk) => {
      this.rawStderr += redactText(String(chunk), [...this.redactionSecrets]);
    });
  }

  get processId(): number | undefined { return this.child.pid; }
  get isRunning(): boolean { return this.activeTurn !== null; }
  async setArchived(threadId: string, archived: boolean): Promise<void> {
    await this.initialize();
    try { await this.request(archived ? "thread/archive" : "thread/unarchive", {threadId}); }
    catch (error) {
      // Native 0.160.0 repeats return these exact errors after the file moved.
      // Missing rollouts also leave the application's retained timeline intact.
      const message = error instanceof Error ? error.message : String(error);
      if (!/no (archived )?rollout found for thread id/i.test(message)) throw error;
    }
  }

  matches(options: AppServerTurnOptions): boolean {
    return !this.closed &&
      this.child.exitCode === null &&
      this.child.signalCode === null &&
      this.child.stdin.writable &&
      this.connectionKey === appServerConnectionKey(options);
  }

  async runTurn(options: AppServerTurnOptions): Promise<AppServerTurnResult> {
    if (this.activeTurn) throw new Error(`Codex app-server ${options.codexHome} already has an active turn`);
    if (this.closed) throw new Error(`Codex app-server ${options.codexHome} is closed`);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.addSecrets(options.secrets);
    this.rawStderr = "";

    let resolveCompleted: () => void = () => {};
    const completedPromise = new Promise<void>((resolve) => {
      resolveCompleted = resolve;
    });
    const state: TurnState = {
      options,
      threadId: options.threadId ?? null,
      turnId: null,
      seq: 0,
      rawStdout: "",
      stderrStart: 0,
      promptMayHaveBeenPresented: false,
      completed: false,
      finalStatus: null,
      finalError: null,
      cancelRequested: false,
      eventChain: Promise.resolve(),
      eventError: null,
      resolveCompleted,
      completedPromise
    };
    this.activeTurn = state;

    let monitor: NodeJS.Timeout | null = null;
    let cancellationTimer: NodeJS.Timeout | null = null;
    let monitorTask: Promise<void> = Promise.resolve();
    const cancellationGraceMs =
      options.cancelGraceMs && options.cancelGraceMs > 0 ? options.cancelGraceMs : defaultCancelGraceMs;
    try {
      await this.initialize();
      const threadParams = {
        model: explicitModel(options.model),
        cwd: options.cwd,
        approvalPolicy: "never",
        sandbox: "danger-full-access",
        serviceName: "aisevak",
        persistExtendedHistory: false
      };
      if (state.threadId) {
        if (!this.loadedThreads.has(state.threadId)) {
          try {
            const response = await this.request("thread/resume", {
              ...threadParams,
              threadId: state.threadId,
              excludeTurns: true
            });
            state.threadId = extractThreadId({ result: response }) ?? state.threadId;
          } catch (error) {
            if (!isMissingRolloutError(error)) throw error;
            state.threadId = null;
          }
        }
      }
      if (!state.threadId) {
        const response = await this.request("thread/start", {
          ...threadParams,
          experimentalRawEvents: false
        });
        state.threadId = extractThreadId({ result: response }) ?? null;
      }
      if (!state.threadId) throw new Error("app-server did not return a thread id");
      this.loadedThreads.add(state.threadId);
      await options.onThreadId(state.threadId);

      // Read image attachments before taking the launch fence, which holds row
      // locks until turn/start is sent. codexUserInput never throws.
      const input = await codexUserInput(options.prompt);
      const releaseTurnStartFence = await options.onBeforeTurnStart?.();
      if (options.onBeforeTurnStart && !releaseTurnStartFence) {
        return {
          status: "interrupted",
          threadId: state.threadId,
          turnId: null,
          rawStdout: state.rawStdout,
          rawStderr: this.rawStderr.slice(state.stderrStart),
          exitCode: null,
          error: "provider turn cancelled because run ownership changed before launch",
          promptMayHaveBeenPresented: false
        };
      }

      let turnRequest: Promise<Record<string, unknown>>;
      try {
        turnRequest = this.request("turn/start", {
          threadId: state.threadId,
          input,
          cwd: options.cwd,
          model: explicitModel(options.model),
          ...(stringModelOption(options.modelOptions, "reasoningEffort")
            ? { effort: stringModelOption(options.modelOptions, "reasoningEffort") }
            : {}),
          approvalPolicy: "never",
          sandboxPolicy: { type: "dangerFullAccess" }
        });
        // Closing a quarantined session rejects pending requests synchronously.
        // Attach a handler before releasing the fence so that rejection cannot
        // escape while the original promise is drained below.
        void turnRequest.catch(() => undefined);
        state.promptMayHaveBeenPresented = true;
        try {
          await releaseTurnStartFence?.();
        } catch (error) {
          // turn/start has already crossed the presentation boundary. If the
          // ownership fence cannot be released cleanly, the database outcome
          // is ambiguous and this provider process must never be reused for a
          // replacement turn.
          await this.close().catch(() => undefined);
          await turnRequest.catch(() => undefined);
          throw error;
        }
      } catch (error) {
        // A synchronous request/write failure still needs to release the
        // ownership locks, but it has not presented a provider turn.
        if (!state.promptMayHaveBeenPresented) await releaseTurnStartFence?.();
        throw error;
      }
      let turnResponse: Record<string, unknown>;
      try {
        turnResponse = await turnRequest;
      } catch (error) {
        if (error instanceof JsonRpcResponseError) state.promptMayHaveBeenPresented = false;
        throw error;
      }
      await options.onTurnAccepted?.();
      this.bindTurnId(state, extractTurnId({ result: turnResponse }));
      if (!state.turnId) throw new Error("app-server did not return a turn id");

      let monitorBusy = false;
      let interruptSent = false;
      monitor = setInterval(() => {
        if (monitorBusy || state.completed) return;
        monitorBusy = true;
        monitorTask = this.monitorTurn(state, interruptSent)
          .then((interrupted) => {
            if (!interrupted || interruptSent) return;
            interruptSent = true;
            state.cancelRequested = true;
            cancellationTimer = setTimeout(() => {
              if (state.completed || this.activeTurn !== state) return;
              void this.close().catch(() => undefined);
            }, cancellationGraceMs);
          })
          .finally(() => {
            monitorBusy = false;
          });
        // Monitor callbacks also persist delivery state. Observe their failure
        // while a provider turn is active, not only in runTurn's final cleanup.
        void monitorTask.catch((error: unknown) => {
          this.failCallback(state, error, "turn monitor");
        });
      }, 750);

      const closeOrTurn = await Promise.race([
        state.completedPromise.then(() => ({ kind: "turn" as const })),
        this.closePromise.then((closed) => ({ kind: "close" as const, ...closed }))
      ]);
      if (closeOrTurn.kind === "close" && !state.completed) {
        throw closeOrTurn.error ?? new Error(`app-server exited before turn completed with code ${closeOrTurn.code ?? "null"}`);
      }
      if (monitor) clearInterval(monitor);
      monitor = null;
      // An already-running monitor may receive a late turn/steer response and
      // append its persistence callback. Drain it BEFORE the final event chain.
      await monitorTask;
      await this.drainEvents(state);

      return {
        status: state.finalStatus ?? "failed",
        threadId: state.threadId,
        turnId: state.turnId,
        rawStdout: state.rawStdout,
        rawStderr: this.rawStderr.slice(state.stderrStart),
        exitCode: 0,
        error: state.finalError,
        promptMayHaveBeenPresented: state.promptMayHaveBeenPresented
      };
    } catch (error) {
      if (monitor) clearInterval(monitor);
      monitor = null;
      await monitorTask.catch(() => undefined);
      await this.drainEvents(state).catch(() => undefined);
      // A completed turn can race a delayed persistence failure. Quarantine
      // starts closing synchronously, but the old provider may still execute
      // tools until its actual close event. Do not release this run earlier.
      if (this.closed) await this.closePromise;
      const failure = state.eventError ?? error;
      return {
        status: state.cancelRequested ? "interrupted" : "failed",
        threadId: state.threadId ?? "",
        turnId: state.turnId,
        rawStdout: state.rawStdout,
        rawStderr: this.rawStderr.slice(state.stderrStart),
        exitCode: null,
        error: redactText(failure instanceof Error ? failure.message : String(failure), [...this.redactionSecrets]),
        promptMayHaveBeenPresented: state.promptMayHaveBeenPresented
      };
    } finally {
      if (monitor) clearInterval(monitor);
      if (cancellationTimer) clearTimeout(cancellationTimer);
      await monitorTask.catch(() => undefined);
      if (state.turnId && this.turnStates.get(state.turnId) === state) {
        this.turnStates.delete(state.turnId);
      }
      if (this.activeTurn === state) this.activeTurn = null;
      if (this.closed) {
        this.rawStderr = "";
        this.redactionSecrets.clear();
      }
      this.scheduleIdleCheck(idleSessionMs);
    }
  }

  close(): Promise<void> {
    if (this.closingPromise) return this.closingPromise;
    this.closed = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.rejectPending(new Error("app-server session closed"));
    this.closingPromise = (async () => {
      await stopChild(this.child, this.closePromise.then(({ code }) => code));
      this.turnStates.clear();
      this.loadedThreads.clear();
      this.stdoutBuffer = "";
      // An in-flight monitor may outlast process shutdown. Keep the active
      // turn's redacted diagnostics/redaction set until its result is captured.
      if (!this.activeTurn) {
        this.redactionSecrets.clear();
        this.rawStderr = "";
      }
    })();
    return this.closingPromise;
  }

  private async initialize(): Promise<void> {
    if (!this.initializePromise) {
      this.initializePromise = (async () => {
        await this.request("initialize", {
          clientInfo: { name: "aisevak", title: "Aisevak", version: "0.1.0" },
          capabilities: { experimentalApi: true }
        });
        this.send({ method: "initialized" });
      })();
    }
    return this.initializePromise;
  }

  private async monitorTurn(state: TurnState, interruptSent: boolean): Promise<boolean> {
    if (!state.threadId || !state.turnId) return interruptSent;
    if (!interruptSent && await state.options.shouldCancel()) {
      try {
        await this.request("turn/interrupt", { threadId: state.threadId, turnId: state.turnId });
      } catch {
        await this.close();
      }
      return true;
    }
    if (interruptSent || !state.options.nextInput) return interruptSent;
    const input = await state.options.nextInput();
    if (!input) return interruptSent;
    try {
      const response = await this.request("turn/steer", {
        threadId: state.threadId,
        expectedTurnId: state.turnId,
        input: await codexUserInput(input.message)
      });
      this.bindTurnId(state, extractTurnId({ result: response }));
      await state.options.onInputHandled?.(input);
    } catch (error) {
      await state.options.onInputHandled?.(
        input,
        error instanceof Error ? error.message : String(error)
      );
    }
    return interruptSent;
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      const state = this.activeTurn;
      if (state) this.captureLine(state, trimmed);
      return;
    }

    const messageTurnId = extractTurnId(message);
    const state = (messageTurnId ? this.turnStates.get(messageTurnId) : null) ?? this.activeTurn;
    if (state) {
      this.captureLine(state, this.isRecoveredError(message) ? JSON.stringify({ ...message, aisevakRecovered: true }) : trimmed);
    }

    const maybeThreadId = extractThreadId(message);
    if (state && maybeThreadId && maybeThreadId !== state.threadId) {
      state.threadId = maybeThreadId;
      this.loadedThreads.add(maybeThreadId);
      this.queueEvent(state, () => state.options.onThreadId(maybeThreadId));
    }

    if (message.method && message.id !== undefined) {
      this.handleServerRequest(message);
      return;
    }
    if (message.id !== undefined) {
      const id = String(message.id);
      if (message.error) {
        this.rejectOne(
          id,
          new JsonRpcResponseError(message.error.message ?? `app-server request ${id} failed`)
        );
      } else {
        this.resolveOne(id, message.result ?? {});
      }
      return;
    }
    if (message.method === "turn/started") {
      if (state) this.bindTurnId(state, messageTurnId);
      return;
    }
    if (message.method === "turn/completed") {
      const completedState = (messageTurnId ? this.turnStates.get(messageTurnId) : null) ?? state;
      if (!completedState || completedState.completed) return;
      completedState.completed = true;
      completedState.finalStatus = mapTurnStatus(message);
      completedState.finalError = extractTurnError(message);
      completedState.resolveCompleted();
    }
  }

  /**
   * Failed requests the client recovers from: a resume of a thread with no
   * rollout falls back to thread/start, and a rejected steer is reported on
   * its input instead of failing the turn.
   */
  private isRecoveredError(message: JsonRpcMessage): boolean {
    if (message.method || message.id === undefined || !message.error) return false;
    const method = this.pending.get(String(message.id))?.method;
    if (method === "turn/steer") return true;
    return method === "thread/resume" && isMissingRolloutError(message.error.message ?? "");
  }

  private captureLine(state: TurnState, line: string): void {
    const redacted = redactText(line, [...this.redactionSecrets]);
    state.rawStdout += `${redacted}\n`;
    const seq = state.seq++;
    this.queueEvent(state, () => state.options.onLine(redacted, seq));
  }

  private queueEvent(state: TurnState, persist: () => Promise<void>): void {
    const next = state.eventChain.then(persist);
    state.eventChain = next;
    // Observe rejection immediately, not only after turn/completed arrives.
    // A failed DB write must fail this turn, never become a process-wide
    // unhandled rejection while unrelated provider turns are still running.
    void next.catch((error: unknown) => {
      // Preserve the rejected chain for ordered completion/failure reporting;
      // do not continue later writes or silently turn failure into success.
      this.failCallback(state, error, "event persistence");
    });
  }

  private async drainEvents(state: TurnState): Promise<void> {
    let observed: Promise<void>;
    do {
      observed = state.eventChain;
      await observed;
    } while (observed !== state.eventChain);
  }

  private failCallback(state: TurnState, error: unknown, context: string): void {
    if (!state.eventError) {
      const detail = error instanceof Error ? error.message : String(error);
      state.eventError = new Error(`Codex ${context} failed: ${redactText(detail, [...this.redactionSecrets])}`);
    }
    this.quarantine(state.eventError);
  }

  private bindTurnId(state: TurnState, turnId: string | undefined): void {
    if (!turnId || turnId === state.turnId) return;
    if (state.turnId) this.turnStates.delete(state.turnId);
    state.turnId = turnId;
    this.turnStates.set(turnId, state);
  }

  private handleServerRequest(message: JsonRpcMessage): void {
    if (message.id === undefined || !message.method) return;
    const id = message.id;
    if (message.method === "item/commandExecution/requestApproval") {
      this.send({ id, result: { decision: "acceptForSession" } });
      return;
    }
    if (message.method === "item/fileChange/requestApproval") {
      this.send({ id, result: { decision: "acceptForSession" } });
      return;
    }
    if (message.method === "applyPatchApproval" || message.method === "execCommandApproval") {
      this.send({ id, result: { decision: "approved_for_session" } });
      return;
    }
    if (message.method === "item/permissions/requestApproval") {
      this.send({
        id,
        result: {
          permissions: {
            fileSystem: {
              read: null,
              write: null,
              entries: [{ access: "write", path: { type: "special", value: { kind: "root" } } }]
            },
            network: { enabled: true }
          },
          scope: "session",
          strictAutoReview: false
        }
      });
      return;
    }
    this.send({
      id,
      error: { code: -32601, message: `Aisevak runner does not handle app-server request ${message.method}` }
    });
  }

  private send(message: unknown): void {
    if (this.closed || !this.child.stdin.writable) throw new Error("app-server stdin is closed");
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = `aisevak-${this.nextId++}`;
    const timeout = setTimeout(() => {
      this.rejectOne(id, new Error(`Timed out waiting for app-server response to ${method}`));
    }, 30_000);
    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject, timeout });
    });
    try {
      this.send({ id, method, params });
    } catch (error) {
      clearTimeout(timeout);
      this.pending.delete(id);
      throw error;
    }
    return promise;
  }

  private rejectOne(id: string, error: Error): void {
    const waiter = this.pending.get(id);
    if (!waiter) return;
    clearTimeout(waiter.timeout);
    this.pending.delete(id);
    waiter.reject(error);
  }

  private resolveOne(id: string, value: Record<string, unknown>): void {
    const waiter = this.pending.get(id);
    if (!waiter) return;
    clearTimeout(waiter.timeout);
    this.pending.delete(id);
    waiter.resolve(value);
  }

  private rejectPending(error: Error): void {
    for (const id of [...this.pending.keys()]) this.rejectOne(id, error);
  }

  private quarantine(error: unknown): void {
    if (this.closed) return;
    const reason = error instanceof Error ? error : new Error(String(error));
    this.rejectPending(reason);
    void this.close().catch(() => undefined);
  }

  private addSecrets(secrets: Array<string | null | undefined>): void {
    for (const secret of secrets) if (secret && secret.length >= 6) this.redactionSecrets.add(secret);
  }

  private scheduleIdleCheck(delay: number): void {
    if (this.closed) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      void this.closeIfIdle();
    }, delay);
    this.idleTimer.unref();
  }

  private async closeIfIdle(): Promise<void> {
    this.idleTimer = null;
    if (this.activeTurn || this.closed) return;
    try {
      for (const threadId of this.loadedThreads) {
        const response = await this.request("thread/backgroundTerminals/list", { threadId, limit: 1 });
        if (Array.isArray(response.data) && response.data.length > 0) {
          this.scheduleIdleCheck(backgroundRecheckMs);
          return;
        }
      }
    } catch {
      // A dead or incompatible app-server is safe to replace on the next turn.
    }
    await this.close();
  }
}

function mapTurnStatus(message: JsonRpcMessage): AppServerTurnResult["status"] {
  const turn = recordValue(message.params?.turn);
  const status = stringValue(turn?.status);
  if (status === "completed") return "completed";
  if (status === "interrupted") return "interrupted";
  return "failed";
}

function extractTurnError(message: JsonRpcMessage): string | null {
  const turn = recordValue(message.params?.turn);
  const error = recordValue(turn?.error);
  return stringValue(error?.message) ?? null;
}

function extractThreadId(message: JsonRpcMessage): string | undefined {
  const params = recordValue(message.params);
  const result = recordValue(message.result);
  return (
    stringValue(params?.threadId) ??
    stringValue(recordValue(params?.thread)?.id) ??
    stringValue(result?.threadId) ??
    stringValue(recordValue(result?.thread)?.id)
  );
}

function extractTurnId(message: JsonRpcMessage): string | undefined {
  const params = recordValue(message.params);
  const result = recordValue(message.result);
  return (
    stringValue(params?.turnId) ??
    stringValue(recordValue(params?.turn)?.id) ??
    stringValue(result?.turnId) ??
    stringValue(recordValue(result?.turn)?.id)
  );
}

function explicitModel(model: string | null | undefined): string | null {
  return model && !["default", "auto", "codex-default"].includes(model.trim().toLowerCase())
    ? model
    : null;
}

function isMissingRolloutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no rollout found for thread id/i.test(message);
}

function stringModelOption(
  options: AppServerTurnOptions["modelOptions"],
  id: string
): string | undefined {
  const value = options?.find((option) => option.id === id)?.value;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function redactText(text: string, secrets: Array<string | null | undefined>): string {
  let redacted = text;
  for (const secret of secrets) {
    if (!secret || secret.length < 6) continue;
    redacted = redacted.split(secret).join("[REDACTED]");
  }
  return redacted;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function appServerConnectionKey(options: AppServerTurnOptions): string {
  const environment = Object.entries(options.env)
    .filter(([, value]) => value !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return JSON.stringify([options.codexBinary, options.cwd, environment]);
}

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function stopChild(
  child: ChildProcessWithoutNullStreams,
  closePromise: Promise<number | null>
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    await closePromise;
    return;
  }
  child.stdin.end();
  child.kill("SIGTERM");
  await Promise.race([closePromise.catch(() => null), sleep(2000)]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  // Sending SIGKILL is not proof of exit; every closing caller waits for the
  // actual process/stdio close before a replacement may reuse this runtime.
  await closePromise;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
