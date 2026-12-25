import {
  buildCodexConfigToml,
  buildDispatcherPrompt,
  buildScheduledAgentPrompt,
  codexChatGptAuthSecrets,
  CODEX_CHATGPT_AUTH_SECRET_NAME,
  isDefaultProviderInstance,
  providerInstanceSecretName,
  createPool,
  decryptSecret,
  encryptSecret,
  extractPromptSkillNames,
  createRuntimeNormalizer,
  hashToken,
  managedCodexHome,
  managedGithubRepoPath,
  managedWorktreePath,
  newSessionToken,
  nextScheduleRunAt,
  normalizeCodexSkillSnapshots,
  parseCodexChatGptAuthFile,
  redactSecrets,
  resolveCodexBinary,
  resolveCursorBinary,
  resolveClaudeAcpBinary,
  resolveDevinBinary,
  resolveOpenCodeBinary,
  serializeCodexChatGptAuthFile,
  runMigrations,
  ensureConcurrentIndexes,
  backfillUsageEvents,
  USAGE_EVENT_PREDICATE,
  serializeCodexSkillSnapshots,
  withTransaction,
  type CodexSkillSnapshot,
  type CodexChatGptAuthFile,
  type DbPool,
  type ProviderDriver,
  type RuntimeNormalizer
} from "@aisevak/core";
import { agentToolScript } from "@aisevak/cli";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  closeAllCodexAppServers,
  closeIdleCodexSession,
  runCodexAppServerTurn,
  type AppServerTurnInput,
  type AppServerTurnOptions
} from "./appServerClient.js";
import { closeAllAcpSessions } from "./acpClient.js";
import { materializeHarnessAuth, runHarnessTurn } from "./harnessRuntime.js";
import { createBackgroundCycleRecorder } from "./backgroundCycles.js";
import { lastSessionCost } from "./sessionCost.js";
import { launchClaudeAccount, settleClaudeAccount, type LaunchedClaudeAccount } from "./claudeAccounts.js";
import { heldProviderAccounts, heldUntil, settleProviderAccount, UNSET_ACCOUNT_ID } from "./accountHolds.js";
import {
  agentGithubEnvironment,
  authenticateGithubCli,
  discoverGithubRepositories,
  githubAccountLogin,
  resetGithubCliStorage,
  runGitCommand,
  safeChildEnvironment
} from "./githubCli.js";
import { pruneHeartbeatRollouts } from "./heartbeatRollouts.js";
import { sweepLifecycleCleanup } from "./lifecycleCleanup.js";
import { sweepRetention } from "./retention.js";
import { recreateManagedWorktree } from "./worktreeCleanup.js";
import { skillMarkdown } from "./skillMarkdown.js";
import { MAX_USAGE_LIMIT_WAITS, parseUsageLimit, usageLimitRetryAt, withUsageLimitPreamble } from "./providerLimits.js";
import { encodePostgresJson, encodePostgresText } from "./postgresText.js";
import {
  bootRecoveryScope,
  currentRunnerId,
  legacyCoordination,
  recoverableRunPredicate,
  RUN_LEASE_MS,
  runTakenOver,
  startRunLeaseHeartbeat,
  trackActiveRun,
  activeRunIds,
  withInterruptedPreamble,
  type RecoveryScope
} from "./runLeases.js";
import { startMemoryGuard } from "./memoryGuard.js";

const env = {
  managedRoot: resolve(process.env.MANAGED_ROOT ?? "/srv/aisevak"),
  codexBinary: resolveCodexBinary(process.env.CODEX_BINARY),
  cursorBinary: resolveCursorBinary(process.env.CURSOR_BINARY),
  openCodeBinary: resolveOpenCodeBinary(process.env.OPENCODE_BINARY),
  devinBinary: resolveDevinBinary(process.env.DEVIN_BINARY),
  claudeBinary: resolveClaudeAcpBinary(process.env.CLAUDE_ACP_BINARY),
  codexHostAuthJson: process.env.CODEX_HOST_AUTH_JSON ?? join(homedir(), ".codex", "auth.json"),
  databaseUrl: process.env.DATABASE_URL,
  pollMs: Number(process.env.RUNNER_POLL_MS ?? "1500"),
  maxConcurrency: positiveNumber(process.env.RUNNER_MAX_CONCURRENCY, 4, 32),
  dispatcherHeartbeatMs: Number(process.env.DISPATCHER_HEARTBEAT_MS ?? "300000"),
  apiUrl: process.env.API_URL ?? "http://localhost:8787",
  secretKey: process.env.SECRET_KEY ?? "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  githubBinary: process.env.GITHUB_CLI ?? "gh",
  githubHost: process.env.GITHUB_HOST ?? "github.com"
};

let shuttingDown = false;
const activeRunJobs = new Set<Promise<void>>();

interface ImportJob {
  id: string;
  github_repository_id: string;
  local_path: string | null;
  owner: string;
  name: string;
  full_name: string;
  clone_url: string;
  default_branch: string;
  connection_id: string;
}

interface GithubConnectionJob {
  id: string;
  status: "pending" | "sync_requested" | "disconnect_requested";
  pat_secret_id: string | null;
}

interface RunJob {
  id: string;
  task_id: string;
  task_number: number;
  task_status: string;
  work_scope: string;
  work_key: string;
  parent_task_number: number | null;
  orchestration_policy: unknown;
  active_assignments: number;
  active_children: number;
  task_session_id: string;
  agent_thread_id: string | null;
  agent_thread_generation: number;
  ownership_generation: number | null;
  prompt: string;
  model: string;
  model_options: Array<{ id: string; value: string | number | boolean }>;
  cwd: string;
  branch: string | null;
  codex_home: string;
  codex_thread_id: string | null;
  workspace_mode: "direct" | "git_worktree" | "unknown" | "projectless";
  workspace_key: string;
  workspace_source: "local_path" | "github" | "unknown" | "projectless";
  skills_snapshot: CodexSkillSnapshot[];
  agent_id: string;
  coordination_thread_id: string | null;
  provider_driver: ProviderDriver;
  provider_instance_id: string | null;
}

interface DispatcherJob {
  id: string;
  agent_thread_id: string | null;
  agent_thread_generation: number;
  ownership_generation: number | null;
  task_id: string | null;
  task_number: number | null;
  task_status: string | null;
  work_scope: string | null;
  work_key: string | null;
  parent_task_number: number | null;
  orchestration_policy: unknown;
  active_assignments: number;
  active_children: number;
  prompt: string;
  model: string;
  model_options: Array<{ id: string; value: string | number | boolean }>;
  cwd: string;
  codex_home: string;
  codex_thread_id: string | null;
  skills_snapshot: CodexSkillSnapshot[];
  scope: string;
  agent_id: string;
  agent_kind: "worker" | "dispatcher";
  agent_name: string;
  agent_description: string;
  agent_instructions: string;
  coordination_thread_id: string | null;
  thread_work_scope: string | null;
  thread_work_key: string | null;
  workspace_key: string;
  workspace_mode: string;
  message_delivery_id: string | null;
  assignment_id: string | null;
  assignment_number: number | null;
  assignment_key: string | null;
  assignment_status: string | null;
  assignment_attempt: number | null;
  provider_driver: ProviderDriver;
  provider_instance_id: string | null;
}

async function main(): Promise<void> {
  // A failed query ends the agent turn that made it, so the runner waits out a
  // busy host. The API keeps the short default: its callers can retry.
  const pool = createPool(env.databaseUrl, { connectionTimeoutMillis: 60_000 });
  await runMigrations(pool);
  await mkdir(env.managedRoot, { recursive: true });
  await mkdir(sharedNpmCacheDir(), { recursive: true });
  // Built concurrently in the background: live turns keep writing events meanwhile.
  void ensureConcurrentIndexes(pool).then(
    // Without the indexes the copy would scan every stored event.
    () => backfillUsageEvents(pool).then(
      (copied) => { if (copied !== null) console.info(`Copied ${copied} stored usage events for the cost tab`); },
      (error) => console.error("Copying stored usage events failed; retried at the next boot", error)
    ),
    (error) => console.error("Building event indexes failed; the usage copy waits for the next boot", error)
  );
  await recoverInterruptedGithubJobs(pool);
  await recoverAmbiguousWorkspaceRuns(pool);
  const bootScope = bootRecoveryScope();
  await recoverInterruptedCoordinationRuns(pool, bootScope);
  await recoverInterruptedDispatcherRuns(pool, bootScope);
  await recoverInterruptedWorkerRuns(pool, bootScope);
  await recoverStaleAgentThreadRuns(pool);
  const stopHeartbeat = startRunLeaseHeartbeat(pool, bootScope.runnerId);
  const stopMemoryGuard = await startMemoryGuard();
  const sweepScope: RecoveryScope = { runnerId: bootScope.runnerId, boot: false };

  const beginShutdown = () => {
    shuttingDown = true;
  };
  process.on("SIGINT", beginShutdown);
  process.on("SIGTERM", beginShutdown);

  console.log(
    `Aisevak runner started (Codex: ${env.codexBinary}, Cursor: ${env.cursorBinary}, OpenCode: ${env.openCodeBinary}, Devin: ${env.devinBinary}, Claude Code: ${env.claudeBinary})`
  );
  let cleanupJob: Promise<void> | null = null;
  let nextCleanupAt = 0;
  let retentionJob: Promise<void> | null = null;
  let nextRetentionAt = Date.now() + 60_000;
  let nextLeaseSweepAt = Date.now() + RUN_LEASE_MS;
  while (!shuttingDown) {
    if (Date.now() >= nextLeaseSweepAt) {
      // Other runners' turns whose lease expired: their runner died.
      nextLeaseSweepAt = Date.now() + RUN_LEASE_MS / 2;
      await recoverExpiredRunLeases(pool, sweepScope).catch((error) => console.error("Run lease recovery failed", error));
    }
    if (process.platform === "linux" && !cleanupJob && Date.now() >= nextCleanupAt) {
      nextCleanupAt = Date.now() + 60_000;
      cleanupJob = sweepLifecycleCleanup(pool, env.managedRoot, env.codexBinary)
        .catch(error => console.error("Lifecycle cleanup failed", error))
        .finally(() => { cleanupJob = null; });
    }
    if (process.platform === "linux" && !retentionJob && Date.now() >= nextRetentionAt) {
      nextRetentionAt = Date.now() + RETENTION_SWEEP_MS;
      retentionJob = sweepRetention(pool, env.managedRoot)
        .then((result) => {
          const deleted = Object.entries(result.deleted).map(([table, count]) => `${table} ${count}`).join(", ");
          for (const failure of result.errors) console.error(`Retention step failed: ${failure}`);
          if (result.archivedThreads || result.purgedThreads || deleted || result.removedPaths) {
            console.info(`Retention: archived ${result.archivedThreads} idle chats, purged ${result.purgedThreads} archived chats, removed ${result.removedPaths} paths${deleted ? `, deleted ${deleted}` : ""}${result.complete ? "" : " (continuing next sweep)"}`);
          }
          // A backlog continues soon instead of waiting a full interval.
          if (!result.complete) nextRetentionAt = Date.now() + 60_000;
        })
        .catch(error => console.error("Retention sweep failed", error))
        .finally(() => { retentionJob = null; });
    }
    startAvailableRunJobs(pool, activeRunJobs, env.maxConcurrency);
    // Each step fails on its own: one broken schedule or import must not stop
    // the others (or the heartbeat) from running.
    for (const step of [processOneGithubConnection, processOneImportJob, enqueueDueSchedule, enqueueDispatcherHeartbeat]) {
      try {
        await step(pool);
      } catch (error) {
        console.error(`runner loop error in ${step.name}`, error);
      }
    }
    if (!shuttingDown) startAvailableRunJobs(pool, activeRunJobs, env.maxConcurrency);
    await sleep(env.pollMs);
  }
  await waitForRunJobs(activeRunJobs);
  stopHeartbeat();
  stopMemoryGuard();
  if (cleanupJob) await cleanupJob;
  if (retentionJob) await retentionJob;
  await closeAllCodexAppServers();
  await closeAllAcpSessions();
  await pool.end();
}

export function startAvailableRunJobs(
  pool: DbPool,
  activeJobs: Set<Promise<void>>,
  maxConcurrency: number,
  runFunctions: Array<(pool: DbPool) => Promise<boolean | void>> = [processOneDispatcherRun, processOneRunJob]
): void {
  if (runFunctions.length === 0) return;
  const limit = Math.max(1, Math.floor(maxConcurrency));
  let functionIndex = 0;
  while (!shuttingDown && activeJobs.size < limit) {
    const selectedIndex = functionIndex % runFunctions.length;
    const runFunction = runFunctions[selectedIndex];
    functionIndex += 1;
    if (!runFunction) return;
    const job = Promise.resolve()
      .then(async () => {
        const claimed = await runFunction(pool);
        if (claimed !== false || runFunctions.length < 2) return;
        for (let offset = 1; offset < runFunctions.length; offset += 1) {
          const fallback = runFunctions[(selectedIndex + offset) % runFunctions.length];
          if (!fallback) continue;
          if ((await fallback(pool)) !== false) return;
        }
      })
      .catch((error) => {
        console.error("runner run job error", error);
      });
    activeJobs.add(job);
    void job.finally(() => activeJobs.delete(job));
  }
}

export async function waitForRunJobs(activeJobs: Set<Promise<void>>): Promise<void> {
  while (activeJobs.size > 0) {
    await Promise.all([...activeJobs]);
  }
}

async function recoverInterruptedGithubJobs(pool: DbPool): Promise<void> {
  await pool.query(
    `UPDATE github_connections
     SET status = CASE
           WHEN status = 'disconnecting' THEN 'disconnect_requested'
           WHEN pat_secret_id IS NOT NULL THEN 'pending'
           ELSE 'sync_requested'
         END,
         updated_at = now()
     WHERE auth_mode = 'pat' AND status IN ('syncing', 'disconnecting')`
  );
  await pool.query(
    `UPDATE repo_import_jobs
     SET status = 'queued', started_at = NULL, updated_at = now()
     WHERE status = 'running'`
  );
}

export async function recoverAmbiguousWorkspaceRuns(pool: DbPool): Promise<void> {
  const error = "The queued turn was cancelled because its immutable workspace snapshot is unavailable";
  const ambiguousWorkspacePredicate = `
         AND (workspace_key = '' OR workspace_mode = 'unknown' OR workspace_source = 'unknown')
         AND NOT (
           workspace_key = ''
           AND workspace_mode = 'projectless'
           AND workspace_source = 'projectless'
         )`;
  await withTransaction(pool, async (client) => {
    const workers = await client.query<{ id: string }>(
      `UPDATE task_runs
       SET status = 'cancelled', error = $1, finished_at = now(), updated_at = now()
       WHERE status = 'queued'
         ${ambiguousWorkspacePredicate}
       RETURNING id`,
      [error]
    );
    for (const run of workers.rows) {
      await appendRunCancelEvent(client, "worker", run.id, error);
      await failPendingAgentTurnInputsInTransaction(client, "worker", run.id, "cancelled");
    }

    const dispatchers = await client.query<{ id: string; message_delivery_id: string | null }>(
      `UPDATE dispatcher_runs
       SET status = 'cancelled', error = $1, finished_at = now(), updated_at = now()
       WHERE status = 'queued'
         ${ambiguousWorkspacePredicate}
         AND (
           task_id IS NOT NULL
           OR agent_thread_id IS NOT NULL
         )
       RETURNING id, message_delivery_id`,
      [error]
    );
    for (const run of dispatchers.rows) {
      await appendRunCancelEvent(client, "dispatcher", run.id, error);
      if (run.message_delivery_id) {
        await client.query(
          `UPDATE message_deliveries
           SET status = 'failed', completed_at = now(), error = $2, updated_at = now()
           WHERE id = $1 AND status IN ('queued', 'retrying', 'running')`,
          [run.message_delivery_id, error]
        );
        await markAssignmentDeliveryTerminal(client, run.message_delivery_id, error, "cancelled");
        await cancelQueuedDeliveryRuns(client, run.message_delivery_id, error);
      }
      // A requeued run would inherit the same unavailable workspace snapshot.
      await failPendingAgentTurnInputsInTransaction(client, "dispatcher", run.id, "cancelled", { requeueQueued: false });
    }
  });
}

export async function recoverInterruptedCoordinationRuns(pool: DbPool, scope: RecoveryScope = bootRecoveryScope()): Promise<void> {
  const recoverable = recoverableRunPredicate(scope, "dispatcher_runs", "$1");
  const interrupted = await pool.query<{
    id: string;
    status: "running" | "cancel_requested";
    message_delivery_id: string | null;
  }>(
    `SELECT id, status::text, message_delivery_id
     FROM dispatcher_runs
     WHERE scope = 'coordination'
       AND status IN ('running', 'cancel_requested')
       AND ${recoverable}
     ORDER BY started_at ASC NULLS FIRST, id ASC`,
    [scope.runnerId]
  );
  const executing = new Set(activeRunIds("dispatcher"));
  interrupted.rows = interrupted.rows.filter((run) => !executing.has(run.id));

  for (const run of interrupted.rows) {
    const finalStatus = run.status === "cancel_requested" ? "cancelled" : "failed";
    const error =
      run.status === "cancel_requested"
        ? "The coordination turn was cancelled when the runner stopped"
        : "The coordination turn was interrupted when the runner stopped";
    await withTransaction(pool, async (client) => {
      const locked = await client.query<{ message_delivery_id: string | null; status: string }>(
        `SELECT message_delivery_id, status::text
         FROM dispatcher_runs
         WHERE id = $1 AND ${recoverableRunPredicate(scope, "dispatcher_runs", "$2")}
         FOR UPDATE`,
        [run.id, scope.runnerId]
      );
      const current = locked.rows[0];
      if (!current || !["running", "cancel_requested"].includes(current.status)) return;
      await client.query(
        `UPDATE dispatcher_runs
         SET status = $2::run_status,
             error = $3,
             finished_at = now(),
             updated_at = now()
         WHERE id = $1`,
        [run.id, finalStatus, error]
      );
      await appendRunCancelEvent(client, "dispatcher", run.id, error);
      const deliveryId = current.message_delivery_id ?? run.message_delivery_id;
      const settled = Boolean(deliveryId && await settleDeliveryByAssignment(client, deliveryId, error));
      // A delivery the provider never acknowledged was not seen by the
      // recipient, so a runner restart retries it rather than dropping it.
      // One it did see is redelivered with an "interrupted" note: the
      // assignment stays running until its attempt limit.
      const requeued = settled || Boolean(
        deliveryId &&
          finalStatus === "failed" &&
          (await requeueUnpresentedRunDelivery(client, run.id, deliveryId, error) ||
            (!legacyCoordination() && await redeliverInterruptedRun(client, run.id, deliveryId, error)))
      );
      if (deliveryId && !requeued) {
        await client.query(
          `UPDATE message_deliveries
           SET status = 'failed', completed_at = now(), error = $2, updated_at = now(),
               failure_notified_at = CASE WHEN $3::boolean THEN now() ELSE failure_notified_at END
           WHERE id = $1 AND status IN ('queued', 'retrying', 'running')`,
          [deliveryId, error, finalStatus === "cancelled"]
        );
        await markAssignmentDeliveryTerminal(client, deliveryId, error, finalStatus === "cancelled" ? "cancelled" : "blocked");
        await cancelQueuedDeliveryRuns(client, deliveryId, error);
      }
      await failPendingAgentTurnInputsInTransaction(client, "dispatcher", run.id, finalStatus);
    });
  }

  // The rest repairs crash windows between a run's terminal update and its
  // delivery's. While runners are live those windows are normal (a finalizer
  // is mid-flight), so only a boot, which owns its previous process's
  // leftovers, repairs them.
  if (!scope.boot) return;
  const interruptedDeliveries = await pool.query<{
    run_id: string;
    message_delivery_id: string;
    run_status: string;
  }>(
    `SELECT dispatcher_runs.id AS run_id, dispatcher_runs.message_delivery_id, dispatcher_runs.status::text AS run_status
     FROM dispatcher_runs
     JOIN message_deliveries ON message_deliveries.id = dispatcher_runs.message_delivery_id
     WHERE dispatcher_runs.scope = 'coordination'
       AND dispatcher_runs.status IN ('succeeded', 'failed', 'cancelled')
       AND message_deliveries.status = 'running'`
  );
  for (const delivery of interruptedDeliveries.rows) {
    await withTransaction(pool, async (client) => {
      const status = delivery.run_status === "succeeded" ? "completed" : "failed";
      const error = delivery.run_status === "succeeded"
        ? null
        : "The coordination delivery was interrupted when the runner stopped";
      if (error && await settleDeliveryByAssignment(client, delivery.message_delivery_id, error)) return;
      await client.query(
        `UPDATE message_deliveries
         SET status = $2, completed_at = now(), error = $3, updated_at = now()
         WHERE id = $1 AND status = 'running'`,
        [delivery.message_delivery_id, status, error]
      );
      if (error) await markAssignmentDeliveryTerminal(client, delivery.message_delivery_id, error, "blocked");
      await cancelQueuedDeliveryRuns(client, delivery.message_delivery_id, error ?? "Delivery completed");
    });
  }

  const terminalInputs = await pool.query<{
    input_id: string;
    message_delivery_id: string | null;
    input_status: "queued" | "delivering";
    run_status: "succeeded" | "failed" | "cancelled";
  }>(
    `SELECT agent_turn_inputs.id AS input_id,
            agent_turn_inputs.message_delivery_id,
            agent_turn_inputs.status::text AS input_status,
            dispatcher_runs.status::text AS run_status
     FROM agent_turn_inputs
     JOIN dispatcher_runs ON dispatcher_runs.id = agent_turn_inputs.dispatcher_run_id
     WHERE agent_turn_inputs.status IN ('queued', 'delivering')
       AND dispatcher_runs.scope = 'coordination'
       AND dispatcher_runs.status IN ('succeeded', 'failed', 'cancelled')`
  );
  for (const input of terminalInputs.rows) {
    const delivered = input.input_status === "delivering" && input.run_status === "succeeded";
    const inputError = delivered
      ? null
      : input.run_status === "cancelled"
        ? "The coordination turn was stopped before this message could be delivered"
        : "The coordination turn finished before this message could be delivered";
    await withTransaction(pool, async (client) => {
      if (input.input_status === "queued" && await requeueUnpresentedAgentTurnInput(client, input.input_id)) return;
      const updated = await client.query(
        `UPDATE agent_turn_inputs
         SET status = $2,
             error = $3,
             delivered_at = CASE WHEN $2 = 'delivered' THEN COALESCE(delivered_at, now()) ELSE delivered_at END,
             updated_at = now()
         WHERE id = $1 AND status IN ('queued', 'delivering')
         RETURNING message_delivery_id`,
        [input.input_id, delivered ? "delivered" : "failed", inputError]
      );
      const deliveryId = updated.rows[0]?.message_delivery_id ?? input.message_delivery_id;
      if (!deliveryId) return;
      if (inputError && await settleDeliveryByAssignment(client, deliveryId, inputError, {
        presented: input.input_status === "delivering"
      })) return;
      await client.query(
        `UPDATE message_deliveries
         SET status = $2, completed_at = now(), error = $3, updated_at = now()
         WHERE id = $1 AND status IN ('queued', 'retrying', 'running')`,
        [deliveryId, delivered ? "completed" : "failed", inputError]
      );
      if (inputError) await markAssignmentDeliveryTerminal(client, deliveryId, inputError, "blocked");
      await cancelQueuedDeliveryRuns(client, deliveryId, inputError ?? "Delivery completed");
    });
  }
}

export async function recoverInterruptedDispatcherRuns(pool: DbPool, scope: RecoveryScope = bootRecoveryScope()): Promise<void> {
  const interrupted = await pool.query<{
    id: string;
    status: "running" | "cancel_requested";
    message_delivery_id: string | null;
    agent_thread_id: string | null;
  }>(
    `SELECT id, status::text, message_delivery_id, agent_thread_id
     FROM dispatcher_runs
     WHERE scope <> 'coordination'
       AND status IN ('running', 'cancel_requested')
       AND ${recoverableRunPredicate(scope, "dispatcher_runs", "$1")}
     ORDER BY started_at ASC NULLS FIRST, id ASC`,
    [scope.runnerId]
  );
  const executing = new Set(activeRunIds("dispatcher"));
  interrupted.rows = interrupted.rows.filter((run) => !executing.has(run.id));

  for (const run of interrupted.rows) {
    const finalStatus = run.status === "cancel_requested" ? "cancelled" : "failed";
    const error =
      run.status === "cancel_requested"
        ? "The dispatcher turn was cancelled when the runner stopped"
        : "The dispatcher turn was interrupted when the runner stopped";
    await withTransaction(pool, async (client) => {
      const locked = await client.query<{ message_delivery_id: string | null; status: string }>(
        `SELECT message_delivery_id, status::text
         FROM dispatcher_runs
         WHERE id = $1 AND ${recoverableRunPredicate(scope, "dispatcher_runs", "$2")}
         FOR UPDATE`,
        [run.id, scope.runnerId]
      );
      const current = locked.rows[0];
      if (!current || !["running", "cancel_requested"].includes(current.status)) return;
      await client.query(
        `UPDATE dispatcher_runs
         SET status = $2::run_status,
             error = $3,
             finished_at = now(),
             updated_at = now()
         WHERE id = $1`,
        [run.id, finalStatus, error]
      );
      await appendRunCancelEvent(client, "dispatcher", run.id, error);
      const deliveryId = current.message_delivery_id ?? run.message_delivery_id;
      if (deliveryId) {
        await client.query(
          `UPDATE message_deliveries
           SET status = 'failed', completed_at = now(), error = $2, updated_at = now()
           WHERE id = $1 AND status IN ('queued', 'retrying', 'running')`,
          [deliveryId, error]
        );
        await markAssignmentDeliveryTerminal(client, deliveryId, error, finalStatus === "cancelled" ? "cancelled" : "blocked");
        await cancelQueuedDeliveryRuns(client, deliveryId, error);
      }
      await failPendingAgentTurnInputsInTransaction(client, "dispatcher", run.id, finalStatus);
      if (run.agent_thread_id) {
        await client.query(
          `UPDATE agent_threads
           SET last_activity_at = now(), updated_at = now()
           WHERE id = $1`,
          [run.agent_thread_id]
        );
      }
    });
  }
}

// Worker turns left running by a runner that stopped. Before leases nothing
// recovered them, so they stayed 'running' forever and blocked every later
// turn on their agent thread. The task itself is left as it is: an interrupted
// turn says nothing about whether the task is done.
export async function recoverInterruptedWorkerRuns(pool: DbPool, scope: RecoveryScope = bootRecoveryScope()): Promise<void> {
  const interrupted = await pool.query<{ id: string; status: "running" | "cancel_requested"; agent_thread_id: string | null }>(
    `SELECT id, status::text, agent_thread_id
     FROM task_runs
     WHERE status IN ('running', 'cancel_requested')
       AND ${recoverableRunPredicate(scope, "task_runs", "$1")}
     ORDER BY started_at ASC NULLS FIRST, id ASC`,
    [scope.runnerId]
  );
  const executing = new Set(activeRunIds("worker"));
  interrupted.rows = interrupted.rows.filter((run) => !executing.has(run.id));
  for (const run of interrupted.rows) {
    const finalStatus = run.status === "cancel_requested" ? "cancelled" : "failed";
    const error = run.status === "cancel_requested"
      ? "The worker turn was cancelled when the runner stopped"
      : "The worker turn was interrupted when the runner stopped";
    await withTransaction(pool, async (client) => {
      const updated = await client.query<{ id: string }>(
        `UPDATE task_runs
         SET status = $2::run_status, error = $3, finished_at = now(), updated_at = now()
         WHERE id = $1 AND status IN ('running', 'cancel_requested')
           AND ${recoverableRunPredicate(scope, "task_runs", "$4")}
         RETURNING id`,
        [run.id, finalStatus, error, scope.runnerId]
      );
      if (!updated.rows[0]) return;
      await appendRunCancelEvent(client, "worker", run.id, error);
      await failPendingAgentTurnInputsInTransaction(client, "worker", run.id, finalStatus);
      if (run.agent_thread_id) {
        await client.query("UPDATE agent_threads SET last_activity_at = now(), updated_at = now() WHERE id = $1", [run.agent_thread_id]);
      }
    });
  }
}

// systemd stops the whole service process group, so a runner stop or restart
// (every deploy) also kills the harnesses of in-flight turns. A dispatcher
// turn that fails while this runner is stopping was most likely killed by
// that stop: it is left 'running' under this runner's lease instead of
// finalized, and the next boot of this runner recovers it. A coordination
// turn's message (and any input it had presented) is redelivered with an
// "interrupted" note; other dispatcher turns are recovered as failed.
// Succeeded turns and our own cancellations (Stop, ownership changes)
// finalize as usual.
export function deferFinalizationForShutdown(stopping: boolean, finalStatus: "succeeded" | "failed" | "cancelled"): boolean {
  return stopping && finalStatus === "failed" && !legacyCoordination();
}

export async function recoverExpiredRunLeases(pool: DbPool, scope: RecoveryScope): Promise<void> {
  await recoverInterruptedCoordinationRuns(pool, scope);
  await recoverInterruptedDispatcherRuns(pool, scope);
  await recoverInterruptedWorkerRuns(pool, scope);
}

export async function recoverStaleAgentThreadRuns(pool: DbPool): Promise<void> {
  const error = "The queued turn was cancelled because thread ownership changed before it started";
  while (true) {
    const recovered = await withTransaction(pool, async (client) => {
      const workerThread = await client.query<{ id: string }>(
        `SELECT agent_threads.id
         FROM agent_threads
         JOIN task_runs ON task_runs.agent_thread_id = agent_threads.id
         WHERE task_runs.status = 'queued'
           AND task_runs.agent_thread_generation <> agent_threads.ownership_generation
         ORDER BY task_runs.queued_at ASC, task_runs.id ASC
         LIMIT 1
         FOR UPDATE OF agent_threads SKIP LOCKED`
      );
      const workerThreadId = workerThread.rows[0]?.id;
      if (workerThreadId) {
        const run = await client.query<{ id: string }>(
          `SELECT id
           FROM task_runs
           WHERE agent_thread_id = $1
             AND status = 'queued'
             AND agent_thread_generation <> (SELECT ownership_generation FROM agent_threads WHERE id = $1)
           ORDER BY queued_at ASC, id ASC
           LIMIT 1
           FOR UPDATE`,
          [workerThreadId]
        );
        const runId = run.rows[0]?.id;
        if (!runId) return false;
        await client.query(
          `UPDATE task_runs
           SET status = 'cancelled', error = $2, finished_at = now(), updated_at = now()
           WHERE id = $1`,
          [runId, error]
        );
        await appendRunCancelEvent(client, "worker", runId, error);
        await failPendingAgentTurnInputsInTransaction(client, "worker", runId, "cancelled");
        return true;
      }

      const dispatcherThread = await client.query<{ id: string }>(
        `SELECT agent_threads.id
         FROM agent_threads
         JOIN dispatcher_runs ON dispatcher_runs.agent_thread_id = agent_threads.id
         WHERE dispatcher_runs.status = 'queued'
           AND dispatcher_runs.agent_thread_generation <> agent_threads.ownership_generation
         ORDER BY dispatcher_runs.queued_at ASC, dispatcher_runs.id ASC
         LIMIT 1
         FOR UPDATE OF agent_threads SKIP LOCKED`
      );
      const dispatcherThreadId = dispatcherThread.rows[0]?.id;
      if (!dispatcherThreadId) return false;
      const run = await client.query<{ id: string; message_delivery_id: string | null }>(
        `SELECT id, message_delivery_id
         FROM dispatcher_runs
         WHERE agent_thread_id = $1
           AND status = 'queued'
           AND agent_thread_generation <> (SELECT ownership_generation FROM agent_threads WHERE id = $1)
         ORDER BY queued_at ASC, id ASC
         LIMIT 1
         FOR UPDATE`,
        [dispatcherThreadId]
      );
      const dispatcher = run.rows[0];
      if (!dispatcher) return false;
      await client.query(
        `UPDATE dispatcher_runs
         SET status = 'cancelled', error = $2, finished_at = now(), updated_at = now()
         WHERE id = $1`,
        [dispatcher.id, error]
      );
      await appendRunCancelEvent(client, "dispatcher", dispatcher.id, error);
      if (dispatcher.message_delivery_id) {
        await client.query(
          `UPDATE message_deliveries
           SET status = 'failed', completed_at = now(), error = $2, updated_at = now()
           WHERE id = $1 AND status IN ('queued', 'retrying', 'running')`,
          [dispatcher.message_delivery_id, error]
        );
        await markAssignmentDeliveryTerminal(client, dispatcher.message_delivery_id, error, "cancelled");
        await cancelQueuedDeliveryRuns(client, dispatcher.message_delivery_id, error);
      }
      await failPendingAgentTurnInputsInTransaction(client, "dispatcher", dispatcher.id, "cancelled");
      return true;
    });
    if (!recovered) break;
  }
}

interface DueSchedule {
  id: string;
  title: string;
  prompt: string;
  agent_id: string;
  schedule_kind: "once" | "interval";
  next_run_at: Date;
  interval_seconds: number | null;
  model: string;
  model_options: Array<{ id: string; value: string | number | boolean }>;
  task_id: string | null;
  overlap_policy: "skip" | "queue" | "allow";
  idle_skip_max_seconds: number | null;
  provider_instance_id: string | null;
}

interface LiveTaskEnvelope {
  number: number;
  status: string;
  work_scope: string;
  work_key: string;
  parent_task_number: number | null;
  orchestration_policy: unknown;
  active_assignments: number;
  active_children: number;
}

interface LiveAssignmentEnvelope {
  number: number;
  assignment_key: string;
  status: string;
  attempt_count: number;
}

function stripLiveJobEnvelope(prompt: string): string {
  const lines = prompt.split("\n");
  const envelopeLine = lines.findIndex((line) => line.startsWith("Live job envelope:"));
  if (envelopeLine < 0 || !lines[envelopeLine + 1]?.startsWith("Limits:")) return prompt;
  return [...lines.slice(0, envelopeLine), ...lines.slice(envelopeLine + 3)].join("\n");
}

function taskEnvelopePrompt(
  task: LiveTaskEnvelope,
  coordinationThreadId: string | null,
  agentThreadId: string | null,
  providerThreadId: string | null,
  prompt: string,
  assignment?: LiveAssignmentEnvelope | null
): string {
  // Replace a previously materialized envelope (for example, an incremental
  // message queued before another assignment was created) so provider turns
  // always receive live limits, status, and binding IDs.
  const promptBody = stripLiveJobEnvelope(prompt);
  const source = task.orchestration_policy && typeof task.orchestration_policy === "object" && !Array.isArray(task.orchestration_policy)
    ? task.orchestration_policy as Record<string, unknown>
    : {};
  const limit = (key: string, fallback: number) => {
    const value = Number(source[key]);
    return Number.isInteger(value) && value > 0 ? Math.min(value, 100) : fallback;
  };
  const maxActiveAssignments = limit("maxActiveAssignments", 5);
  const maxActiveChildren = limit("maxActiveChildren", 5);
  const maxChildDepth = limit("maxChildDepth", 3);
  const maxAssignmentAttempts = limit("maxAssignmentAttempts", 3);
  const shutdown = ["completed", "blocked", "cancelled"].includes(task.status) ? "stopped" : "running";
  const safetyMode = process.env.AISEVAK_JOB_SAFETY_MODE === "audit" ? "audit" : "enforce";
  const assignmentText = assignment
    ? `ASSIGNMENT-${assignment.number} (${assignment.assignment_key}) status=${assignment.status} attempt=${assignment.attempt_count}`
    : "none";
  return [
    `Live job envelope: task=TASK-${task.number} ${task.work_scope}/${task.work_key}; parent=${task.parent_task_number ? `TASK-${task.parent_task_number}` : "none"}; assignment=${assignmentText}; coordination-thread=${coordinationThreadId ?? "none"}; agent-thread=${agentThreadId ?? "none"}; provider-session=${providerThreadId ?? "none"}; safety=${safetyMode}; shutdown=${shutdown}`,
    `Limits: active assignments ${task.active_assignments}/${maxActiveAssignments}; active children ${task.active_children}/${maxActiveChildren}; child depth ${maxChildDepth}; assignment attempts ${assignment?.attempt_count ?? 0}/${maxAssignmentAttempts}.`,
    assignment
      ? `Use the existing ASSIGNMENT-${assignment.number}; complete or block it with the assignment command. Keep the same coordination thread, agent thread, and provider session; do not create recovery, review, retry, or detached coordination threads.`
      : "Use the existing keyed task and coordination thread. Do not create another task, recovery, review, retry, or detached coordination thread.",
    promptBody.trimStart()
  ].join("\n");
}

function detachedEnvelopePrompt(
  coordinationThreadId: string | null,
  agentThreadId: string | null,
  providerThreadId: string | null,
  prompt: string,
  workScope: string | null = null,
  workKey: string | null = null
): string {
  return [
    `Live job envelope: task=none; work=${workScope && workKey ? `${workScope}/${workKey}` : "none"}; parent=none; assignment=none; coordination-thread=${coordinationThreadId ?? "none"}; agent-thread=${agentThreadId ?? "none"}; provider-session=${providerThreadId ?? "none"}; safety=${process.env.AISEVAK_JOB_SAFETY_MODE === "audit" ? "audit" : "enforce"}; shutdown=running`,
    "Limits: active assignments 0/5; active children 0/5; child depth 3; assignment attempts 0/3.",
    "Allowed next commands: use the existing detached thread; do not create recovery, review, retry, or nested coordination threads.",
    stripLiveJobEnvelope(prompt).trimStart()
  ].join("\n");
}

function scheduleJobEnvelopePrompt(
  task: LiveTaskEnvelope,
  coordinationThreadId: string,
  agentThreadId: string,
  providerThreadId: string | null,
  prompt: string
): string {
  return taskEnvelopePrompt(task, coordinationThreadId, agentThreadId, providerThreadId, prompt);
}

// A schedule whose tick fails is moved back by a few minutes with its error
// recorded, so it stops being the earliest due schedule and cannot block the
// others; it retries on its own and the error shows on the schedule.
const FAILED_SCHEDULE_BACKOFF_SECONDS = 300;

export async function enqueueDueSchedule(pool: DbPool): Promise<void> {
  let claimedScheduleId: string | null = null;
  try {
    await enqueueDueScheduleInTransaction(pool, (id) => { claimedScheduleId = id; });
  } catch (error) {
    if (claimedScheduleId) {
      await pool.query(
        `UPDATE schedules
         SET next_run_at = now() + ($2::integer * interval '1 second'),
             last_error = left($3, 2000), updated_at = now()
         WHERE id = $1`,
        [claimedScheduleId, FAILED_SCHEDULE_BACKOFF_SECONDS, error instanceof Error ? error.message : String(error)]
      );
    }
    throw error;
  }
}

async function enqueueDueScheduleInTransaction(pool: DbPool, onClaim: (scheduleId: string) => void): Promise<void> {
  await withTransaction(pool, async (client) => {
    const dueResult = await client.query<DueSchedule>(
      `SELECT schedules.id,
              schedules.title,
              schedules.prompt,
              schedules.agent_id,
              schedules.schedule_kind,
              schedules.next_run_at,
              schedules.interval_seconds,
              schedules.task_id,
              schedules.overlap_policy,
              schedules.idle_skip_max_seconds,
              agents.model,
              agents.model_options,
              agents.provider_instance_id
       FROM schedules
       JOIN agents ON agents.id = schedules.agent_id
       WHERE schedules.enabled = true
         AND schedules.next_run_at <= now()
         AND agents.enabled = true
       ORDER BY schedules.next_run_at ASC, schedules.created_at ASC
       LIMIT 1
       FOR UPDATE OF schedules SKIP LOCKED`
    );
    const schedule = dueResult.rows[0];
    if (!schedule) return;
    onClaim(schedule.id);

    const scheduledFor = schedule.next_run_at;
    const alreadyRecorded = await client.query("SELECT id FROM schedule_runs WHERE schedule_id = $1 AND scheduled_for = $2 LIMIT 1", [schedule.id, scheduledFor]);
    if (alreadyRecorded.rows[0]) {
      const next = schedule.schedule_kind === "interval" && schedule.interval_seconds
        ? nextScheduleRunAt(scheduledFor, schedule.interval_seconds)
        : scheduledFor;
      await client.query("UPDATE schedules SET enabled = CASE WHEN schedule_kind = 'once' THEN false ELSE enabled END, next_run_at = $2, updated_at = now() WHERE id = $1", [schedule.id, next]);
      return;
    }
    const nextRunAt = schedule.schedule_kind === "interval" && schedule.interval_seconds
      ? nextScheduleRunAt(scheduledFor, schedule.interval_seconds)
      : scheduledFor;

    // The agent's account is at its usage limit with no other account free:
    // a tick now would only fail on the limit and wake the thread. Move it to
    // the reset instead of skipping it, so it still runs once.
    const accountHeldUntil = heldUntil(await heldProviderAccounts(pool, env.secretKey), [schedule.provider_instance_id]);
    if (accountHeldUntil) {
      await client.query("UPDATE schedules SET next_run_at = $2, updated_at = now() WHERE id = $1", [schedule.id, accountHeldUntil]);
      return;
    }

    const target = schedule.task_id
      ? await client.query<{
          id: string; number: number; title: string; agent_id: string; project_id: string | null;
          coordination_thread_id: string | null; local_path: string | null; workspace_mode: string | null; source: string | null;
        }>(
          `SELECT tasks.id, tasks.number, tasks.title, tasks.agent_id, tasks.project_id,
                  tasks.coordination_thread_id, projects.local_path, projects.workspace_mode, projects.source
           FROM tasks LEFT JOIN projects ON projects.id = tasks.project_id
           WHERE tasks.id = $1 FOR UPDATE OF tasks`, [schedule.task_id]
        )
      : null;
    if (schedule.task_id && !target?.rows[0]) {
      await client.query("UPDATE schedules SET task_id = NULL, updated_at = now() WHERE id = $1", [schedule.id]);
      return;
    }

    if (target?.rows[0] && schedule.overlap_policy === "skip") {
      const active = await client.query(
        `SELECT 1 FROM dispatcher_runs
         WHERE task_id = $1 AND scope = 'coordination' AND status IN ('queued', 'running', 'cancel_requested') LIMIT 1`, [target.rows[0].id]
      );
      if (active.rows[0]) {
        await client.query(
          `INSERT INTO schedule_runs (schedule_id, scheduled_for) VALUES ($1, $2) ON CONFLICT (schedule_id, scheduled_for) DO NOTHING`,
          [schedule.id, scheduledFor]
        );
        await client.query(
          `UPDATE schedules SET enabled = CASE WHEN schedule_kind = 'once' THEN false ELSE enabled END,
             next_run_at = $2, last_run_at = now(), updated_at = now() WHERE id = $1`, [schedule.id, nextRunAt]
        );
        return;
      }
    }

    if (target?.rows[0] && schedule.idle_skip_max_seconds && await scheduledTaskIsIdle(client, {
      scheduleId: schedule.id,
      agentId: schedule.agent_id,
      taskId: target.rows[0].id,
      coordinationThreadId: target.rows[0].coordination_thread_id,
      maxIdleSeconds: schedule.idle_skip_max_seconds
    })) {
      // Recorded like an overlap skip, but last_run_at keeps the last tick
      // that ran, so the forced tick and activity checks measure from it.
      await client.query(
        `INSERT INTO schedule_runs (schedule_id, scheduled_for) VALUES ($1, $2) ON CONFLICT (schedule_id, scheduled_for) DO NOTHING`,
        [schedule.id, scheduledFor]
      );
      await client.query(
        `UPDATE schedules SET enabled = CASE WHEN schedule_kind = 'once' THEN false ELSE enabled END,
           next_run_at = $2, updated_at = now() WHERE id = $1`, [schedule.id, nextRunAt]
      );
      return;
    }

    let taskId = target?.rows[0]?.id ?? null;
    let taskNumber = target?.rows[0]?.number ?? null;
    let taskTitle = target?.rows[0]?.title ?? schedule.title;
    let projectId = target?.rows[0]?.project_id ?? null;
    let coordinationThreadId = target?.rows[0]?.coordination_thread_id ?? null;
    let cwd = target?.rows[0]?.local_path ?? env.managedRoot;
    let workspaceMode = target?.rows[0]?.project_id ? target.rows[0].workspace_mode ?? "unknown" : "projectless";
    let workspaceSource = target?.rows[0]?.project_id ? target.rows[0].source ?? "unknown" : "projectless";

    if (!taskId) {
      const workScope = `schedule:${schedule.id}`;
      const workKey = `occurrence:${scheduledFor.toISOString()}`;
      const fingerprint = createHash("sha256").update(JSON.stringify({ scheduleId: schedule.id, scheduledFor: scheduledFor.toISOString(), prompt: schedule.prompt, agentId: schedule.agent_id })).digest("hex");
      const taskResult = await client.query<{ id: string; number: number; work_fingerprint: string }>(
        `INSERT INTO tasks (title, description, body, project_id, agent_id, work_scope, work_key, work_fingerprint)
         VALUES ($1, $2, $3, NULL, $4, $5, $6, $7)
         ON CONFLICT (work_scope, work_key) DO NOTHING
         RETURNING id, number, work_fingerprint`,
        [schedule.title, schedule.title, schedule.prompt, schedule.agent_id, workScope, workKey, fingerprint]
      );
      let scheduledTask = taskResult.rows[0];
      if (!scheduledTask) {
        const existing = await client.query<{ id: string; number: number; work_fingerprint: string }>(
          "SELECT id, number, work_fingerprint FROM tasks WHERE work_scope = $1 AND work_key = $2 FOR UPDATE",
          [workScope, workKey]
        );
        const row = mustRow(existing.rows[0]);
        if (row.work_fingerprint !== fingerprint) {
          throw Object.assign(new Error(`Schedule occurrence ${workScope}/${workKey} already belongs to TASK-${row.number} with different immutable input`), { statusCode: 409 });
        }
        scheduledTask = row;
      }
      taskId = scheduledTask.id;
      taskNumber = scheduledTask.number;
      taskTitle = schedule.title;
      const existingThread = await client.query<{ id: string }>("SELECT id FROM coordination_threads WHERE task_id = $1", [taskId]);
      if (existingThread.rows[0]) coordinationThreadId = existingThread.rows[0].id;
      else {
        const thread = await client.query<{ id: string }>(
          `INSERT INTO coordination_threads (title, description, purpose, project_id, task_id, primary_agent_id)
           VALUES ($1, $2, $3, NULL, $4, $5) RETURNING id`, [schedule.title, schedule.title, schedule.prompt, taskId, schedule.agent_id]
        );
        coordinationThreadId = thread.rows[0]!.id;
        await client.query("UPDATE tasks SET coordination_thread_id = $2 WHERE id = $1", [taskId, coordinationThreadId]);
      }
    }
    if (!coordinationThreadId) return;

    const skillsSnapshot = await resolveAgentSkills(client, schedule.agent_id, extractPromptSkillNames(schedule.prompt));
    // A task has one owner/navigation agent thread, while specialists may
    // have private sessions keyed by the shared coordination thread. Reuse an
    // existing session for this schedule and avoid violating the historical
    // one-task-thread index when the scheduled agent is not the task owner.
    const taskOwnerAgentId = target?.rows[0]?.agent_id ?? schedule.agent_id;
    const sessionTaskId = taskOwnerAgentId === schedule.agent_id ? taskId : null;
    const runtimeHome = managedCodexHome(
      env.managedRoot,
      // Same home as the API's queueDelivery gives this agent's session on the
      // thread, so a tick reuses it instead of resetting its provider session.
      sessionTaskId ?? `thread-${coordinationThreadId}-${schedule.agent_id}`
    );
    const providerInstanceId = schedule.provider_instance_id ?? "codex-local";
    const existingSession = await client.query<{
      id: string; task_id: string | null; project_id: string | null; coordination_thread_id: string | null;
      model: string; model_options: unknown; cwd: string; runtime_home: string; provider_thread_id: string | null; ownership_generation: number; archived_at?: Date|null; cleanup_state?:string|null;
    }>(
      `SELECT id, task_id, project_id, coordination_thread_id, model, model_options, cwd, runtime_home, provider_thread_id, ownership_generation, archived_at, cleanup_state
       FROM agent_threads
       WHERE agent_id = $3 AND (task_id = $1 OR coordination_thread_id = $2)
       ORDER BY (coordination_thread_id = $2) DESC, (task_id = $1) DESC
       LIMIT 1 FOR UPDATE`,
      [sessionTaskId, coordinationThreadId, schedule.agent_id]
    );
    let agentThread: { id: string; model: string; model_options: unknown; ownership_generation: number; provider_thread_id: string | null };
    if (existingSession.rows[0]) {
      const current = existingSession.rows[0];
      if (current.archived_at || current.cleanup_state === 'restoring') {
        await client.query("INSERT INTO schedule_runs(schedule_id, scheduled_for) VALUES($1,$2) ON CONFLICT DO NOTHING",[schedule.id,scheduledFor]);
        await client.query("UPDATE schedules SET enabled = CASE WHEN schedule_kind = 'once' THEN false ELSE enabled END, next_run_at = $2, updated_at = now() WHERE id = $1",[schedule.id,nextRunAt]);
        return;
      }
      if (sessionTaskId) {
        await client.query(
          "UPDATE agent_threads SET task_id = NULL, updated_at = now() WHERE task_id = $1 AND id <> $2",
          [sessionTaskId, current.id]
        );
      }
      // Provider and model are pinned when the thread is created; a later
      // change to the agent's configured harness never retargets existing
      // threads — only new sessions pick it up.
      const sameProviderBinding = current.task_id === sessionTaskId
        && current.project_id === projectId
        && current.coordination_thread_id === coordinationThreadId
        && current.cwd === cwd
        && current.runtime_home === runtimeHome;
      const updated = await client.query<{ id: string; model: string; model_options: unknown; ownership_generation: number; provider_thread_id: string | null }>(
        `UPDATE agent_threads
         SET title = $2, task_id = $3, project_id = $4,
             cwd = $5, runtime_home = $6, coordination_thread_id = $7,
             provider_thread_id = CASE WHEN $8::boolean THEN provider_thread_id ELSE NULL END,
             ownership_generation = ownership_generation + CASE WHEN $8::boolean THEN 0 ELSE 1 END,
             last_activity_at = now(), updated_at = now()
         WHERE id = $1
         RETURNING id, model, model_options, ownership_generation, provider_thread_id`,
        [current.id, taskTitle, sessionTaskId, projectId, cwd, runtimeHome, coordinationThreadId, sameProviderBinding]
      );
      agentThread = mustRow(updated.rows[0]);
    } else {
      const session = await client.query<{ id: string; model: string; model_options: unknown; ownership_generation: number; provider_thread_id: string | null }>(
        `INSERT INTO agent_threads
           (title, agent_id, task_id, project_id, provider_instance_id, model, model_options, cwd, runtime_home, coordination_thread_id)
         VALUES ($1, $2, $3, $4, $10, $5, $6, $7, $8, $9)
         ON CONFLICT (coordination_thread_id, agent_id) WHERE coordination_thread_id IS NOT NULL
         DO UPDATE SET updated_at = now()
         RETURNING id, model, model_options, ownership_generation, provider_thread_id`,
        [taskTitle, schedule.agent_id, sessionTaskId, projectId, schedule.model, JSON.stringify(schedule.model_options ?? []), cwd, runtimeHome, coordinationThreadId, providerInstanceId]
      );
      agentThread = mustRow(session.rows[0]);
    }
    const taskEnvelope = await client.query<{
      number: number; status: string; work_scope: string; work_key: string;
      parent_task_number: number | null; orchestration_policy: unknown;
      active_assignments: number; active_children: number;
    }>(
      `SELECT tasks.number, tasks.status, tasks.work_scope, tasks.work_key,
              parent.number AS parent_task_number, tasks.orchestration_policy,
              (SELECT count(*)::int FROM task_assignments assignment
                 WHERE assignment.task_id = tasks.id AND assignment.status IN ('queued', 'running')) AS active_assignments,
              (SELECT count(*)::int FROM tasks child
                 WHERE child.parent_task_id = tasks.id AND child.status NOT IN ('completed', 'blocked', 'cancelled')) AS active_children
       FROM tasks LEFT JOIN tasks parent ON parent.id = tasks.parent_task_id
       WHERE tasks.id = $1`, [taskId]
    );
    const taskEnvelopeRow = taskEnvelope.rows[0];
    const scheduledPrompt = taskEnvelopeRow
      ? scheduleJobEnvelopePrompt(taskEnvelopeRow, coordinationThreadId, agentThread.id, agentThread.provider_thread_id, schedule.prompt)
      : schedule.prompt;
    const message = await client.query<{ id: string; number: number }>(
      `INSERT INTO thread_messages (thread_id, recipient_agent_id, message_type, body)
       VALUES ($1, $2, 'schedule', $3) RETURNING id, number`, [coordinationThreadId, schedule.agent_id, schedule.prompt]
    );
    // Bound to the session like any inbox item (phase 2 ordering).
    const delivery = await client.query<{ id: string }>(
      `INSERT INTO message_deliveries (message_id, recipient_agent_id, agent_thread_id, seq)
       VALUES ($1, $2, $3, nextval('message_delivery_inbox_seq'))
       ON CONFLICT (message_id, recipient_agent_id) DO UPDATE SET updated_at = now() RETURNING id`, [message.rows[0]!.id, schedule.agent_id, agentThread.id]
    );
    const runResult = await client.query<{ id: string }>(
      `INSERT INTO dispatcher_runs
         (task_id, trigger, scope, agent_thread_id, agent_thread_generation, workspace_key, workspace_mode, workspace_source,
          message_delivery_id, status, cwd, codex_home, codex_thread_id, model, model_options, prompt, skills_snapshot)
       VALUES ($1, 'schedule', 'coordination', $2, $3, $4, $5, $6, $7, 'queued', $8, $9, $10, $11, $12, $13, $14)
       RETURNING id`,
      [taskId, agentThread.id, agentThread.ownership_generation, projectId ?? "", workspaceMode, workspaceSource,
        delivery.rows[0]!.id, cwd, runtimeHome, agentThread.provider_thread_id, agentThread.model,
        JSON.stringify(agentThread.model_options ?? []), scheduledPrompt, serializeCodexSkillSnapshots(skillsSnapshot)]
    );
    const dispatcherRunId = mustRow(runResult.rows[0]).id;
    await client.query(
      `INSERT INTO dispatcher_run_events (dispatcher_run_id, seq, event_type, text, payload)
       VALUES ($1, -1, 'thread.message-sent', $2, $3)`,
      [dispatcherRunId, scheduledPrompt, { type: "thread.message-sent", role: "user", text: schedule.prompt, scheduled: true, task: taskNumber ? `TASK-${taskNumber}` : null }]
    );
    await client.query(
      `INSERT INTO schedule_runs (schedule_id, agent_thread_id, dispatcher_run_id, scheduled_for)
       VALUES ($1, $2, $3, $4) ON CONFLICT (schedule_id, scheduled_for) DO NOTHING`,
      [schedule.id, agentThread.id, dispatcherRunId, scheduledFor]
    );
    await client.query(
      `UPDATE schedules
       SET enabled = CASE WHEN schedule_kind = 'once' THEN false ELSE enabled END,
           next_run_at = $2,
           last_run_at = now(),
           last_agent_thread_id = $3,
           last_error = NULL,
           updated_at = now()
       WHERE id = $1`,
      [schedule.id, nextRunAt, agentThread.id]
    );
  });
}

// Whether a task-bound schedule tick can be skipped: nothing happened on the
// task since the last tick that ran started (a message from someone else on
// its thread, a child task or an assignment changed), and that tick was less
// than maxIdleSeconds ago. A tick that never ran, or has not started yet, is
// never treated as idle (the overlap policy handles a queued one).
export async function scheduledTaskIsIdle(
  client: Pick<DbPool, "query">,
  input: { scheduleId: string; agentId: string; taskId: string; coordinationThreadId: string | null; maxIdleSeconds: number }
): Promise<boolean> {
  const result = await client.query<{ idle: boolean }>(
    `WITH last_tick AS (
       SELECT max(dispatcher_runs.started_at) AS started_at
       FROM schedule_runs
       JOIN dispatcher_runs ON dispatcher_runs.id = schedule_runs.dispatcher_run_id
       WHERE schedule_runs.schedule_id = $1
     )
     SELECT last_tick.started_at IS NOT NULL
       AND last_tick.started_at > now() - ($5::integer * interval '1 second')
       AND NOT EXISTS (
         SELECT 1 FROM thread_messages
         WHERE thread_messages.thread_id = $4::uuid
           AND thread_messages.created_at > last_tick.started_at
           AND thread_messages.sender_agent_id IS DISTINCT FROM $2::uuid
           AND thread_messages.message_type <> 'schedule'
       )
       AND NOT EXISTS (
         SELECT 1 FROM tasks child
         WHERE child.parent_task_id = $3 AND child.updated_at > last_tick.started_at
       )
       AND NOT EXISTS (
         SELECT 1 FROM task_assignments
         WHERE task_assignments.task_id = $3 AND task_assignments.updated_at > last_tick.started_at
       ) AS idle
     FROM last_tick`,
    [input.scheduleId, input.agentId, input.taskId, input.coordinationThreadId, input.maxIdleSeconds]
  );
  return result.rows[0]?.idle === true;
}

async function processOneGithubConnection(pool: DbPool): Promise<void> {
  const job = await withTransaction(pool, async (client) => {
    const result = await client.query<GithubConnectionJob>(
      `SELECT id, status, pat_secret_id
       FROM github_connections
       WHERE auth_mode = 'pat'
         AND status IN ('pending', 'sync_requested', 'disconnect_requested')
       ORDER BY updated_at DESC
       LIMIT 1
       FOR UPDATE SKIP LOCKED`
    );
    const selected = result.rows[0];
    if (!selected) return null;
    await client.query(
      `UPDATE github_connections
       SET status = $2, error = NULL, updated_at = now()
       WHERE id = $1`,
      [selected.id, selected.status === "disconnect_requested" ? "disconnecting" : "syncing"]
    );
    return selected;
  });
  if (!job) return;

  try {
    if (job.status === "disconnect_requested") {
      await resetGithubCliStorage(env.managedRoot);
      if (job.pat_secret_id) await pool.query("DELETE FROM secrets WHERE id = $1", [job.pat_secret_id]);
      await pool.query(
        `DELETE FROM github_repositories
         WHERE connection_id = $1 AND imported_project_id IS NULL`,
        [job.id]
      );
      await pool.query(
        `UPDATE github_connections
         SET status = 'disconnected', account_login = NULL, error = NULL,
             pat_secret_id = NULL, updated_at = now()
         WHERE id = $1`,
        [job.id]
      );
      return;
    }

    let accountLogin: string | null = null;
    if (job.status === "pending") {
      if (!job.pat_secret_id) throw new Error("Reconnect GitHub with an authentication token");
      const token = await readSecretById(pool, job.pat_secret_id);
      accountLogin = await authenticateGithubCli(token, {
        managedRoot: env.managedRoot,
        binary: env.githubBinary,
        hostname: env.githubHost
      });
      await pool.query("DELETE FROM secrets WHERE id = $1", [job.pat_secret_id]);
      await pool.query(
        `UPDATE projects SET workspace_mode = 'git_worktree', updated_at = now()
         WHERE source = 'github' AND workspace_mode = 'direct'`
      );
    } else {
      accountLogin = await githubAccountLogin({
        managedRoot: env.managedRoot,
        binary: env.githubBinary,
        hostname: env.githubHost
      });
    }

    await syncGithubRepositories(pool, job.id);
    await pool.query(
      `UPDATE github_connections
       SET status = 'ready',
           account_login = COALESCE($2, account_login),
           error = NULL,
           last_synced_at = now(),
           pat_secret_id = NULL,
           updated_at = now()
       WHERE id = $1`,
      [job.id, accountLogin]
    );
  } catch (error) {
    await pool.query(
      `UPDATE github_connections
       SET status = 'failed', error = $2, updated_at = now()
       WHERE id = $1`,
      [job.id, String(error instanceof Error ? error.message : error).slice(0, 2000)]
    );
  }
}

async function syncGithubRepositories(pool: DbPool, connectionId: string): Promise<void> {
  const repositories = await discoverGithubRepositories({
    managedRoot: env.managedRoot,
    binary: env.githubBinary,
    hostname: env.githubHost
  });
  await withTransaction(pool, async (client) => {
    for (const repo of repositories) {
      await client.query(
        `INSERT INTO github_repositories
           (connection_id, owner, name, full_name, clone_url, default_branch)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (connection_id, full_name) DO UPDATE
         SET owner = excluded.owner,
             name = excluded.name,
             clone_url = excluded.clone_url,
             default_branch = excluded.default_branch,
             updated_at = now()`,
        [connectionId, repo.owner, repo.name, repo.fullName, repo.cloneUrl, repo.defaultBranch]
      );
    }
    await client.query(
      `DELETE FROM github_repositories
       WHERE connection_id = $1
         AND imported_project_id IS NULL
         AND NOT (full_name = ANY($2::text[]))`,
      [connectionId, repositories.map((repo) => repo.fullName)]
    );
  });
}

async function processOneImportJob(pool: DbPool): Promise<void> {
  const result = await pool.query<{ id: string }>(
    `UPDATE repo_import_jobs
     SET status = 'running', started_at = now(), updated_at = now()
     WHERE id = (
       SELECT id FROM repo_import_jobs
       WHERE status = 'queued'
       ORDER BY created_at ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED
     ) AND status = 'queued'
     RETURNING id`
  );
  const job = result.rows[0];
  if (!job) return;

  try {
    const detail = await pool.query<ImportJob>(
      `SELECT repo_import_jobs.*,
              github_repositories.owner,
              github_repositories.name,
              github_repositories.full_name,
              github_repositories.clone_url,
              github_repositories.default_branch,
              github_repositories.connection_id
       FROM repo_import_jobs
       JOIN github_repositories ON github_repositories.id = repo_import_jobs.github_repository_id
       JOIN github_connections ON github_connections.id = github_repositories.connection_id
       WHERE repo_import_jobs.id = $1 AND github_connections.status = 'ready'`,
      [job.id]
    );
    const full = mustRow(detail.rows[0]);
    const localPath = full.local_path ?? managedGithubRepoPath(env.managedRoot, full.owner, full.name);
    await mkdir(dirname(localPath), { recursive: true });

    if (existsSync(join(localPath, ".git"))) {
      await git(["fetch", "--prune", "origin"], localPath);
      await git(["checkout", full.default_branch], localPath);
      await git(["pull", "--ff-only", "origin", full.default_branch], localPath);
    } else {
      await git(["clone", full.clone_url, localPath]);
    }

    const existingProject = await pool.query<{ id: string }>(
      "SELECT id FROM projects WHERE github_repository_id = $1 LIMIT 1",
      [full.github_repository_id]
    );
    const projectId =
      existingProject.rows[0]?.id ??
      (
        await pool.query<{ id: string }>(
          `INSERT INTO projects
           (name, source, local_path, workspace_mode, github_owner, github_repo, default_branch, remote_url, github_repository_id)
           VALUES ($1, 'github', $2, 'git_worktree', $3, $4, $5, $6, $7)
           RETURNING id`,
          [
            full.full_name,
            localPath,
            full.owner,
            full.name,
            full.default_branch,
            full.clone_url,
            full.github_repository_id
          ]
        )
      ).rows[0]?.id;
    if (!projectId) throw new Error("Could not create the imported GitHub project");
    await pool.query(
      `UPDATE projects
       SET name = $2, local_path = $3, workspace_mode = 'git_worktree',
           github_owner = $4, github_repo = $5, default_branch = $6,
           remote_url = $7, updated_at = now()
       WHERE id = $1`,
      [
        projectId,
        full.full_name,
        localPath,
        full.owner,
        full.name,
        full.default_branch,
        full.clone_url
      ]
    );

    await pool.query("UPDATE github_repositories SET imported_project_id = $1 WHERE id = $2", [
      projectId,
      full.github_repository_id
    ]);
    await pool.query(
      `UPDATE repo_import_jobs
       SET status = 'succeeded', local_path = $2, finished_at = now(), updated_at = now()
       WHERE id = $1`,
      [full.id, localPath]
    );
  } catch (error) {
    await pool.query(
      `UPDATE repo_import_jobs
       SET status = 'failed', error = $2, finished_at = now(), updated_at = now()
       WHERE id = $1`,
      [job.id, String(error instanceof Error ? error.message : error)]
    );
  }
}

export async function enqueueDispatcherHeartbeat(pool: DbPool): Promise<void> {
  if (env.dispatcherHeartbeatMs <= 0) return;
  const pending = await pool.query<{ count: string }>(
    "SELECT count(*) FROM dispatcher_runs WHERE status IN ('queued', 'running', 'cancel_requested')"
  );
  if (Number(pending.rows[0]?.count ?? 0) > 0) return;

  const due = await pool.query<{ last_run_at: Date | null }>(
    "SELECT max(created_at) AS last_run_at FROM dispatcher_runs WHERE scope = 'heartbeat'"
  );
  const lastRunAt = due.rows[0]?.last_run_at?.getTime() ?? 0;
  if (lastRunAt && Date.now() - lastRunAt < env.dispatcherHeartbeatMs) return;

  // Tasks whose agent is held at its usage limit are not actionable: waking
  // the dispatcher for them would only retry work that cannot run yet.
  const held = await heldProviderAccounts(pool, env.secretKey);
  const actionable = await pool.query<{ count: string }>(
    `SELECT count(*)
     FROM tasks
     LEFT JOIN agents task_agent ON task_agent.id = tasks.agent_id
     LEFT JOIN LATERAL (
       SELECT status FROM task_runs
       WHERE task_runs.task_id = tasks.id AND task_runs.run_kind = 'worker'
       ORDER BY created_at DESC
       LIMIT 1
     ) latest ON true
     WHERE (
         (latest.status = 'failed' AND tasks.status = 'open')
         OR tasks.status IN ('needs_attention', 'blocked')
         OR (
           tasks.status = 'open'
           AND COALESCE(latest.status::text, '') NOT IN ('queued', 'running', 'cancel_requested', 'succeeded')
         )
       )
       AND (task_agent.id IS NULL OR NOT (COALESCE(task_agent.provider_instance_id, $1::text) = ANY($2::text[])))`,
    [UNSET_ACCOUNT_ID, [...held.keys()]]
  );
  if (Number(actionable.rows[0]?.count ?? 0) === 0) return;

  const codexHome = managedCodexHome(env.managedRoot, "dispatcher-heartbeat");
  const dispatcher = await getDispatcherAgent(pool);
  // The dispatcher's own account is held: a heartbeat would fail on the limit.
  if (heldUntil(held, [dispatcher.provider_instance_id])) return;
  const context = await getDispatcherContext(pool);
  await mkdir(codexHome, { recursive: true });
  // No heartbeat is pending or running here, so none of these rollouts is open.
  await pruneHeartbeatRollouts(codexHome).catch((error) =>
    console.warn(`Could not prune heartbeat rollouts: ${String(error instanceof Error ? error.message : error)}`)
  );
  const skillsSnapshot = await resolveAgentSkills(pool, dispatcher.id);
  const prompt = buildDispatcherPrompt({
    dispatcherInstructions: dispatcher.instructions,
    tasks: context.tasks,
    agentsJson: JSON.stringify(context.agents, null, 2),
    projectsJson: JSON.stringify(context.projects, null, 2),
    skills: skillsSnapshot.map((skill) => ({ name: skill.name, description: skill.description }))
  });
  const heartbeatPrompt = [
    "Live job envelope: task=none; work=none; parent=none; assignment=none; coordination-thread=none; agent-thread=none; provider-session=none; safety=" + (process.env.AISEVAK_JOB_SAFETY_MODE === "audit" ? "audit" : "enforce") + "; shutdown=running",
    "Limits: active assignments 0/5; active children 0/5; child depth 3; assignment attempts 0/3.",
    "Allowed next commands: create keyed root/child tasks and keyed assignments; do not create detached, recovery, review, or retry threads.",
    prompt
  ].join("\n");
  await pool.query(
    `INSERT INTO dispatcher_runs
       (trigger, scope, workspace_key, workspace_mode, workspace_source, status, cwd, codex_home, codex_thread_id, model, prompt, skills_snapshot,
        provider_instance_id, model_options)
     VALUES ('heartbeat', 'heartbeat', '', 'unknown', 'unknown', 'queued', $1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      env.managedRoot,
      codexHome,
      // Every heartbeat starts a fresh provider conversation: its prompt
      // carries the whole current context (tasks, agents, projects). Resuming
      // one conversation forever grew a single Codex session to 5.4 GB in
      // production; loading it took every heartbeat process to ~7 GB and
      // OOM-killed or hung the host.
      null,
      dispatcher.model,
      heartbeatPrompt,
      serializeCodexSkillSnapshots(skillsSnapshot),
      // A heartbeat has no thread to carry the harness: run on the
      // dispatcher's own, or its model goes to the wrong one.
      dispatcher.provider_instance_id,
      JSON.stringify(dispatcher.model_options ?? [])
    ]
  );
}

interface ClaimedRun {
  id: string;
  started_at: Date;
}

// heldAccounts: accounts at their usage limit with no other account to take
// the work (accountHolds.ts). Their runs stay queued until the reset.
export async function claimDispatcherRun(pool: DbPool, heldAccounts: string[]): Promise<ClaimedRun | null> {
  return withTransaction(pool, async (client) => {
    const candidateResult = await client.query<{
      id: string;
      agent_thread_id: string | null;
      agent_thread_generation: number;
      workspace_key: string;
      workspace_mode: "direct" | "git_worktree" | "unknown" | "projectless";
    }>(
      `SELECT candidate.id, candidate.agent_thread_id, candidate.agent_thread_generation,
              candidate.workspace_key, candidate.workspace_mode
       FROM dispatcher_runs candidate
       LEFT JOIN agent_threads candidate_thread ON candidate_thread.id = candidate.agent_thread_id
       LEFT JOIN tasks candidate_task ON candidate_task.id = candidate.task_id
       WHERE candidate.status = 'queued'
         AND (
           candidate.agent_thread_id IS NULL
           OR (candidate.agent_thread_generation = candidate_thread.ownership_generation AND candidate_thread.archived_at IS NULL AND candidate_thread.cleanup_state IS DISTINCT FROM 'restoring')
         )
         AND NOT (COALESCE(candidate_thread.provider_instance_id, candidate.provider_instance_id, $1::text) = ANY($2::text[]))
         AND (
           candidate.message_delivery_id IS NULL
           OR EXISTS (
             SELECT 1
             FROM message_deliveries delivery
             WHERE delivery.id = candidate.message_delivery_id
               AND delivery.status IN ('queued', 'retrying')
               AND delivery.available_at <= now()
           )
         )
         AND (
           candidate.agent_thread_id IS NULL
           OR NOT EXISTS (
             SELECT 1 FROM task_runs active_worker
             WHERE active_worker.agent_thread_id = candidate.agent_thread_id
               AND active_worker.status IN ('running', 'cancel_requested')
           )
         )
         AND (
           candidate.agent_thread_id IS NULL
           OR NOT EXISTS (
             SELECT 1 FROM dispatcher_runs active_dispatcher
             WHERE active_dispatcher.agent_thread_id = candidate.agent_thread_id
               AND active_dispatcher.status IN ('running', 'cancel_requested')
           )
         )
         AND (
           candidate.workspace_mode <> 'direct'
           OR candidate.workspace_key = ''
           OR NOT EXISTS (
             SELECT 1
             FROM (
               SELECT active.status, active.workspace_key, active.workspace_mode
               FROM task_runs active
               UNION ALL
               SELECT active.status, active.workspace_key, active.workspace_mode
               FROM dispatcher_runs active
             ) active_project_turns
             WHERE active_project_turns.workspace_key = candidate.workspace_key
               AND active_project_turns.workspace_mode = 'direct'
               AND active_project_turns.status IN ('running', 'cancel_requested')
           )
         )
       ORDER BY candidate.queued_at ASC
       LIMIT 1`,
      [UNSET_ACCOUNT_ID, heldAccounts]
    );
    const candidate = candidateResult.rows[0];
    if (!candidate) return null;
    if (candidate.agent_thread_id) {
      const lockedThread = await client.query(
        "SELECT id FROM agent_threads WHERE id = $1 FOR UPDATE SKIP LOCKED",
        [candidate.agent_thread_id]
      );
      if (!lockedThread.rows[0]) return null;
    }
    if (candidate.workspace_mode === "direct" && candidate.workspace_key) {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [candidate.workspace_key]);
      const activeProject = await client.query(
        `SELECT 1
         FROM (
           SELECT active.status, active.workspace_key, active.workspace_mode
           FROM task_runs active
           UNION ALL
           SELECT active.status, active.workspace_key, active.workspace_mode
           FROM dispatcher_runs active
         ) active_project_turns
         WHERE active_project_turns.workspace_key = $1
           AND active_project_turns.workspace_mode = 'direct'
           AND active_project_turns.status IN ('running', 'cancel_requested')
         LIMIT 1`,
        [candidate.workspace_key]
      );
      if (activeProject.rows[0]) return null;
    }
    if (candidate.agent_thread_id) {
      const generation = await client.query<{ ownership_generation: number }>(
        "SELECT ownership_generation FROM agent_threads WHERE id = $1 AND archived_at IS NULL AND cleanup_state IS DISTINCT FROM 'restoring'",
        [candidate.agent_thread_id]
      );
      if (generation.rows[0]?.ownership_generation !== candidate.agent_thread_generation) return null;
      const active = await client.query(
        `SELECT 1 FROM (
           SELECT status FROM task_runs WHERE agent_thread_id = $1
           UNION ALL
           SELECT status FROM dispatcher_runs WHERE agent_thread_id = $1
         ) active_turns
         WHERE status IN ('running', 'cancel_requested')
         LIMIT 1`,
        [candidate.agent_thread_id]
      );
      if (active.rows[0]) return null;
    }
    const lockedCandidate = await client.query(
      `SELECT id
       FROM dispatcher_runs
       WHERE id = $1 AND status = 'queued'
       FOR UPDATE SKIP LOCKED`,
      [candidate.id]
    );
    if (!lockedCandidate.rows[0]) return null;
    const claimed = await client.query<ClaimedRun>(
      `UPDATE dispatcher_runs
       SET status = 'running', started_at = now(), updated_at = now(),
           runner_id = $2, lease_expires_at = now() + ($3::integer * interval '1 millisecond')
       WHERE id = $1 AND status = 'queued'
       RETURNING id, started_at`,
      [candidate.id, currentRunnerId(), RUN_LEASE_MS]
    );
    return claimed.rows[0] ?? null;
  });
}

export async function claimWorkerRun(pool: DbPool, heldAccounts: string[]): Promise<ClaimedRun | null> {
  return withTransaction(pool, async (client) => {
    const candidateResult = await client.query<{
      id: string;
      agent_thread_id: string | null;
      agent_thread_generation: number;
      workspace_key: string;
      workspace_mode: "direct" | "git_worktree" | "unknown" | "projectless";
    }>(
      `SELECT candidate.id, candidate.agent_thread_id, candidate.agent_thread_generation,
              candidate.workspace_key, candidate.workspace_mode
       FROM task_runs candidate
       LEFT JOIN agent_threads candidate_thread ON candidate_thread.id = candidate.agent_thread_id
       JOIN tasks candidate_task ON candidate_task.id = candidate.task_id
       WHERE candidate.status = 'queued'
         AND candidate.run_kind = 'worker'
         AND NOT (COALESCE(candidate_thread.provider_instance_id, $1::text) = ANY($2::text[]))
         AND (
           candidate.agent_thread_id IS NULL
           OR (candidate.agent_thread_generation = candidate_thread.ownership_generation AND candidate_thread.archived_at IS NULL AND candidate_thread.cleanup_state IS DISTINCT FROM 'restoring')
         )
         AND (
           candidate.workspace_mode <> 'direct'
           OR candidate.workspace_key = ''
           OR NOT EXISTS (
             SELECT 1 FROM (
               SELECT active.status, active.workspace_key, active.workspace_mode
               FROM task_runs active
               UNION ALL
               SELECT active.status, active.workspace_key, active.workspace_mode
               FROM dispatcher_runs active
             ) active_project_turns
             WHERE active_project_turns.workspace_key = candidate.workspace_key
               AND active_project_turns.workspace_mode = 'direct'
               AND active_project_turns.status IN ('running', 'cancel_requested')
           )
         )
         AND (
           candidate.agent_thread_id IS NULL
           OR NOT EXISTS (
             SELECT 1 FROM task_runs active_worker
             WHERE active_worker.agent_thread_id = candidate.agent_thread_id
               AND active_worker.status IN ('running', 'cancel_requested')
           )
         )
         AND (
           candidate.agent_thread_id IS NULL
           OR NOT EXISTS (
             SELECT 1 FROM dispatcher_runs active_dispatcher
             WHERE active_dispatcher.agent_thread_id = candidate.agent_thread_id
               AND active_dispatcher.status IN ('running', 'cancel_requested')
           )
         )
       ORDER BY candidate.queued_at ASC
       LIMIT 1`,
      [UNSET_ACCOUNT_ID, heldAccounts]
    );
    const candidate = candidateResult.rows[0];
    if (!candidate) return null;
    if (candidate.agent_thread_id) {
      const lockedThread = await client.query(
        "SELECT id FROM agent_threads WHERE id = $1 FOR UPDATE SKIP LOCKED",
        [candidate.agent_thread_id]
      );
      if (!lockedThread.rows[0]) return null;
    }
    if (candidate.workspace_mode === "direct" && candidate.workspace_key) {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [candidate.workspace_key]);
      const activeProject = await client.query(
        `SELECT 1
         FROM (
           SELECT active.status, active.workspace_key, active.workspace_mode
           FROM task_runs active
           UNION ALL
           SELECT active.status, active.workspace_key, active.workspace_mode
           FROM dispatcher_runs active
         ) active_project_turns
         WHERE active_project_turns.workspace_key = $1
           AND active_project_turns.workspace_mode = 'direct'
           AND active_project_turns.status IN ('running', 'cancel_requested')
         LIMIT 1`,
        [candidate.workspace_key]
      );
      if (activeProject.rows[0]) return null;
    }
    if (candidate.agent_thread_id) {
      const generation = await client.query<{ ownership_generation: number }>(
        "SELECT ownership_generation FROM agent_threads WHERE id = $1 AND archived_at IS NULL AND cleanup_state IS DISTINCT FROM 'restoring'",
        [candidate.agent_thread_id]
      );
      if (generation.rows[0]?.ownership_generation !== candidate.agent_thread_generation) return null;
      const activeThread = await client.query(
        `SELECT 1 FROM (
           SELECT status FROM task_runs WHERE agent_thread_id = $1
           UNION ALL
           SELECT status FROM dispatcher_runs WHERE agent_thread_id = $1
         ) active_turns
         WHERE status IN ('running', 'cancel_requested')
         LIMIT 1`,
        [candidate.agent_thread_id]
      );
      if (activeThread.rows[0]) return null;
    }
    const lockedCandidate = await client.query(
      `SELECT id
       FROM task_runs
       WHERE id = $1 AND status = 'queued'
       FOR UPDATE SKIP LOCKED`,
      [candidate.id]
    );
    if (!lockedCandidate.rows[0]) return null;
    const claimed = await client.query<ClaimedRun>(
      `UPDATE task_runs
       SET status = 'running', started_at = now(), updated_at = now(),
           runner_id = $2, lease_expires_at = now() + ($3::integer * interval '1 millisecond')
       WHERE id = $1 AND status = 'queued'
       RETURNING id, started_at`,
      [candidate.id, currentRunnerId(), RUN_LEASE_MS]
    );
    return claimed.rows[0] ?? null;
  });
}

export async function processOneDispatcherRun(
  pool: DbPool,
  runTurn: typeof runCodexAppServerTurn = runCodexAppServerTurn
): Promise<boolean> {
  const picked = await claimDispatcherRun(pool, [...(await heldProviderAccounts(pool, env.secretKey)).keys()]);
  if (!picked) return false;
  const detail = await pool.query<DispatcherJob>(
    `SELECT dispatcher_runs.id,
            dispatcher_runs.scope,
            dispatcher_runs.agent_thread_id,
            dispatcher_runs.agent_thread_generation,
            dispatcher_runs.workspace_key,
            dispatcher_runs.workspace_mode,
            dispatcher_runs.message_delivery_id,
            dispatcher_runs.assignment_id,
            dispatcher_runs.task_id,
            dispatcher_runs.prompt,
            dispatcher_runs.model,
            dispatcher_runs.model_options,
            dispatcher_runs.cwd,
            dispatcher_runs.codex_home,
            CASE
              WHEN dispatcher_runs.agent_thread_id IS NOT NULL THEN agent_threads.provider_thread_id
              ELSE dispatcher_runs.codex_thread_id
            END AS codex_thread_id,
            dispatcher_runs.skills_snapshot,
            agents.id AS agent_id,
            agents.kind AS agent_kind,
            agents.name AS agent_name,
            agents.description AS agent_description,
            agents.instructions AS agent_instructions,
            tasks.number AS task_number,
            tasks.status AS task_status,
            tasks.work_scope,
            tasks.work_key,
            parent.number AS parent_task_number,
            tasks.orchestration_policy,
            (SELECT count(*)::int FROM task_assignments assignment
               WHERE assignment.task_id = tasks.id AND assignment.status IN ('queued', 'running')) AS active_assignments,
            (SELECT count(*)::int FROM tasks child
               WHERE child.parent_task_id = tasks.id AND child.status NOT IN ('completed', 'blocked', 'cancelled')) AS active_children,
            task_assignments.number AS assignment_number,
            task_assignments.assignment_key,
            task_assignments.status AS assignment_status,
            task_assignments.attempt_count AS assignment_attempt,
            coordination_threads.work_scope AS thread_work_scope,
            coordination_threads.work_key AS thread_work_key,
            agent_threads.ownership_generation,
            agent_threads.coordination_thread_id,
            COALESCE(provider_instances.driver, 'codex') AS provider_driver,
            provider_instances.id AS provider_instance_id
     FROM dispatcher_runs
     LEFT JOIN agent_threads ON agent_threads.id = dispatcher_runs.agent_thread_id
     -- Threadless runs (heartbeats) carry their own harness.
     LEFT JOIN provider_instances
       ON provider_instances.id = COALESCE(agent_threads.provider_instance_id, dispatcher_runs.provider_instance_id)
     LEFT JOIN tasks ON tasks.id = dispatcher_runs.task_id
     LEFT JOIN tasks parent ON parent.id = tasks.parent_task_id
     LEFT JOIN task_assignments ON task_assignments.id = dispatcher_runs.assignment_id
     LEFT JOIN coordination_threads ON coordination_threads.id = agent_threads.coordination_thread_id
     LEFT JOIN agents ON agents.id = agent_threads.agent_id
     WHERE dispatcher_runs.id = $1`,
    [picked.id]
  );
  const job = mustRow(detail.rows[0]);
  if (job.agent_thread_id && job.agent_thread_generation !== job.ownership_generation) {
    await cancelMismatchedDispatcherRun(pool, job);
    return true;
  }
  if (job.message_delivery_id) {
    const started = await pool.query(
      `UPDATE message_deliveries
       SET status = 'running', attempt_count = attempt_count + 1,
           updated_at = now()
       WHERE id = $1 AND status IN ('queued', 'retrying')
       RETURNING id`,
      [job.message_delivery_id]
    );
    if (!started.rows[0]) {
      // The delivery was cancelled, finished, or claimed by another run after
      // this run was picked. Running it anyway would deliver the message twice
      // or resurrect a cancelled one.
      await cancelDispatcherRunForInactiveDelivery(pool, job);
      return true;
    }
    if (job.assignment_id) {
      await pool.query("UPDATE task_assignments SET status = 'running', active_delivery_id = $2, updated_at = now() WHERE id = $1 AND status IN ('queued', 'blocked')", [job.assignment_id, job.message_delivery_id]);
    }
  }

  const releaseActiveRun = trackActiveRun("dispatcher", job.id);
  let stdout = "";
  let stderr = "";
  let exitCode: number | null = null;
  let finalStatus: "succeeded" | "failed" | "cancelled" = "failed";
  let claudeAccount: LaunchedClaudeAccount | null = null;
  let promptMayHaveBeenPresented = false;
  let ownershipLost = false;

  try {
    await mkdir(job.codex_home, { recursive: true });
    const driver = harnessDriver(job.provider_driver);
    // One normalizer per provider turn: ACP adapters number turns and messages.
    const normalizer = createRuntimeNormalizer(driver, { sessionId: job.codex_thread_id });
    if (driver === "codex") {
      await writeFile(join(job.codex_home, "config.toml"), buildCodexConfigToml(job.model), "utf8");
    }
    await materializeSkills(job.codex_home, normalizeCodexSkillSnapshots(job.skills_snapshot));
    const codexAuth =
      driver === "codex"
        ? await materializeCodexAuth(pool, job.codex_home, job.provider_instance_id)
        : { redactionSecrets: [] as string[], apiKey: undefined, chatGptAuth: undefined, chatGptAuthRevision: undefined };
    // A Claude thread whose account is at its usage limit runs on the next
    // available Claude account (see claudeAccounts.ts).
    if (driver === "claude") {
      claudeAccount = await launchClaudeAccount(pool, "dispatcher_runs", job.id, job.provider_instance_id, env.secretKey);
    }
    const harnessAuth =
      driver === "codex"
        ? null
        : await materializeHarnessAuth(pool, driver, job.codex_home, env.secretKey, {
            ...codexProcessEnv(),
            HOME: job.codex_home
          }, job.model, claudeAccount?.instanceId ?? job.provider_instance_id);
    const credentialSecrets = await readAgentAccessibleSecrets(pool);
    if (!(await dispatcherRunStillOwned(pool, job))) {
      ownershipLost = true;
      finalStatus = "cancelled";
      stderr = "The dispatcher turn was cancelled because thread ownership changed before provider launch";
      await appendRunCancelEvent(pool, "dispatcher", job.id, stderr);
      return true;
    }
    const toolToken = await createAgentToolToken(pool, {
      role: job.agent_kind ?? "dispatcher",
      dispatcherRunId: job.id,
      taskId: job.task_id,
      agentId: job.agent_id,
      agentThreadId: job.agent_thread_id,
      coordinationThreadId: job.coordination_thread_id,
      assignmentId: job.assignment_id
    });
    const agentTool = await writeAgentTool(job.codex_home, toolToken);
    if (!(await dispatcherRunStillOwned(pool, job))) {
      ownershipLost = true;
      finalStatus = "cancelled";
      stderr = "The dispatcher turn was cancelled because thread ownership changed before provider launch";
      await appendRunCancelEvent(pool, "dispatcher", job.id, stderr);
      return true;
    }
    const dispatcherPrompt = job.scope === "schedule"
      ? (() => {
          const scheduledPrompt = buildScheduledAgentPrompt({
            agentName: job.agent_name,
            agentDescription: job.agent_description,
            agentInstructions: job.agent_instructions,
            prompt: job.prompt
          });
          return job.task_id && job.task_number && job.work_scope && job.work_key
            ? taskEnvelopePrompt({
                number: job.task_number,
                status: job.task_status ?? "running",
                work_scope: job.work_scope,
                work_key: job.work_key,
                parent_task_number: job.parent_task_number,
                orchestration_policy: job.orchestration_policy,
                active_assignments: job.active_assignments,
                active_children: job.active_children
              }, job.coordination_thread_id, job.agent_thread_id, job.codex_thread_id, scheduledPrompt)
            : detachedEnvelopePrompt(job.coordination_thread_id, job.agent_thread_id, job.codex_thread_id, scheduledPrompt, job.thread_work_scope, job.thread_work_key);
        })()
      : job.task_id && job.task_number && job.work_scope && job.work_key
        ? taskEnvelopePrompt({
            number: job.task_number,
            status: job.task_status ?? "running",
            work_scope: job.work_scope,
            work_key: job.work_key,
            parent_task_number: job.parent_task_number,
            orchestration_policy: job.orchestration_policy,
            active_assignments: job.active_assignments,
            active_children: job.active_children
          }, job.coordination_thread_id, job.agent_thread_id, job.codex_thread_id, job.prompt,
          job.assignment_id && job.assignment_number
            ? {
                number: job.assignment_number,
                assignment_key: job.assignment_key ?? "",
                status: job.assignment_status ?? "queued",
                attempt_count: job.assignment_attempt ?? 1
              }
            : null)
        : job.scope === "heartbeat"
          ? job.prompt
          : detachedEnvelopePrompt(job.coordination_thread_id, job.agent_thread_id, job.codex_thread_id, job.prompt, job.thread_work_scope, job.thread_work_key);
    const turnOptions: AppServerTurnOptions = {
      codexBinary: env.codexBinary,
      cwd: job.cwd,
      codexHome: job.codex_home,
      model: job.model,
      modelOptions: job.model_options,
      prompt: dispatcherPrompt,
      threadId: job.codex_thread_id,
      env: {
        ...codexProcessEnv(),
        CODEX_HOME: job.codex_home,
        HOME: job.codex_home,
        AISEVAK_API_URL: env.apiUrl,
        AISEVAK_AGENT_TOKEN_FILE: agentTool.tokenFile,
        AISEVAK_SKILLS_DIR: materializedSkillsRoot(job.codex_home),
        PATH: `${agentTool.binDir}:${process.env.PATH ?? ""}`,
        ...(codexAuth.apiKey
          ? { CODEX_API_KEY: codexAuth.apiKey, OPENAI_API_KEY: codexAuth.apiKey }
          : {})
      },
      secrets: [...codexAuth.redactionSecrets, ...(harnessAuth?.secrets ?? []), toolToken, ...credentialSecrets],
      onLine: (line, seq) => persistDispatcherCodexLine(pool, job, line, seq, normalizer),
      // A cycle the harness starts on its own after this turn (Claude Code
      // continuing once a background command finishes) is recorded as its
      // own run on the thread instead of running unseen.
      onBackgroundLine: job.agent_thread_id
        ? createBackgroundCycleRecorder(pool, { sourceRunId: job.id, driver }, (runId, line, seq, cycleNormalizer) =>
            persistDispatcherCodexLine(pool, { id: runId }, line, seq, cycleNormalizer))
        : undefined,
      onThreadId: async (threadId) => {
        await pool.query(
          "UPDATE dispatcher_runs SET codex_thread_id = $2, updated_at = now() WHERE id = $1",
          [job.id, threadId]
        );
        if (job.agent_thread_id) {
          await pool.query(
            `UPDATE agent_threads
             SET provider_thread_id = $2, last_activity_at = now(), updated_at = now()
             WHERE id = $1 AND ownership_generation = $3`,
            [job.agent_thread_id, threadId, job.agent_thread_generation]
          );
        }
      },
      onBeforeTurnStart: async () => {
        // Durable before the prompt can reach the provider, so crash recovery
        // never mistakes a possibly presented message for an unsent one.
        await pool.query(
          "UPDATE dispatcher_runs SET launch_attempted_at = COALESCE(launch_attempted_at, now()), updated_at = now() WHERE id = $1",
          [job.id]
        );
        const fence = await acquireRunLaunchFence(pool, {
          kind: "dispatcher",
          runId: job.id,
          taskId: job.task_id,
          agentThreadId: job.agent_thread_id,
          agentThreadGeneration: job.agent_thread_generation,
          agentId: job.agent_id,
          assignmentId: job.assignment_id
        });
        if (!fence) ownershipLost = true;
        return fence;
      },
      onTurnAccepted: async () => {
        if (!job.message_delivery_id) return;
        await pool.query(
          `UPDATE message_deliveries
           SET presented_at = COALESCE(presented_at, now()), updated_at = now()
           WHERE id = $1 AND status = 'running'`,
          [job.message_delivery_id]
        );
      },
      shouldCancel: async () => {
        const current = await pool.query<{
          status: string;
          agent_thread_id: string | null;
          agent_thread_generation: number;
          ownership_generation: number | null;
        }>(
          `SELECT dispatcher_runs.status,
                  dispatcher_runs.runner_id,
                  dispatcher_runs.agent_thread_id,
                  dispatcher_runs.agent_thread_generation,
                  agent_threads.ownership_generation
           FROM dispatcher_runs
           LEFT JOIN agent_threads ON agent_threads.id = dispatcher_runs.agent_thread_id
           WHERE dispatcher_runs.id = $1`,
          [job.id]
        );
        const row = current.rows[0];
        return Boolean(
          row &&
            (row.status === "cancel_requested" ||
              runTakenOver(row, currentRunnerId()) ||
              (row.agent_thread_id !== null && row.agent_thread_generation !== row.ownership_generation))
        );
      },
      nextInput: () => claimAgentTurnInput(pool, "dispatcher", job.id),
      onInputHandled: (input, error) => finishAgentTurnInput(pool, input, error)
    };
    const turn =
      driver === "codex"
        ? await runTurn(turnOptions)
        : await runHarnessTurn({
            driver,
            cursorBinary: env.cursorBinary,
            openCodeBinary: env.openCodeBinary,
            devinBinary: env.devinBinary,
            claudeBinary: env.claudeBinary,
            options: turnOptions,
            acpApiKey: harnessAuth?.acpApiKey,
            connectionTag: harnessAuth?.connectionTag,
            sessionCostBaseline: (sessionId) => lastSessionCost(pool, sessionId),
            acpEnv: {
              ...(harnessAuth?.env ?? turnOptions.env),
              PATH: turnOptions.env.PATH,
              AISEVAK_API_URL: env.apiUrl,
              AISEVAK_AGENT_TOKEN_FILE: agentTool.tokenFile,
              AISEVAK_SKILLS_DIR: materializedSkillsRoot(job.codex_home)
            }
          });
    promptMayHaveBeenPresented = turn.promptMayHaveBeenPresented;
    stdout = turn.rawStdout;
    stderr = turn.rawStderr;
    if (codexAuth.chatGptAuth && codexAuth.chatGptAuthRevision) {
      try {
        await persistRefreshedCodexAuth(
          pool,
          job.codex_home,
          codexAuth.chatGptAuth,
          codexAuth.chatGptAuthRevision,
          job.provider_instance_id
        );
      } catch (error) {
        stderr += `\nCould not persist refreshed ChatGPT authentication: ${String(
          error instanceof Error ? error.message : error
        )}`;
      }
    }
    exitCode = turn.exitCode;
    finalStatus = ownershipLost
      ? "cancelled"
      : turn.status === "interrupted" ? "cancelled" : turn.status === "completed" ? "succeeded" : "failed";
    if (turn.error) stderr += `\n${turn.error}`;
  } catch (error) {
    stderr += `\n${String(error instanceof Error ? error.stack ?? error.message : error)}`;
    finalStatus = "failed";
  } finally {
    // Released only once the turn is settled: until then the lease sweep must
    // not take it for an orphan.
    try {
      // A heartbeat conversation is used for one turn only. Closing the cached
      // app-server releases it; otherwise every heartbeat's thread stays loaded
      // in the one long-lived Codex process.
      if (job.scope === "heartbeat") {
        await closeIdleCodexSession(job.codex_home).catch((error) =>
          console.warn(`Could not close the heartbeat Codex session: ${String(error instanceof Error ? error.message : error)}`)
        );
      }
      if (deferFinalizationForShutdown(shuttingDown, finalStatus)) {
        console.warn(`Leaving turn ${job.id} for recovery at the next boot: it ended while the runner was stopping`);
        return true;
      }
      // Fenced on ownership: if this runner's lease lapsed and another runner
      // recovered the turn (and possibly redelivered it), the recovery already
      // settled its delivery and inputs, and settling them again here would
      // cancel the redelivery.
      const finalized = await pool.query<{ id: string }>(
        `UPDATE dispatcher_runs
         SET status = $2::run_status,
             raw_stdout = $3,
             raw_stderr = $4,
             exit_code = $5,
             finished_at = now(),
             updated_at = now(),
             error = CASE WHEN $2::run_status = 'failed' THEN NULLIF($4, '') ELSE NULL END
         WHERE id = $1
           AND status IN ('running', 'cancel_requested')
           AND (runner_id IS NULL OR runner_id = $6)
         RETURNING id`,
        [job.id, finalStatus, STORED_RAW_STDOUT, encodePostgresText(storedStderr(stderr)), exitCode, currentRunnerId()]
      );
      if (!finalized.rows[0]) return true;
      const accountOutcome = claudeAccount
        ? await settleClaudeAccount(pool, claudeAccount, { status: finalStatus, stdout, stderr, secretKey: env.secretKey })
        : {
            fallbackReady: false,
            earliestReset: (await settleProviderAccount(pool, {
              driver: harnessDriver(job.provider_driver),
              instanceId: job.provider_instance_id,
              startedAt: picked.started_at ?? new Date(0),
              status: finalStatus,
              stdout,
              stderr
            })).reportedReset
          };
      if (job.message_delivery_id) {
        await finishMessageDelivery(pool, job, finalStatus, stderr, promptMayHaveBeenPresented, {
          retryOnFallbackAccount: accountOutcome.fallbackReady,
          accountsResetAt: accountOutcome.earliestReset
        });
      }
      await failPendingAgentTurnInputs(pool, "dispatcher", job.id, finalStatus);
      if (finalStatus === "succeeded" && job.agent_thread_id) await noteTurnForRefresh(pool, job.agent_thread_id);
      if (job.agent_thread_id) {
        await pool.query(
          "UPDATE agent_threads SET last_activity_at = now(), updated_at = now() WHERE id = $1",
          [job.agent_thread_id]
        );
      }
    } finally {
      releaseActiveRun();
    }
  }
  return true;
}

export async function dispatcherRunStillOwned(
  pool: DbPool,
  job: Pick<DispatcherJob, "id" | "agent_thread_id" | "agent_thread_generation" | "task_id" | "agent_id"> & { assignment_id?: string | null }
): Promise<boolean> {
  const result = await pool.query(
    `SELECT dispatcher_runs.id
     FROM dispatcher_runs
     LEFT JOIN agent_threads ON agent_threads.id = dispatcher_runs.agent_thread_id
     LEFT JOIN tasks ON tasks.id = dispatcher_runs.task_id
     LEFT JOIN task_assignments ON task_assignments.id = dispatcher_runs.assignment_id
     WHERE dispatcher_runs.id = $1
       AND dispatcher_runs.status = 'running'
       AND (
         dispatcher_runs.task_id IS NULL
         OR tasks.agent_id = $2
         OR (dispatcher_runs.assignment_id IS NOT NULL AND task_assignments.assigned_agent_id = $2)
       )
       AND (
         dispatcher_runs.agent_thread_id IS NULL
         OR (
           dispatcher_runs.agent_thread_id = $3
           AND dispatcher_runs.agent_thread_generation = $4
           AND agent_threads.ownership_generation = $4
         )
       )`,
    [job.id, job.agent_id, job.agent_thread_id, job.agent_thread_generation]
  );
  return Boolean(result.rows[0]);
}

export async function processOneRunJob(pool: DbPool): Promise<boolean> {
  const picked = await claimWorkerRun(pool, [...(await heldProviderAccounts(pool, env.secretKey)).keys()]);
  if (!picked) return false;
  const detail = await pool.query<RunJob>(
    `SELECT task_runs.id,
            task_runs.task_id,
            task_runs.task_session_id,
            task_runs.agent_thread_id,
            task_runs.agent_thread_generation,
            task_runs.workspace_key,
            task_runs.prompt,
            task_runs.model,
            task_runs.model_options,
            task_runs.cwd,
            task_runs.branch,
            task_sessions.codex_home,
            CASE
              WHEN task_runs.agent_thread_id IS NOT NULL THEN agent_threads.provider_thread_id
              ELSE task_sessions.codex_thread_id
            END AS codex_thread_id,
            task_runs.workspace_mode,
            task_runs.workspace_source,
            task_runs.skills_snapshot,
            COALESCE(agent_threads.agent_id, tasks.agent_id) AS agent_id,
            tasks.number AS task_number,
            tasks.status AS task_status,
            tasks.work_scope,
            tasks.work_key,
            parent.number AS parent_task_number,
            tasks.orchestration_policy,
            (SELECT count(*)::int FROM task_assignments assignment
               WHERE assignment.task_id = tasks.id AND assignment.status IN ('queued', 'running')) AS active_assignments,
            (SELECT count(*)::int FROM tasks child
               WHERE child.parent_task_id = tasks.id AND child.status NOT IN ('completed', 'blocked', 'cancelled')) AS active_children,
            agent_threads.ownership_generation,
            agent_threads.coordination_thread_id,
            COALESCE(provider_instances.driver, 'codex') AS provider_driver,
            provider_instances.id AS provider_instance_id
     FROM task_runs
     JOIN task_sessions ON task_sessions.id = task_runs.task_session_id
     LEFT JOIN agent_threads ON agent_threads.id = task_runs.agent_thread_id
     LEFT JOIN provider_instances ON provider_instances.id = agent_threads.provider_instance_id
     JOIN tasks ON tasks.id = task_runs.task_id
     LEFT JOIN tasks parent ON parent.id = tasks.parent_task_id
     WHERE task_runs.id = $1`,
    [picked.id]
  );
  const job = mustRow(detail.rows[0]);
  if (job.agent_thread_id && job.agent_thread_generation !== job.ownership_generation) {
    await cancelMismatchedWorkerRun(pool, job.id);
    return true;
  }

  const releaseActiveRun = trackActiveRun("worker", job.id);
  let stdout = "";
  let stderr = "";
  let exitCode: number | null = null;
  let finalStatus: "succeeded" | "failed" | "cancelled" = "failed";
  let claudeAccount: LaunchedClaudeAccount | null = null;
  let ownershipLost = false;

  try {
    const cwd = await prepareWorkspace(pool, job);
    await pool.query("UPDATE task_runs SET cwd = $2, updated_at = now() WHERE id = $1", [
      job.id,
      cwd
    ]);
    await mkdir(job.codex_home, { recursive: true });
    const driver = harnessDriver(job.provider_driver);
    // One normalizer per provider turn: ACP adapters number turns and messages.
    const normalizer = createRuntimeNormalizer(driver, { sessionId: job.codex_thread_id });
    if (driver === "codex") {
      await writeFile(join(job.codex_home, "config.toml"), buildCodexConfigToml(job.model), "utf8");
    }
    await materializeSkills(job.codex_home, normalizeCodexSkillSnapshots(job.skills_snapshot));
    const codexAuth =
      driver === "codex"
        ? await materializeCodexAuth(pool, job.codex_home, job.provider_instance_id)
        : { redactionSecrets: [] as string[], apiKey: undefined, chatGptAuth: undefined, chatGptAuthRevision: undefined };
    if (driver === "claude") {
      claudeAccount = await launchClaudeAccount(pool, "task_runs", job.id, job.provider_instance_id, env.secretKey);
    }
    const harnessAuth =
      driver === "codex"
        ? null
        : await materializeHarnessAuth(pool, driver, job.codex_home, env.secretKey, {
            ...codexProcessEnv(),
            HOME: job.codex_home
          }, job.model, claudeAccount?.instanceId ?? job.provider_instance_id);
    const credentialSecrets = await readAgentAccessibleSecrets(pool);
    if (!(await workerRunStillOwned(pool, job))) {
      ownershipLost = true;
      finalStatus = "cancelled";
      stderr = "The worker turn was cancelled because thread ownership changed before provider launch";
      await appendRunCancelEvent(pool, "worker", job.id, stderr);
      return true;
    }
    const toolToken = await createAgentToolToken(pool, {
      role: "worker",
      taskRunId: job.id,
      taskId: job.task_id,
      agentId: job.agent_id,
      agentThreadId: job.agent_thread_id,
      coordinationThreadId: job.coordination_thread_id
    });
    const agentTool = await writeAgentTool(job.codex_home, toolToken);
    if (!(await workerRunStillOwned(pool, job))) {
      ownershipLost = true;
      finalStatus = "cancelled";
      stderr = "The worker turn was cancelled because thread ownership changed before provider launch";
      await appendRunCancelEvent(pool, "worker", job.id, stderr);
      return true;
    }
    const workerPrompt = taskEnvelopePrompt({
      number: job.task_number,
      status: job.task_status,
      work_scope: job.work_scope,
      work_key: job.work_key,
      parent_task_number: job.parent_task_number,
      orchestration_policy: job.orchestration_policy,
      active_assignments: job.active_assignments,
      active_children: job.active_children
    }, job.coordination_thread_id, job.agent_thread_id, job.codex_thread_id, job.prompt);
    const turnOptions: AppServerTurnOptions = {
      codexBinary: env.codexBinary,
      cwd,
      codexHome: job.codex_home,
      model: job.model,
      modelOptions: job.model_options,
      prompt: workerPrompt,
      threadId: job.codex_thread_id,
      env: {
        ...codexProcessEnv(),
        CODEX_HOME: job.codex_home,
        HOME: job.codex_home,
        AISEVAK_API_URL: env.apiUrl,
        AISEVAK_AGENT_TOKEN_FILE: agentTool.tokenFile,
        AISEVAK_SKILLS_DIR: materializedSkillsRoot(job.codex_home),
        PATH: `${agentTool.binDir}:${process.env.PATH ?? ""}`,
        ...(codexAuth.apiKey
          ? { CODEX_API_KEY: codexAuth.apiKey, OPENAI_API_KEY: codexAuth.apiKey }
          : {})
      },
      secrets: [...codexAuth.redactionSecrets, ...(harnessAuth?.secrets ?? []), toolToken, ...credentialSecrets],
      onLine: (line, seq) => persistCodexLine(pool, job, line, seq, normalizer),
      onThreadId: async (threadId) => {
        if (!job.agent_thread_id) {
          await pool.query(
            `UPDATE task_sessions SET codex_thread_id = $2, updated_at = now() WHERE id = $1`,
            [job.task_session_id, threadId]
          );
        }
        await pool.query("UPDATE task_runs SET codex_thread_id = $2 WHERE id = $1", [job.id, threadId]);
        if (job.agent_thread_id) {
          await pool.query(
            `UPDATE agent_threads
             SET provider_thread_id = $2, last_activity_at = now(), updated_at = now()
             WHERE id = $1 AND ownership_generation = $3`,
            [job.agent_thread_id, threadId, job.agent_thread_generation]
          );
        }
      },
      onBeforeTurnStart: async () => {
        const fence = await acquireRunLaunchFence(pool, {
          kind: "worker",
          runId: job.id,
          taskId: job.task_id,
          agentThreadId: job.agent_thread_id,
          agentThreadGeneration: job.agent_thread_generation,
          agentId: job.agent_id
        });
        if (!fence) ownershipLost = true;
        return fence;
      },
      shouldCancel: async () => {
        const current = await pool.query<{
          status: string;
          agent_thread_id: string | null;
          agent_thread_generation: number;
          ownership_generation: number | null;
        }>(
          `SELECT task_runs.status,
                  task_runs.runner_id,
                  task_runs.agent_thread_id,
                  task_runs.agent_thread_generation,
                  agent_threads.ownership_generation
           FROM task_runs
           LEFT JOIN agent_threads ON agent_threads.id = task_runs.agent_thread_id
           WHERE task_runs.id = $1`,
          [job.id]
        );
        const row = current.rows[0];
        return Boolean(
          row &&
            (row.status === "cancel_requested" ||
              runTakenOver(row, currentRunnerId()) ||
              (row.agent_thread_id !== null && row.agent_thread_generation !== row.ownership_generation))
        );
      },
      nextInput: () => claimAgentTurnInput(pool, "worker", job.id),
      onInputHandled: (input, error) => finishAgentTurnInput(pool, input, error)
    };
    const turn =
      driver === "codex"
        ? await runCodexAppServerTurn(turnOptions)
        : await runHarnessTurn({
            driver,
            cursorBinary: env.cursorBinary,
            openCodeBinary: env.openCodeBinary,
            devinBinary: env.devinBinary,
            claudeBinary: env.claudeBinary,
            options: turnOptions,
            acpApiKey: harnessAuth?.acpApiKey,
            connectionTag: harnessAuth?.connectionTag,
            sessionCostBaseline: (sessionId) => lastSessionCost(pool, sessionId),
            acpEnv: {
              ...(harnessAuth?.env ?? turnOptions.env),
              PATH: turnOptions.env.PATH,
              AISEVAK_API_URL: env.apiUrl,
              AISEVAK_AGENT_TOKEN_FILE: agentTool.tokenFile,
              AISEVAK_SKILLS_DIR: materializedSkillsRoot(job.codex_home)
            }
          });
    stdout = turn.rawStdout;
    stderr = turn.rawStderr;
    if (codexAuth.chatGptAuth && codexAuth.chatGptAuthRevision) {
      try {
        await persistRefreshedCodexAuth(
          pool,
          job.codex_home,
          codexAuth.chatGptAuth,
          codexAuth.chatGptAuthRevision,
          job.provider_instance_id
        );
      } catch (error) {
        stderr += `\nCould not persist refreshed ChatGPT authentication: ${String(
          error instanceof Error ? error.message : error
        )}`;
      }
    }
    exitCode = turn.exitCode;
    finalStatus = ownershipLost
      ? "cancelled"
      : turn.status === "interrupted" ? "cancelled" : turn.status === "completed" ? "succeeded" : "failed";
    if (turn.error) stderr += `\n${turn.error}`;
  } catch (error) {
    stderr += `\n${String(error instanceof Error ? error.stack ?? error.message : error)}`;
    finalStatus = "failed";
  } finally {
    // Worker turns have no redelivery path, so they finalize even while
    // stopping and keep their needs_attention signal.
    // Released only once the turn is settled: until then the lease sweep must
    // not take it for an orphan.
    try {
      const finalized = await finalizeWorkerRunState(pool, {
        runId: job.id,
        taskId: job.task_id,
        agentThreadId: job.agent_thread_id,
        agentThreadGeneration: job.agent_thread_generation,
        coordinationThreadId: job.coordination_thread_id,
        finalStatus,
        stdout,
        stderr,
        exitCode
      });
      if (finalized) await failPendingAgentTurnInputs(pool, "worker", job.id, finalStatus);
      if (finalized && finalStatus === "succeeded" && job.agent_thread_id) await noteTurnForRefresh(pool, job.agent_thread_id);
      // A worker turn has no retry path; recording the limit moves later runs
      // to another account or holds them until the reset.
      if (finalized && claudeAccount) {
        await settleClaudeAccount(pool, claudeAccount, { status: finalStatus, stdout, stderr, secretKey: env.secretKey });
      } else if (finalized) {
        await settleProviderAccount(pool, {
          driver: harnessDriver(job.provider_driver),
          instanceId: job.provider_instance_id,
          startedAt: picked.started_at ?? new Date(0),
          status: finalStatus,
          stdout,
          stderr
        });
      }
    } finally {
      releaseActiveRun();
    }
  }
  return true;
}

export async function workerRunStillOwned(
  pool: DbPool,
  job: Pick<RunJob, "id" | "agent_id" | "agent_thread_id" | "agent_thread_generation">
): Promise<boolean> {
  const result = await pool.query(
    `SELECT task_runs.id
     FROM task_runs
     JOIN tasks ON tasks.id = task_runs.task_id
     LEFT JOIN agent_threads ON agent_threads.id = task_runs.agent_thread_id
     WHERE task_runs.id = $1
       AND task_runs.status = 'running'
       AND tasks.agent_id = $2
       AND (
         task_runs.agent_thread_id IS NULL
         OR (
           task_runs.agent_thread_id = $3
           AND task_runs.agent_thread_generation = $4
           AND agent_threads.ownership_generation = $4
         )
       )`,
    [job.id, job.agent_id, job.agent_thread_id, job.agent_thread_generation]
  );
  return Boolean(result.rows[0]);
}

interface RunLaunchFenceInput {
  kind: "worker" | "dispatcher";
  runId: string;
  taskId: string | null;
  agentThreadId: string | null;
  agentThreadGeneration: number;
  agentId: string;
  assignmentId?: string | null;
}

export async function acquireRunLaunchFence(
  pool: DbPool,
  input: RunLaunchFenceInput
): Promise<(() => Promise<void>) | null> {
  const client = await pool.connect();
  let transactionOpen = false;
  const rollbackAndRelease = async (): Promise<void> => {
    if (transactionOpen) {
      await client.query("ROLLBACK").catch(() => undefined);
      transactionOpen = false;
    }
    client.release();
  };

  try {
    await client.query("BEGIN");
    transactionOpen = true;

    let taskAgentId: string | null = null;
    if (input.taskId) {
      const task = await client.query<{ id: string; agent_id: string }>(
        "SELECT id, agent_id FROM tasks WHERE id = $1 FOR UPDATE",
        [input.taskId]
      );
      taskAgentId = task.rows[0]?.agent_id ?? null;
      if (!task.rows[0]) {
        await rollbackAndRelease();
        return null;
      }
    }

    let assignmentAgentId: string | null = null;
    if (input.assignmentId) {
      const assignment = await client.query<{ assigned_agent_id: string; task_id: string }>(
        "SELECT assigned_agent_id, task_id FROM task_assignments WHERE id = $1 FOR UPDATE",
        [input.assignmentId]
      );
      if (!assignment.rows[0] || assignment.rows[0].task_id !== input.taskId) {
        await rollbackAndRelease();
        return null;
      }
      assignmentAgentId = assignment.rows[0].assigned_agent_id;
    }

    let threadAgentId: string | null = null;
    let threadGeneration: number | null = null;
    if (input.agentThreadId) {
      const thread = await client.query<{ id: string; agent_id: string; ownership_generation: number }>(
        "SELECT id, agent_id, ownership_generation FROM agent_threads WHERE id = $1 AND archived_at IS NULL AND cleanup_state IS DISTINCT FROM 'restoring' FOR UPDATE",
        [input.agentThreadId]
      );
      threadAgentId = thread.rows[0]?.agent_id ?? null;
      threadGeneration = thread.rows[0]?.ownership_generation ?? null;
      if (!thread.rows[0]) {
        await rollbackAndRelease();
        return null;
      }
    }

    const runTable = input.kind === "worker" ? "task_runs" : "dispatcher_runs";
    const run = await client.query<{
      id: string;
      status: string;
      task_id: string | null;
      agent_thread_id: string | null;
      agent_thread_generation: number;
      assignment_id: string | null;
    }>(
      `SELECT id, status, task_id, agent_thread_id, agent_thread_generation,
              ${input.kind === "dispatcher" ? "assignment_id" : "NULL::uuid AS assignment_id"}
       FROM ${runTable}
       WHERE id = $1
       FOR UPDATE`,
      [input.runId]
    );
    const row = run.rows[0];
    const ownsCurrentRows = Boolean(
      row &&
        row.status === "running" &&
        row.task_id === input.taskId &&
        row.agent_thread_id === input.agentThreadId &&
        (row.assignment_id ?? null) === (input.assignmentId ?? null) &&
        (!input.taskId || taskAgentId === input.agentId || assignmentAgentId === input.agentId) &&
        (!input.agentThreadId ||
          (threadAgentId === input.agentId &&
            threadGeneration === input.agentThreadGeneration &&
            row.agent_thread_generation === input.agentThreadGeneration))
    );
    if (!ownsCurrentRows) {
      await rollbackAndRelease();
      return null;
    }

    let released = false;
    return async (): Promise<void> => {
      if (released) return;
      released = true;
      try {
        await client.query("COMMIT");
        transactionOpen = false;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        transactionOpen = false;
        throw error;
      } finally {
        client.release();
      }
    };
  } catch (error) {
    await rollbackAndRelease();
    throw error;
  }
}

/** Record a terminal event so cancelled runs render a reason instead of an empty thread. */
async function appendRunCancelEvent(
  queryable: Pick<DbPool, "query">,
  kind: "worker" | "dispatcher",
  runId: string,
  text: string
): Promise<void> {
  const table = kind === "worker" ? "run_events" : "dispatcher_run_events";
  const column = kind === "worker" ? "run_id" : "dispatcher_run_id";
  await queryable.query(
    `INSERT INTO ${table} (${column}, seq, event_type, text, payload)
     VALUES ($1,
             (SELECT COALESCE(MAX(seq), -1) + 1 FROM ${table} WHERE ${column} = $1),
             'turn.failed', $2, $3)
     ON CONFLICT (${column}, seq) DO NOTHING`,
    [runId, encodePostgresText(text), encodePostgresJson({ type: "turn.failed", text })]
  );
}

async function cancelMismatchedWorkerRun(pool: DbPool, runId: string): Promise<void> {
  const error = "The worker turn was cancelled because thread ownership changed before it started";
  const updated = await pool.query(
    `UPDATE task_runs
     SET status = 'cancelled',
         error = $2,
         finished_at = now(),
         updated_at = now()
     WHERE id = $1 AND status = 'running'
     RETURNING id`,
    [runId, error]
  );
  if (updated.rows[0]) {
    await appendRunCancelEvent(pool, "worker", runId, error);
    await failPendingAgentTurnInputs(pool, "worker", runId, "cancelled");
  }
}

// Conversation refresh (context_policy on the agent thread): after maxTurns
// successful turns, or once after `aisevak threads refresh --now`, the next
// turn starts a fresh provider session. The agent thread, its inbox and the
// task tree stay, and the next delivery gets the full coordination prompt.
// Deferred while another turn is queued or running, since those were built
// against the current session.
export async function noteTurnForRefresh(pool: Pick<DbPool, "query">, agentThreadId: string): Promise<boolean> {
  if (legacyCoordination()) return false;
  const counted = await pool.query<{ turns_since_refresh: number; context_policy: Record<string, unknown> | null }>(
    `UPDATE agent_threads SET turns_since_refresh = turns_since_refresh + 1
     WHERE id = $1 RETURNING turns_since_refresh, context_policy`,
    [agentThreadId]
  );
  const row = counted.rows[0];
  if (!row) return false;
  const policy = row.context_policy ?? {};
  const maxTurns = Number(policy.maxTurns);
  const due = policy.refreshNow === true || (Number.isInteger(maxTurns) && maxTurns > 0 && row.turns_since_refresh >= maxTurns);
  if (!due) return false;
  const refreshed = await pool.query<{ task_id: string | null }>(
    `UPDATE agent_threads
     SET provider_thread_id = NULL, turns_since_refresh = 0,
         context_policy = (context_policy - 'refreshNow') || jsonb_build_object('lastRefreshAt', now()),
         updated_at = now()
     WHERE id = $1
       AND NOT EXISTS (SELECT 1 FROM task_runs WHERE agent_thread_id = $1 AND status IN ('queued', 'running', 'cancel_requested'))
       AND NOT EXISTS (SELECT 1 FROM dispatcher_runs WHERE agent_thread_id = $1 AND status IN ('queued', 'running', 'cancel_requested'))
     RETURNING task_id`,
    [agentThreadId]
  );
  if (!refreshed.rows[0]) return false;
  if (refreshed.rows[0].task_id) {
    // Task sessions mirror the provider thread for worker runs; clear it too
    // so a later worker run does not resume the old conversation.
    await pool.query("UPDATE task_sessions SET codex_thread_id = NULL, updated_at = now() WHERE task_id = $1", [refreshed.rows[0].task_id]);
  }
  return true;
}

export async function finalizeWorkerRunState(
  pool: DbPool,
  input: {
    runId: string;
    taskId: string;
    agentThreadId: string | null;
    agentThreadGeneration?: number | null;
    coordinationThreadId: string | null;
    finalStatus: "succeeded" | "failed" | "cancelled";
    stdout: string;
    stderr: string;
    exitCode: number | null;
  }
): Promise<boolean> {
  const taskStatus = input.finalStatus === "succeeded" ? "completed" : "needs_attention";
  const threadStatus = input.finalStatus === "succeeded" ? "completed" : "blocked";
  // Returns false when the run is no longer this runner's (another runner
  // recovered it after this runner's lease lapsed); nothing else is touched.
  return withTransaction(pool, async (client) => {
    await client.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [input.taskId]);
    let ownsCurrentThread = true;
    if (input.agentThreadId && input.agentThreadGeneration !== null && input.agentThreadGeneration !== undefined) {
      const ownership = await client.query<{ ownership_generation: number }>(
        "SELECT ownership_generation FROM agent_threads WHERE id = $1 FOR UPDATE",
        [input.agentThreadId]
      );
      ownsCurrentThread = ownership.rows[0]?.ownership_generation === input.agentThreadGeneration;
    }
    const finalized = await client.query<{ id: string }>(
      `UPDATE task_runs
       SET status = $2::run_status,
           raw_stdout = $3,
           raw_stderr = $4,
           exit_code = $5,
           finished_at = now(),
           updated_at = now(),
           error = CASE WHEN $2::run_status = 'failed' THEN NULLIF($4, '') ELSE NULL END
       WHERE id = $1
         AND status IN ('running', 'cancel_requested')
         AND (runner_id IS NULL OR runner_id = $6)
       RETURNING id`,
      [input.runId, input.finalStatus, STORED_RAW_STDOUT, encodePostgresText(storedStderr(input.stderr)), input.exitCode, currentRunnerId()]
    );
    if (!finalized.rows[0]) return false;
    if (!ownsCurrentThread) return true;
    // A turn started by a message to the task's thread (a ping from the UI)
    // is conversation, not a run of the task, and a task with the 'explicit'
    // completion policy (every agent-created task) only changes status through
    // explicit commands. Neither lets a turn ending change task or
    // coordination status.
    if (!legacyCoordination()) {
      const trigger = await client.query<{ trigger: string; completion_policy: string | null }>(
        "SELECT task_runs.trigger, tasks.completion_policy FROM task_runs JOIN tasks ON tasks.id = task_runs.task_id WHERE task_runs.id = $1",
        [input.runId]
      );
      if (trigger.rows[0]?.trigger === "message" || trigger.rows[0]?.completion_policy === "explicit") {
        if (input.agentThreadId) {
          await client.query(
            `UPDATE agent_threads SET last_activity_at = now(), updated_at = now()
             WHERE id = $1 AND ($2::integer IS NULL OR ownership_generation = $2)`,
            [input.agentThreadId, input.agentThreadGeneration ?? null]
          );
        }
        return true;
      }
    }
    // A successful turn only closes a standalone task. A child task, or one with
    // assignments or open children, is part of a coordinated job: one of its
    // turns ending (for example a ping) does not mean the job is done, and
    // closing it would refuse the next review assignment. Those tasks close
    // through `tasks complete` or their coordination thread.
    const taskUpdate = await client.query(
      `UPDATE tasks
       SET status = $2,
           updated_at = now()
       WHERE id = $1
         AND status = 'open'
         AND NOT ($2 = 'completed' AND (
           parent_task_id IS NOT NULL
           OR EXISTS (SELECT 1 FROM task_assignments WHERE task_assignments.task_id = tasks.id)
           OR EXISTS (SELECT 1 FROM tasks child
                      WHERE child.parent_task_id = tasks.id
                        AND child.status NOT IN ('completed', 'blocked', 'cancelled'))
         ))
       RETURNING id`,
      [input.taskId, taskStatus]
    );
    const keepsCoordinationOpen = input.finalStatus === "succeeded" && !taskUpdate.rows[0];
    if (input.coordinationThreadId && !keepsCoordinationOpen) {
      await client.query(
        `UPDATE coordination_threads
         SET status = $2,
             last_activity_at = now(),
             updated_at = now()
         WHERE id = $1
           AND status = 'active'`,
        [input.coordinationThreadId, threadStatus]
      );
    }
    if (input.agentThreadId) {
      await client.query(
        `UPDATE agent_threads
         SET last_activity_at = now(), updated_at = now()
         WHERE id = $1
           AND ($2::integer IS NULL OR ownership_generation = $2)`,
        [input.agentThreadId, input.agentThreadGeneration ?? null]
      );
    }
    return true;
  });
}

interface MaterializedCodexAuth {
  apiKey?: string;
  chatGptAuth?: CodexChatGptAuthFile;
  chatGptAuthRevision?: string;
  redactionSecrets: string[];
}

async function materializeCodexAuth(
  pool: DbPool,
  codexHome: string,
  providerInstanceId?: string | null
): Promise<MaterializedCodexAuth> {
  const authPath = join(codexHome, "auth.json");
  const storedChatGptAuth = await readSecretSnapshot(
    pool,
    providerInstanceSecretName(CODEX_CHATGPT_AUTH_SECRET_NAME, providerInstanceId)
  );
  if (storedChatGptAuth) {
    const auth = parseCodexChatGptAuthFile(storedChatGptAuth.value);
    await writeFile(authPath, serializeCodexChatGptAuthFile(auth), { encoding: "utf8", mode: 0o600 });
    await chmod(authPath, 0o600);
    return {
      chatGptAuth: auth,
      chatGptAuthRevision: storedChatGptAuth.encryptedValue,
      redactionSecrets: codexChatGptAuthSecrets(auth)
    };
  }

  const apiKey = await readSecret(pool, providerInstanceSecretName("openai_api_key", providerInstanceId));
  if (apiKey) {
    await rm(authPath, { force: true });
    return { apiKey, redactionSecrets: [apiKey] };
  }

  // Only the default account falls back to the host's own Codex login.
  if (isDefaultProviderInstance(providerInstanceId) && existsSync(env.codexHostAuthJson)) {
    await copyFile(env.codexHostAuthJson, authPath);
    await chmod(authPath, 0o600);
    return { redactionSecrets: authFileRedactionSecrets(await readFile(authPath, "utf8")) };
  }

  throw new Error(
    "Codex is not authenticated. An admin must connect ChatGPT from Manage > ChatGPT in Aisevak."
  );
}

export async function persistRefreshedCodexAuth(
  pool: DbPool,
  codexHome: string,
  original: CodexChatGptAuthFile,
  originalEncryptedValue: string,
  providerInstanceId?: string | null
): Promise<boolean> {
  const refreshed = parseCodexChatGptAuthFile(await readFile(join(codexHome, "auth.json"), "utf8"));
  if (refreshed.tokens.account_id !== original.tokens.account_id) {
    throw new Error("Codex changed to a different ChatGPT account during the run");
  }
  const encrypted = encryptSecret(serializeCodexChatGptAuthFile(refreshed), env.secretKey);
  const result = await pool.query<{ id: string }>(
    `UPDATE secrets
     SET description = $2,
         encrypted_value = $3,
         agent_accessible = false,
         updated_at = now()
     WHERE name = $1 AND encrypted_value = $4
     RETURNING id`,
    [
      providerInstanceSecretName(CODEX_CHATGPT_AUTH_SECRET_NAME, providerInstanceId),
      "Internal ChatGPT authentication used by the Codex runner",
      encrypted,
      originalEncryptedValue
    ]
  );
  return Boolean(result.rows[0]);
}

const RETENTION_SWEEP_MS = 10 * 60_000;

// Usage-bearing events are also copied into usage_events, which the cost tab
// reads: finding them among millions of event rows on disk was too slow.
const COPY_USAGE_EVENT = (runKind: "worker" | "dispatcher", runColumn: string) =>
  `INSERT INTO usage_events (event_id, run_kind, run_id, event_type, payload, created_at)
   SELECT id, '${runKind}', ${runColumn}, event_type, payload, created_at FROM inserted
   WHERE ${USAGE_EVENT_PREDICATE}
   ON CONFLICT (event_id) DO NOTHING`;

// A turn's raw provider stdout is parsed into run events as it streams and
// read in memory when the turn ends; nothing reads it back from the database,
// and storing it kept a second (or third) copy of every tool result.
const STORED_RAW_STDOUT = "";
/** stderr is kept for diagnosis, but only its end: that is where errors are. */
const MAX_STORED_STDERR_CHARS = 64 * 1024;
export function storedStderr(stderr: string): string {
  return stderr.length <= MAX_STORED_STDERR_CHARS ? stderr : stderr.slice(stderr.length - MAX_STORED_STDERR_CHARS);
}

// Agents run with HOME set to their per-thread runtime home, so npm's default
// ~/.npm cache was duplicated (often ~1GB) into every thread and filled the disk.
// npm's content-addressed cache is safe to share between concurrent processes.
function sharedNpmCacheDir(): string {
  return join(env.managedRoot, "cache", "npm");
}

function codexProcessEnv(): NodeJS.ProcessEnv {
  return {
    ...safeChildEnvironment(),
    ...agentGithubEnvironment(env.managedRoot),
    npm_config_cache: sharedNpmCacheDir()
  };
}

function authFileRedactionSecrets(value: string): string[] {
  try {
    return codexChatGptAuthSecrets(parseCodexChatGptAuthFile(value));
  } catch {
    try {
      const parsed = JSON.parse(value) as { OPENAI_API_KEY?: unknown };
      return typeof parsed.OPENAI_API_KEY === "string" && parsed.OPENAI_API_KEY.length > 0
        ? [parsed.OPENAI_API_KEY]
        : [];
    } catch {
      return [];
    }
  }
}

async function prepareWorkspace(pool: DbPool, job: RunJob): Promise<string> {
  if (job.workspace_source !== "github" || !job.branch) return job.cwd;

  if (job.workspace_mode === "git_worktree") {
    const worktreePath = managedWorktreePath(env.managedRoot, job.task_id, job.branch);
    await mkdir(dirname(worktreePath), { recursive: true });
    if (!existsSync(join(worktreePath, ".git"))) {
      await git(["fetch", "origin"], job.cwd);
      await recreateManagedWorktree(job.cwd, worktreePath, job.branch, await defaultBranch(job.cwd));
    }
    await pool.query("UPDATE task_runs SET worktree_path = $2, branch = $3 WHERE id = $1", [
      job.id,
      worktreePath,
      job.branch
    ]);
    return worktreePath;
  }

  await git(["fetch", "origin"], job.cwd);
  const status = await git(["status", "--porcelain"], job.cwd);
  if (status.stdout.trim()) {
    throw new Error("Direct project working tree is dirty; commit, stash, or enable worktree mode");
  }
  const currentBranches = await git(["branch", "--list", job.branch], job.cwd);
  if (currentBranches.stdout.trim()) {
    await git(["checkout", job.branch], job.cwd);
  } else {
    await git(["checkout", "-B", job.branch, `origin/${await defaultBranch(job.cwd)}`], job.cwd);
  }
  return job.cwd;
}

// Codex finds skills in $HOME/.agents/skills and Claude Code in
// $CLAUDE_CONFIG_DIR/skills (HOME/.claude/skills), so each run home gets both.
export async function materializeSkills(codexHome: string, skills: CodexSkillSnapshot[] | null | undefined): Promise<void> {
  for (const skillsRoot of [materializedSkillsRoot(codexHome), join(codexHome, ".claude", "skills")]) {
    await rm(skillsRoot, { recursive: true, force: true });
    await mkdir(skillsRoot, { recursive: true });
    for (const skill of skills ?? []) {
      const skillDir = join(skillsRoot, safeSkillDirectoryName(skill.name));
      await mkdir(skillDir, { recursive: true });
      await writeFile(join(skillDir, "SKILL.md"), skillMarkdown(skill), "utf8");
      for (const [relativePath, content] of Object.entries(skill.files ?? {})) {
        const filePath = safeSkillFilePath(skillDir, relativePath);
        await mkdir(dirname(filePath), { recursive: true });
        await writeFile(filePath, content, "utf8");
      }
    }
  }
}

export function materializedSkillsRoot(codexHome: string): string {
  return join(codexHome, ".agents", "skills");
}

function safeSkillDirectoryName(name: string): string {
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) {
    throw new Error(`Invalid skill name: ${name}`);
  }
  return name;
}

function safeSkillFilePath(skillDir: string, relativePath: string): string {
  const parts = relativePath.split("/");
  if (
    relativePath.startsWith("/") ||
    relativePath.includes("\\") ||
    relativePath === "SKILL.md" ||
    relativePath.endsWith("/SKILL.md") ||
    parts.some((part) => !part || part === "." || part === "..")
  ) {
    throw new Error(`Invalid skill file path: ${relativePath}`);
  }
  return join(skillDir, ...parts);
}

export async function persistCodexLine(
  pool: DbPool,
  job: Pick<RunJob, "id" | "task_session_id" | "agent_thread_id"> & Partial<Pick<RunJob, "provider_driver" | "codex_thread_id">>,
  line: string,
  seq: number,
  // Required: ACP adapters carry per-run state, so every line of a run must
  // go through that run's one normalizer.
  normalizer: RuntimeNormalizer
): Promise<void> {
  const normalized = normalizer.normalize(line);
  // A reloaded session replays its whole history, which earlier runs already
  // stored; persisting it again duplicated every past tool output per run.
  if (!normalized || normalized.replay) return;
  const threadId = normalized.threadId;
  if (threadId) {
    if (!job.agent_thread_id) {
      await pool.query(
        `UPDATE task_sessions SET codex_thread_id = $2, updated_at = now() WHERE id = $1`,
        [job.task_session_id, threadId]
      );
    }
    await pool.query("UPDATE task_runs SET codex_thread_id = $2 WHERE id = $1", [job.id, threadId]);
  }
  await pool.query(
    `WITH inserted AS (
       INSERT INTO run_events (run_id, seq, event_type, text, payload)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (run_id, seq) DO NOTHING
       RETURNING id, run_id, event_type, payload, created_at
     )
     ${COPY_USAGE_EVENT("worker", "run_id")}`,
    [job.id, seq, encodePostgresText(normalized.type), normalized.text === undefined ? null : encodePostgresText(normalized.text), encodePostgresJson(normalized)]
  );
}

export async function persistDispatcherCodexLine(
  pool: DbPool,
  job: Pick<DispatcherJob, "id"> & Partial<Pick<DispatcherJob, "provider_driver" | "codex_thread_id">>,
  line: string,
  seq: number,
  // Required: ACP adapters carry per-run state, so every line of a run must
  // go through that run's one normalizer.
  normalizer: RuntimeNormalizer
): Promise<void> {
  const normalized = normalizer.normalize(line);
  // A reloaded session replays its whole history, which earlier runs already
  // stored; persisting it again duplicated every past tool output per run.
  if (!normalized || normalized.replay) return;
  const threadId = normalized.threadId;
  if (threadId) {
    await pool.query(
      "UPDATE dispatcher_runs SET codex_thread_id = $2, updated_at = now() WHERE id = $1",
      [job.id, threadId]
    );
  }
  await pool.query(
    `WITH inserted AS (
       INSERT INTO dispatcher_run_events (dispatcher_run_id, seq, event_type, text, payload)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (dispatcher_run_id, seq) DO NOTHING
       RETURNING id, dispatcher_run_id, event_type, payload, created_at
     )
     ${COPY_USAGE_EVENT("dispatcher", "dispatcher_run_id")}`,
    [job.id, seq, encodePostgresText(normalized.type), normalized.text === undefined ? null : encodePostgresText(normalized.text), encodePostgresJson(normalized)]
  );
}

// A delivery is superseded while its assignment has a newer, still pending
// delivery (an owner retry or follow-up): the assignment's outcome then
// belongs to that newer delivery. Once the newer one has finished, an older
// turn failing still settles the assignment as before, so it cannot be left
// running with nothing active.
const NEWER_ASSIGNMENT_DELIVERY = `EXISTS (
  SELECT 1 FROM message_deliveries newer
  WHERE newer.assignment_id = delivery.assignment_id
    AND newer.id <> delivery.id
    AND newer.created_at > delivery.created_at
    AND newer.status IN ('queued', 'retrying', 'running')
)`;

async function markAssignmentDeliveryTerminal(
  queryable: Pick<DbPool, "query">,
  messageDeliveryId: string,
  error: string,
  status: "blocked" | "cancelled"
): Promise<void> {
  const assignment = await queryable.query<{ assignment_id: string | null; superseded: boolean }>(
    `SELECT delivery.assignment_id, ${NEWER_ASSIGNMENT_DELIVERY} AS superseded
     FROM message_deliveries delivery WHERE delivery.id = $1`,
    [messageDeliveryId]
  );
  const assignmentId = assignment.rows[0]?.assignment_id;
  if (!assignmentId || assignment.rows[0]?.superseded) return;
  await queryable.query(
    `UPDATE task_assignments
     SET status = $2,
         result = CASE WHEN result IS NULL OR result = '' THEN $3 ELSE result END,
         active_delivery_id = NULL,
         updated_at = now()
     WHERE id = $1 AND status IN ('queued', 'running')`,
    [assignmentId, status, error]
  );
}

// Settles a delivery from its assignment instead of from the turn that
// carried it, when the assignment already decided the outcome:
// - the assignee completed/blocked it (or it was cancelled), possibly from
//   inside the turn that later failed or was stopped: never retry finished
//   work, and record a completed assignment's delivery as completed;
// - a newer delivery superseded it: fail it quietly, without a retry and
//   without touching the assignment the newer delivery now drives.
// Returns true when the delivery was settled here.
export async function settleDeliveryByAssignment(
  queryable: Pick<DbPool, "query">,
  messageDeliveryId: string,
  error: string,
  options: { presented?: boolean } = {}
): Promise<boolean> {
  const state = await queryable.query<{ assignment_status: string | null; superseded: boolean }>(
    `SELECT task_assignments.status AS assignment_status, ${NEWER_ASSIGNMENT_DELIVERY} AS superseded
     FROM message_deliveries delivery
     JOIN task_assignments ON task_assignments.id = delivery.assignment_id
     WHERE delivery.id = $1`,
    [messageDeliveryId]
  );
  const row = state.rows[0];
  if (!row) return false;
  const terminal = row.assignment_status !== null && ["completed", "blocked", "cancelled"].includes(row.assignment_status);
  if (!terminal && !row.superseded) return false;
  const settledError = row.superseded
    ? `Superseded by a newer delivery for this assignment${error ? `; turn ended with: ${error}` : ""}`
    : row.assignment_status === "completed" && options.presented !== false
      ? null
      : `Assignment was ${row.assignment_status}${error ? `; turn ended with: ${error}` : ""}`;
  // Settled here means the assignment already decided the outcome, so the
  // sender needs no delivery.failed notice.
  await queryable.query(
    `UPDATE message_deliveries
     SET status = $2, completed_at = now(), error = $3, failure_notified_at = now(), updated_at = now()
     WHERE id = $1 AND status IN ('queued', 'retrying', 'running')`,
    [messageDeliveryId, settledError === null ? "completed" : "failed", settledError === null ? null : encodePostgresText(settledError)]
  );
  await queryable.query(
    "UPDATE task_assignments SET active_delivery_id = NULL, updated_at = now() WHERE active_delivery_id = $1",
    [messageDeliveryId]
  );
  await cancelQueuedDeliveryRuns(queryable, messageDeliveryId, settledError ?? "Assignment completed");
  return true;
}

export async function finishMessageDelivery(
  pool: DbPool,
  job: Pick<DispatcherJob, "id" | "message_delivery_id"> & { assignment_id?: string | null },
  status: "succeeded" | "failed" | "cancelled",
  error: string,
  promptMayHaveBeenPresented = false,
  options: {
    /** Another Claude account is free: retry within seconds. */
    retryOnFallbackAccount?: boolean;
    /**
     * No account can take the turn: for Claude, the soonest reset across its
     * accounts; for other harnesses, the reset recorded for this account.
     */
    accountsResetAt?: Date | null;
  } = {}
): Promise<void> {
  const messageDeliveryId = job.message_delivery_id;
  if (!messageDeliveryId) return;
  if (status === "succeeded") {
    await withTransaction(pool, async (client) => {
      await client.query(
        `UPDATE message_deliveries
         SET status = 'completed', completed_at = now(), error = NULL, updated_at = now()
         WHERE id = $1 AND status = 'running'`,
        [messageDeliveryId]
      );
      await client.query(
        "UPDATE task_assignments SET active_delivery_id = NULL, updated_at = now() WHERE active_delivery_id = $1",
        [messageDeliveryId]
      );
      await cancelQueuedDeliveryRuns(client, messageDeliveryId, "Delivery completed");
    });
    return;
  }

  try {
    await withTransaction(pool, async (client) => {
      const result = await client.query<{
        status: string;
        attempt_count: number;
        limit_wait_count?: number | null;
        presented_at: Date | null;
        agent_thread_id: string | null;
        agent_thread_generation: number;
        ownership_generation: number | null;
        provider_thread_id: string | null;
      }>(
        `SELECT delivery.status,
                delivery.attempt_count,
                delivery.limit_wait_count,
                delivery.presented_at,
                source_run.agent_thread_id,
                source_run.agent_thread_generation,
                agent_threads.ownership_generation,
                COALESCE(agent_threads.provider_thread_id, source_run.codex_thread_id) AS provider_thread_id
         FROM message_deliveries delivery
         LEFT JOIN dispatcher_runs source_run
           ON source_run.id = $2 AND source_run.message_delivery_id = delivery.id
         LEFT JOIN agent_threads ON agent_threads.id = source_run.agent_thread_id
         WHERE delivery.id = $1
         FOR UPDATE OF delivery`,
        [messageDeliveryId, job.id]
      );
      const delivery = result.rows[0];
      if (!delivery || delivery.status !== "running") return;

      // The assignee may complete or block its assignment and then have the
      // turn fail or be stopped, or an owner retry may have superseded this
      // delivery; either way it must not be retried.
      if (await settleDeliveryByAssignment(client, messageDeliveryId, error)) return;

      if (delivery.agent_thread_id) {
        const ownership = await client.query<{
          ownership_generation: number;
          provider_thread_id: string | null;
        }>(
          `SELECT ownership_generation, provider_thread_id
           FROM agent_threads
           WHERE id = $1
           FOR UPDATE`,
          [delivery.agent_thread_id]
        );
        const currentOwnership = ownership.rows[0];
        delivery.ownership_generation = currentOwnership?.ownership_generation ?? null;
        delivery.provider_thread_id = currentOwnership?.provider_thread_id ?? null;
      }

      // A provider usage limit is not a failure of the message: hold it on the
      // same thread and session until the limit resets (INC-45). Runs ahead
      // of the attempt cap and presented-turn suppression, which would
      // otherwise strand the assignment until someone redelivers it.
      const usageLimit = status === "failed" ? parseUsageLimit(error) : null;
      if (
        usageLimit &&
        (delivery.limit_wait_count ?? 0) < MAX_USAGE_LIMIT_WAITS &&
        (!delivery.agent_thread_id || delivery.agent_thread_generation === delivery.ownership_generation)
      ) {
        // Another Claude account can take the turn now: retry shortly instead
        // of waiting for this account's reset.
        // With every Claude account limited, wake for whichever resets first.
        const ownRetryAt = usageLimitRetryAt(usageLimit, delivery.limit_wait_count ?? 0);
        const accountsRetryAt = options.accountsResetAt
          ? usageLimitRetryAt({ resetAt: options.accountsResetAt }, 0)
          : null;
        const retryAt = options.retryOnFallbackAccount
          ? new Date(Date.now() + FALLBACK_ACCOUNT_RETRY_MS)
          : accountsRetryAt && accountsRetryAt < ownRetryAt ? accountsRetryAt : ownRetryAt;
        const presented = Boolean(delivery.presented_at || promptMayHaveBeenPresented);
        const waitNote = options.retryOnFallbackAccount
          ? "The Claude account hit its usage limit; retrying on the next available Claude account."
          : `Waiting for the provider usage limit to reset; delivery resumes at ${retryAt.toISOString()}.`;
        if (await deferDeliveryForUsageLimit(client, job.id, messageDeliveryId, error, retryAt, presented, delivery.provider_thread_id, waitNote)) return;
      }

      if (status !== "failed" || delivery.attempt_count >= 3) {
        // A cancelled turn was stopped on purpose (Stop, reassignment,
        // archive): the sender gets no delivery.failed notice inviting a retry.
        await client.query(
          `UPDATE message_deliveries
           SET status = 'failed', completed_at = now(), error = NULLIF($2, ''), updated_at = now(),
               failure_notified_at = CASE WHEN $3::boolean THEN now() ELSE failure_notified_at END
           WHERE id = $1 AND status = 'running'`,
          [messageDeliveryId, encodePostgresText(error), status === "cancelled"]
        );
        await markAssignmentDeliveryTerminal(client, messageDeliveryId, error, status === "cancelled" ? "cancelled" : "blocked");
        await cancelQueuedDeliveryRuns(client, messageDeliveryId, error || "Delivery failed");
        return;
      }

      if (
        delivery.agent_thread_id &&
        delivery.agent_thread_generation !== delivery.ownership_generation
      ) {
        const ownershipError =
          "Automatic delivery retry suppressed because thread ownership changed before the failed turn could be retried";
        await client.query(
          `UPDATE message_deliveries
           SET status = 'failed', completed_at = now(), error = $2, updated_at = now()
           WHERE id = $1 AND status = 'running'`,
          [messageDeliveryId, ownershipError]
        );
        await markAssignmentDeliveryTerminal(client, messageDeliveryId, ownershipError, "blocked");
        await cancelQueuedDeliveryRuns(client, messageDeliveryId, ownershipError);
        return;
      }

      if ((delivery.presented_at || promptMayHaveBeenPresented) && delivery.provider_thread_id) {
        const suppressionReason = delivery.presented_at
          ? "the coordination message was already presented to an established provider thread"
          : "turn/start was sent to an established provider thread and may have presented the coordination message";
        await client.query(
          `UPDATE message_deliveries
           SET status = 'failed', completed_at = now(), error = $2, updated_at = now()
           WHERE id = $1 AND status = 'running'`,
          [
            messageDeliveryId,
            encodePostgresText(`Automatic delivery retry suppressed: ${suppressionReason}.${error ? ` Original error: ${error}` : ""}`)
          ]
        );
        await markAssignmentDeliveryTerminal(client, messageDeliveryId, suppressionReason, "blocked");
        await cancelQueuedDeliveryRuns(client, messageDeliveryId, suppressionReason);
        return;
      }

      const retry = await client.query<{ id: string }>(
        `INSERT INTO dispatcher_runs
           (task_id, assignment_id, trigger, scope, agent_thread_id, agent_thread_generation, workspace_key, workspace_mode, workspace_source, message_delivery_id, status, cwd, codex_home,
            codex_thread_id, model, model_options, prompt, skills_snapshot)
         SELECT source_run.task_id, source_run.assignment_id, 'retry', source_run.scope, source_run.agent_thread_id,
                source_run.agent_thread_generation, source_run.workspace_key, source_run.workspace_mode, source_run.workspace_source, source_run.message_delivery_id, 'queued', source_run.cwd, source_run.codex_home,
                source_run.codex_thread_id, source_run.model, source_run.model_options,
                source_run.prompt, source_run.skills_snapshot
         FROM dispatcher_runs source_run
         WHERE source_run.id = $1
           AND source_run.message_delivery_id = $2
           AND NOT EXISTS (
             SELECT 1
             FROM dispatcher_runs overlapping_run
             WHERE overlapping_run.message_delivery_id = $2
               AND overlapping_run.id <> source_run.id
               AND overlapping_run.status IN ('queued', 'running', 'cancel_requested')
           )
         RETURNING id`,
        [job.id, messageDeliveryId]
      );
      if (!retry.rows[0]) {
        const suppressionError =
          `Automatic delivery retry suppressed: the source run was unavailable or another run for this coordination message was already queued or active.${error ? ` Original error: ${error}` : ""}`;
        await client.query(
          `UPDATE message_deliveries
           SET status = 'failed', completed_at = now(), error = $2, updated_at = now()
           WHERE id = $1 AND status = 'running'`,
          [messageDeliveryId, encodePostgresText(suppressionError)]
        );
        await markAssignmentDeliveryTerminal(client, messageDeliveryId, suppressionError, "blocked");
        await cancelQueuedDeliveryRuns(client, messageDeliveryId, suppressionError);
        return;
      }

      await client.query(
        `UPDATE message_deliveries
         SET status = 'retrying', available_at = now() + ($2 * interval '5 seconds'),
             error = NULLIF($3, ''), updated_at = now()
         WHERE id = $1 AND status = 'running'`,
        [messageDeliveryId, delivery.attempt_count, encodePostgresText(error)]
      );
    });
  } catch (retryError) {
    const retryMessage = retryError instanceof Error ? retryError.message : String(retryError);
    await withTransaction(pool, async (client) => {
      const finalError =
        `Could not enqueue delivery retry: ${retryMessage}${error ? `. Original error: ${error}` : ""}`;
      await client.query(
        `UPDATE message_deliveries
         SET status = 'failed', completed_at = now(),
             error = $2, updated_at = now()
         WHERE id = $1 AND status = 'running'`,
        [messageDeliveryId, encodePostgresText(finalError)]
      );
      await markAssignmentDeliveryTerminal(client, messageDeliveryId, finalError, "blocked");
      await cancelQueuedDeliveryRuns(client, messageDeliveryId, finalError);
    });
  }
}

async function cancelMismatchedDispatcherRun(
  pool: DbPool,
  job: Pick<DispatcherJob, "id" | "message_delivery_id">
): Promise<void> {
  const error = "The dispatcher turn was cancelled because thread ownership changed before it started";
  await withTransaction(pool, async (client) => {
    const updated = await client.query(
      `UPDATE dispatcher_runs
       SET status = 'cancelled',
           error = $2,
           finished_at = now(),
           updated_at = now()
       WHERE id = $1 AND status = 'running'
       RETURNING id`,
      [job.id, error]
    );
    if (!updated.rows[0]) return;
    await appendRunCancelEvent(client, "dispatcher", job.id, error);
    if (job.message_delivery_id) {
      await client.query(
        `UPDATE message_deliveries
         SET status = 'failed', completed_at = now(), error = $2, updated_at = now()
         WHERE id = $1 AND status IN ('queued', 'retrying', 'running')`,
        [job.message_delivery_id, error]
      );
      await markAssignmentDeliveryTerminal(client, job.message_delivery_id, error, "cancelled");
      await cancelQueuedDeliveryRuns(client, job.message_delivery_id, error);
    }
  });
  await failPendingAgentTurnInputs(pool, "dispatcher", job.id, "cancelled");
}

async function cancelDispatcherRunForInactiveDelivery(
  pool: DbPool,
  job: Pick<DispatcherJob, "id">
): Promise<void> {
  const error = "The dispatcher turn was cancelled because its message delivery was no longer pending";
  await withTransaction(pool, async (client) => {
    const updated = await client.query(
      `UPDATE dispatcher_runs
       SET status = 'cancelled',
           error = $2,
           finished_at = now(),
           updated_at = now()
       WHERE id = $1 AND status = 'running'
       RETURNING id`,
      [job.id, error]
    );
    if (!updated.rows[0]) return;
    await appendRunCancelEvent(client, "dispatcher", job.id, error);
    // Nobody stopped this thread; its pending messages still belong to it.
    await failPendingAgentTurnInputsInTransaction(client, "dispatcher", job.id, "cancelled", { requeueCancelled: true });
  });
}

async function cancelQueuedDeliveryRuns(
  queryable: Pick<DbPool, "query">,
  messageDeliveryId: string,
  error: string
): Promise<void> {
  const cancelled = await queryable.query<{ id: string }>(
    `UPDATE dispatcher_runs
     SET status = 'cancelled',
         finished_at = COALESCE(finished_at, now()),
         error = COALESCE(error, $2),
         updated_at = now()
     WHERE message_delivery_id = $1
       AND (status = 'queued' OR status = 'cancel_requested')
     RETURNING id`,
    [messageDeliveryId, encodePostgresText(error)]
  );
  for (const run of cancelled.rows) {
    await appendRunCancelEvent(queryable, "dispatcher", run.id, error);
  }
}

async function createAgentToolToken(
  pool: DbPool,
  options: {
    role: "worker" | "dispatcher";
    taskRunId?: string;
    dispatcherRunId?: string;
    taskId?: string | null;
    agentId?: string | null;
    agentThreadId?: string | null;
    coordinationThreadId?: string | null;
    assignmentId?: string | null;
  }
): Promise<string> {
  const token = newSessionToken();
  await pool.query(
    `INSERT INTO agent_tool_tokens
     (token_hash, task_run_id, dispatcher_run_id, task_id, agent_id, agent_thread_id,
      coordination_thread_id, assignment_id, role, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + interval '24 hours')`,
    [
      hashToken(token),
      options.taskRunId ?? null,
      options.dispatcherRunId ?? null,
      options.taskId ?? null,
      options.agentId ?? null,
      options.agentThreadId ?? null,
      options.coordinationThreadId ?? null,
      options.assignmentId ?? null,
      options.role
    ]
  );
  return token;
}

async function writeAgentTool(
  codexHome: string,
  token: string
): Promise<{ binDir: string; tokenFile: string }> {
  const binDir = join(codexHome, "bin");
  await mkdir(binDir, { recursive: true });
  const toolPath = join(binDir, "aisevak");
  const tokenFile = join(codexHome, "agent-tool-token");
  await writeFile(toolPath, agentToolScript(), "utf8");
  await chmod(toolPath, 0o700);
  await writeFile(tokenFile, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(tokenFile, 0o600);
  return { binDir, tokenFile };
}

export async function claimAgentTurnInput(
  pool: DbPool,
  kind: "worker" | "dispatcher",
  runId: string
): Promise<AppServerTurnInput | null> {
  const runColumn = kind === "worker" ? "task_run_id" : "dispatcher_run_id";
  return withTransaction(pool, async (client) => {
    const result = await client.query<AppServerTurnInput & { message_delivery_id: string | null; assignment_id: string | null }>(
      `UPDATE agent_turn_inputs
       SET status = 'delivering', updated_at = now()
       WHERE id = (
         SELECT id
         FROM agent_turn_inputs
         WHERE ${runColumn} = $1
           AND status = 'queued'
           AND (
             message_delivery_id IS NULL
             OR EXISTS (
               SELECT 1 FROM message_deliveries
               WHERE message_deliveries.id = agent_turn_inputs.message_delivery_id
                 AND message_deliveries.status IN ('queued', 'retrying')
             )
           )
           AND (
             assignment_id IS NULL
             OR EXISTS (
               SELECT 1 FROM task_assignments
               WHERE task_assignments.id = agent_turn_inputs.assignment_id
                 AND task_assignments.status IN ('queued', 'running')
             )
           )
         -- Inbox order: deliveries by their sequence, then plain steering
         -- inputs (no delivery) in arrival order.
         ORDER BY (SELECT seq FROM message_deliveries WHERE message_deliveries.id = agent_turn_inputs.message_delivery_id) ASC NULLS LAST,
                  created_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id, message, message_delivery_id, assignment_id`,
      [runId]
    );
    const input = result.rows[0];
    if (!input) return null;
    if (input.message_delivery_id) {
      const delivery = await client.query(
        `UPDATE message_deliveries
         SET status = 'running',
             attempt_count = attempt_count + 1,
             updated_at = now()
         WHERE id = $1 AND status IN ('queued', 'retrying')
         RETURNING id`,
        [input.message_delivery_id]
      );
      if (!delivery.rows[0]) {
        await client.query(
          `UPDATE agent_turn_inputs
           SET status = 'failed',
               error = 'The message delivery was already terminal',
               updated_at = now()
           WHERE id = $1 AND status = 'delivering'`,
          [input.id]
        );
        return null;
      }
      if (input.assignment_id) {
        await client.query(
          "UPDATE task_assignments SET status = 'running', active_delivery_id = $2, updated_at = now() WHERE id = $1 AND status IN ('queued', 'blocked')",
          [input.assignment_id, input.message_delivery_id]
        );
      }
    }
    const runTable = kind === "worker" ? "task_runs" : "dispatcher_runs";
    const assignmentColumn = kind === "worker" ? "NULL::uuid" : "dispatcher_runs.assignment_id";
    const task = await client.query<LiveTaskEnvelope & {
      task_id: string;
      agent_thread_id: string | null;
      coordination_thread_id: string | null;
      provider_thread_id: string | null;
      run_assignment_id: string | null;
    }>(
      `SELECT tasks.number, tasks.status, tasks.work_scope, tasks.work_key,
              parent.number AS parent_task_number, tasks.orchestration_policy,
              (SELECT count(*)::int FROM task_assignments assignment
                 WHERE assignment.task_id = tasks.id AND assignment.status IN ('queued', 'running')) AS active_assignments,
              (SELECT count(*)::int FROM tasks child
                 WHERE child.parent_task_id = tasks.id AND child.status NOT IN ('completed', 'blocked', 'cancelled')) AS active_children,
              ${runTable}.task_id, ${runTable}.agent_thread_id,
              tasks.coordination_thread_id,
              agent_threads.provider_thread_id,
              ${assignmentColumn} AS run_assignment_id
       FROM ${runTable}
       JOIN tasks ON tasks.id = ${runTable}.task_id
       LEFT JOIN tasks parent ON parent.id = tasks.parent_task_id
       LEFT JOIN agent_threads ON agent_threads.id = ${runTable}.agent_thread_id
       WHERE ${runTable}.id = $1`,
      [runId]
    );
    const taskRow = task.rows[0];
    let message = input.message;
    if (taskRow) {
      const assignmentId = input.assignment_id ?? taskRow.run_assignment_id;
      const assignment = assignmentId
        ? await client.query<LiveAssignmentEnvelope>(
            "SELECT number, assignment_key, status, attempt_count FROM task_assignments WHERE id = $1",
            [assignmentId]
          )
        : { rows: [] as LiveAssignmentEnvelope[] };
      message = taskEnvelopePrompt(taskRow, taskRow.coordination_thread_id ?? null, taskRow.agent_thread_id, taskRow.provider_thread_id, input.message, assignment.rows[0] ?? null);
    }
    return {
      id: input.id,
      message,
      messageDeliveryId: input.message_delivery_id,
      assignmentId: input.assignment_id
    };
  });
}

export async function finishAgentTurnInput(
  pool: DbPool,
  input: AppServerTurnInput,
  error?: string
): Promise<void> {
  await withTransaction(pool, async (client) => {
    const result = await client.query<{ message_delivery_id: string | null }>(
      `UPDATE agent_turn_inputs
       SET status = $2,
           error = $3,
           delivered_at = CASE WHEN $2 = 'delivered' THEN now() ELSE delivered_at END,
           updated_at = now()
       WHERE id = $1 AND status = 'delivering'
       RETURNING message_delivery_id`,
      [input.id, error ? "failed" : "delivered", error === undefined ? null : encodePostgresText(error)]
    );
    const deliveryId = result.rows[0]?.message_delivery_id ?? input.messageDeliveryId;
    if (!deliveryId) return;
    if (error) {
      if (await settleDeliveryByAssignment(client, deliveryId, error)) return;
      await client.query(
        `UPDATE message_deliveries
         SET status = 'failed', completed_at = now(), error = $2, updated_at = now()
         WHERE id = $1 AND status = 'running'`,
        [deliveryId, encodePostgresText(error)]
      );
      await markAssignmentDeliveryTerminal(client, deliveryId, error, "blocked");
      await cancelQueuedDeliveryRuns(client, deliveryId, error);
    } else {
      await client.query(
        `UPDATE message_deliveries
         SET status = 'completed', completed_at = now(), error = NULL, updated_at = now()
         WHERE id = $1 AND status = 'running'`,
        [deliveryId]
      );
      await client.query(
        "UPDATE task_assignments SET active_delivery_id = NULL, updated_at = now() WHERE active_delivery_id = $1",
        [deliveryId]
      );
      await cancelQueuedDeliveryRuns(client, deliveryId, "Delivery completed");
    }
  });
}

async function failPendingAgentTurnInputsInTransaction(
  client: Pick<DbPool, "query">,
  kind: "worker" | "dispatcher",
  runId: string,
  finalStatus: "succeeded" | "failed" | "cancelled",
  options: { requeueQueued?: boolean; requeueCancelled?: boolean } = {}
): Promise<void> {
  const runColumn = kind === "worker" ? "task_run_id" : "dispatcher_run_id";
  if (kind === "dispatcher") {
    // queueIncrementalCoordinationInput attaches inputs to an active run while
    // holding the agent thread lock. Taking that lock here (after the run's
    // terminal status is committed) means no input can still be attaching to
    // this run while its inputs are settled. Deliveries are locked first to
    // keep queueDelivery's delivery-then-thread order.
    const pendingDeliveries = await client.query<{ message_delivery_id: string }>(
      `SELECT DISTINCT message_delivery_id
       FROM agent_turn_inputs
       WHERE dispatcher_run_id = $1 AND status IN ('queued', 'delivering') AND message_delivery_id IS NOT NULL`,
      [runId]
    );
    const pendingDeliveryIds = pendingDeliveries.rows.map((row) => row.message_delivery_id);
    if (pendingDeliveryIds.length > 0) {
      await client.query(
        "SELECT id FROM message_deliveries WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE",
        [pendingDeliveryIds]
      );
    }
    await client.query(
      `SELECT agent_threads.id
       FROM dispatcher_runs
       JOIN agent_threads ON agent_threads.id = dispatcher_runs.agent_thread_id
       WHERE dispatcher_runs.id = $1
       FOR UPDATE OF agent_threads`,
      [runId]
    );
  }
  if (kind === "dispatcher" && options.requeueQueued !== false) {
    // Inputs still 'queued' were never presented to the provider: the run just
    // ended before its monitor picked them up. Hand them to another turn
    // instead of failing a message the recipient never saw. Only inputs that
    // were already 'delivering' have an ambiguous outcome and are failed below.
    const queued = await client.query<{ id: string }>(
      `SELECT id
       FROM agent_turn_inputs
       WHERE dispatcher_run_id = $1 AND status = 'queued' AND message_delivery_id IS NOT NULL
       ORDER BY created_at ASC, id ASC`,
      [runId]
    );
    for (const input of queued.rows) {
      await requeueUnpresentedAgentTurnInput(client, input.id, { requeueCancelled: options.requeueCancelled });
    }
  }
  const result = await client.query<{ message_delivery_id: string | null; previous_status: string }>(
      `UPDATE agent_turn_inputs
       SET status = 'failed',
           error = $2,
           updated_at = now()
       FROM agent_turn_inputs previous
       WHERE previous.id = agent_turn_inputs.id
         AND agent_turn_inputs.${runColumn} = $1 AND agent_turn_inputs.status IN ('queued', 'delivering')
       RETURNING agent_turn_inputs.message_delivery_id, previous.status AS previous_status`,
      [
        runId,
        finalStatus === "cancelled"
          ? "The turn was stopped before this message could be delivered"
          : "The turn finished before this message could be delivered"
      ]
    );
  const deliveryError =
    finalStatus === "cancelled"
      ? "The turn was stopped before this message could be delivered"
      : "The turn finished before this message could be delivered";
  const deliveryIds: string[] = [];
  for (const row of result.rows) {
    if (!row.message_delivery_id) continue;
    if (await settleDeliveryByAssignment(client, row.message_delivery_id, deliveryError, {
      presented: row.previous_status === "delivering"
    })) continue;
    deliveryIds.push(row.message_delivery_id);
  }
  if (deliveryIds.length === 0) return;
  await client.query(
      `UPDATE message_deliveries
       SET status = 'failed', completed_at = now(), error = $2, updated_at = now(),
           failure_notified_at = CASE WHEN $3::boolean THEN now() ELSE failure_notified_at END
       WHERE id = ANY($1::uuid[]) AND status IN ('queued', 'retrying', 'running')`,
      [deliveryIds, deliveryError, finalStatus === "cancelled"]
    );
  for (const deliveryId of deliveryIds) {
    await markAssignmentDeliveryTerminal(client, deliveryId, deliveryError, finalStatus === "cancelled" ? "cancelled" : "blocked");
    await cancelQueuedDeliveryRuns(client, deliveryId, deliveryError);
  }
}

// Moves a never-presented coordination input off a run that has ended, the
// same way queueDelivery routes a new message: onto the agent thread's active
// coordination run when there is one, otherwise into a fresh dispatcher run.
// Returns false when the input cannot be requeued safely (delivery no longer
// pending, thread archived, or ownership moved with no active run to adopt it).
export async function requeueUnpresentedAgentTurnInput(
  client: Pick<DbPool, "query">,
  inputId: string,
  options: { requeueCancelled?: boolean } = {}
): Promise<boolean> {
  const located = await client.query<{ agent_thread_id: string; message_delivery_id: string | null }>(
    "SELECT agent_thread_id, message_delivery_id FROM agent_turn_inputs WHERE id = $1",
    [inputId]
  );
  const agentThreadId = located.rows[0]?.agent_thread_id;
  const deliveryId = located.rows[0]?.message_delivery_id;
  if (!agentThreadId || !deliveryId) return false;
  // Lock order matches queueDelivery: the delivery, then the agent thread,
  // then the input row.
  await client.query("SELECT id FROM message_deliveries WHERE id = $1 FOR UPDATE", [deliveryId]);
  const thread = await client.query<{ ownership_generation: number; provider_thread_id: string | null; task_id: string | null }>(
    `SELECT ownership_generation, provider_thread_id, task_id
     FROM agent_threads
     WHERE id = $1 AND archived_at IS NULL
     FOR UPDATE`,
    [agentThreadId]
  );
  const currentThread = thread.rows[0];
  if (!currentThread) return false;
  const locked = await client.query<{
    message_delivery_id: string;
    assignment_id: string | null;
    message: string;
    source_run_id: string;
    source_generation: number;
    source_status: string;
    delivery_status: string;
  }>(
    `SELECT input.message_delivery_id,
            COALESCE(input.assignment_id, delivery.assignment_id) AS assignment_id,
            input.message,
            source_run.id AS source_run_id,
            source_run.agent_thread_generation AS source_generation,
            source_run.status::text AS source_status,
            delivery.status AS delivery_status
     FROM agent_turn_inputs input
     JOIN dispatcher_runs source_run ON source_run.id = input.dispatcher_run_id
     JOIN message_deliveries delivery ON delivery.id = input.message_delivery_id
     WHERE input.id = $1
       AND input.agent_thread_id = $2
       AND input.message_delivery_id = $3
       AND input.status = 'queued'
       AND source_run.scope = 'coordination'
     FOR UPDATE OF input`,
    [inputId, agentThreadId, deliveryId]
  );
  const input = locked.rows[0];
  if (!input || !["queued", "retrying"].includes(input.delivery_status)) return false;
  if (["queued", "running", "cancel_requested"].includes(input.source_status)) return false;
  // A run cancelled within its own ownership generation was stopped by the
  // user (thread or run Stop), and Stop drops the messages pending on it.
  // Cancellations caused by an ownership change land here with a stale
  // generation and may still move onto the new owner's active run.
  if (
    input.source_status === "cancelled" &&
    input.source_generation === currentThread.ownership_generation &&
    options.requeueCancelled !== true
  ) return false;

  const active = await client.query<{ id: string }>(
    `SELECT id
     FROM dispatcher_runs
     WHERE agent_thread_id = $1
       AND scope = 'coordination'
       AND agent_thread_generation = $2
       AND status IN ('queued', 'running')
       AND id <> $3
     ORDER BY CASE WHEN status = 'running' THEN 0 ELSE 1 END,
              CASE WHEN status = 'running' THEN started_at ELSE queued_at END ASC NULLS LAST,
              id ASC
     LIMIT 1`,
    [agentThreadId, currentThread.ownership_generation, input.source_run_id]
  );
  if (active.rows[0]) {
    await client.query(
      "UPDATE agent_turn_inputs SET dispatcher_run_id = $2, updated_at = now() WHERE id = $1",
      [inputId, active.rows[0].id]
    );
    return true;
  }
  // A fresh run inherits the ended run's workspace, so it is only safe while
  // that run still belongs to the thread's current ownership generation.
  if (input.source_generation !== currentThread.ownership_generation) return false;
  // Without an established provider session a fresh run would need the full
  // coordination prompt (thread, instructions, history), which only the API
  // builds; the stored input is the incremental text.
  if (!currentThread.provider_thread_id) return false;

  const created = await client.query<{ id: string }>(
    `INSERT INTO dispatcher_runs
       (task_id, assignment_id, trigger, scope, agent_thread_id, agent_thread_generation, workspace_key, workspace_mode, workspace_source, message_delivery_id, status, cwd, codex_home,
        codex_thread_id, model, model_options, prompt, skills_snapshot)
     SELECT CASE WHEN $2::uuid IS NULL THEN $3::uuid ELSE (SELECT task_id FROM task_assignments WHERE id = $2::uuid) END,
            $2::uuid, 'message', 'coordination', source_run.agent_thread_id,
            source_run.agent_thread_generation, source_run.workspace_key, source_run.workspace_mode, source_run.workspace_source, $4::uuid, 'queued', source_run.cwd, source_run.codex_home,
            $5, source_run.model, source_run.model_options, $6, source_run.skills_snapshot
     FROM dispatcher_runs source_run
     WHERE source_run.id = $1
     RETURNING id`,
    [
      input.source_run_id,
      input.assignment_id,
      currentThread.task_id,
      input.message_delivery_id,
      currentThread.provider_thread_id,
      input.message
    ]
  );
  if (!created.rows[0]) return false;
  // The new run carries the message as its own prompt, so the input row is
  // gone rather than terminal: a later supersede may need to re-add it.
  await client.query("DELETE FROM agent_turn_inputs WHERE id = $1", [inputId]);
  return true;
}

// A delivery held by a usage limit retries this soon when another Claude
// account can take it.
const FALLBACK_ACCOUNT_RETRY_MS = 5_000;

// Queue the same message again on the same agent thread and provider
// session, gated by available_at until the provider's usage limit resets. A
// presented message is re-sent with a note so the agent checks what it did.
// Inputs the stopped turn had begun presenting move to the new run.
async function deferDeliveryForUsageLimit(
  client: Pick<DbPool, "query">,
  runId: string,
  deliveryId: string,
  error: string,
  retryAt: Date,
  presented: boolean,
  providerThreadId: string | null,
  waitNote: string
): Promise<boolean> {
  const prompt = await runPrompt(client, runId);
  const retry = await client.query<{ id: string }>(
    `INSERT INTO dispatcher_runs
       (task_id, assignment_id, trigger, scope, agent_thread_id, agent_thread_generation, workspace_key, workspace_mode, workspace_source, message_delivery_id, status, cwd, codex_home,
        codex_thread_id, model, model_options, prompt, skills_snapshot)
     SELECT source_run.task_id, source_run.assignment_id, 'usage_limit', source_run.scope, source_run.agent_thread_id,
            source_run.agent_thread_generation, source_run.workspace_key, source_run.workspace_mode, source_run.workspace_source, source_run.message_delivery_id, 'queued', source_run.cwd, source_run.codex_home,
            COALESCE($3, source_run.codex_thread_id), source_run.model, source_run.model_options,
            $4, source_run.skills_snapshot
     FROM dispatcher_runs source_run
     WHERE source_run.id = $1
       AND source_run.message_delivery_id = $2
       AND NOT EXISTS (
         SELECT 1
         FROM dispatcher_runs overlapping_run
         WHERE overlapping_run.message_delivery_id = $2
           AND overlapping_run.id <> source_run.id
           AND overlapping_run.status IN ('queued', 'running', 'cancel_requested')
       )
     RETURNING id`,
    [runId, deliveryId, providerThreadId, presented ? withUsageLimitPreamble(prompt) : prompt]
  );
  const newRunId = retry.rows[0]?.id;
  if (!newRunId) return false;
  await client.query(
    `UPDATE message_deliveries
     SET status = 'retrying', available_at = $2, limit_wait_count = limit_wait_count + 1,
         -- The claim counted this attempt; a limit hold must not spend the
         -- ordinary retry budget for later transient failures.
         attempt_count = GREATEST(attempt_count - 1, 0),
         error = $3, updated_at = now()
     WHERE id = $1 AND status = 'running'`,
    [deliveryId, retryAt, encodePostgresText(`${waitNote}${error ? ` Original error: ${error}` : ""}`)]
  );
  const inputs = await client.query<{ id: string; message_delivery_id: string; message: string }>(
    `SELECT input.id, input.message_delivery_id, input.message
     FROM agent_turn_inputs input
     JOIN message_deliveries delivery ON delivery.id = input.message_delivery_id
     WHERE input.dispatcher_run_id = $1
       AND input.status = 'delivering'
       AND delivery.status = 'running'
     FOR UPDATE OF input, delivery`,
    [runId]
  );
  for (const input of inputs.rows) {
    await client.query(
      `UPDATE message_deliveries SET status = 'retrying', available_at = $2, error = $3, updated_at = now() WHERE id = $1`,
      [input.message_delivery_id, retryAt, encodePostgresText(waitNote)]
    );
    await client.query(
      `UPDATE agent_turn_inputs
       SET status = 'queued', dispatcher_run_id = $2, message = $3, error = NULL, updated_at = now()
       WHERE id = $1`,
      [input.id, newRunId, withUsageLimitPreamble(input.message)]
    );
  }
  return true;
}

// Crash recovery for a coordination run that was presented to the recipient
// and then interrupted by a runner stop. Today's alternative is failing the
// delivery and blocking its assignment, which silently drops the work. Instead
// the same delivery is queued again on a fresh run in the same provider
// session, with a note that the previous turn was interrupted, up to the
// task's assignment attempt limit (3 by default). Messages that had been
// injected into the interrupted turn are moved onto the fresh run the same
// way. Returns false when it cannot redeliver safely; the caller then fails
// the delivery as before (and the sender gets a delivery.failed notice).
export async function redeliverInterruptedRun(
  client: Pick<DbPool, "query">,
  runId: string,
  deliveryId: string,
  error: string
): Promise<boolean> {
  const result = await client.query<{
    status: string;
    presented_at: Date | null;
    launch_attempted_at: Date | null;
    interrupted_count: number;
    max_attempts: number;
    agent_thread_id: string | null;
    agent_thread_generation: number;
    ownership_generation: number | null;
    provider_thread_id: string | null;
  }>(
    `SELECT delivery.status,
            delivery.presented_at,
            source_run.launch_attempted_at,
            delivery.interrupted_count,
            COALESCE(NULLIF(tasks.orchestration_policy->>'maxAssignmentAttempts', '')::integer, 3) AS max_attempts,
            source_run.agent_thread_id,
            source_run.agent_thread_generation,
            agent_threads.ownership_generation,
            agent_threads.provider_thread_id
     FROM message_deliveries delivery
     JOIN dispatcher_runs source_run
       ON source_run.id = $2 AND source_run.message_delivery_id = delivery.id
     LEFT JOIN agent_threads ON agent_threads.id = source_run.agent_thread_id AND agent_threads.archived_at IS NULL
     LEFT JOIN tasks ON tasks.id = source_run.task_id
     WHERE delivery.id = $1
     FOR UPDATE OF delivery`,
    [deliveryId, runId]
  );
  const delivery = result.rows[0];
  if (!delivery || !["queued", "retrying", "running"].includes(delivery.status)) return false;
  // Only a turn that may have shown the message was "interrupted while
  // handling" it; a never-launched one belongs to the plain retry path and
  // its attempt cap.
  if (!delivery.presented_at && !delivery.launch_attempted_at) return false;
  if (delivery.interrupted_count >= Math.max(1, Number(delivery.max_attempts) || 3)) return false;
  // The fresh run inherits the interrupted run's workspace and session, so
  // the agent thread must still be live and owned by the same generation.
  if (!delivery.agent_thread_id || delivery.ownership_generation === null) return false;
  if (delivery.agent_thread_generation !== delivery.ownership_generation) return false;
  const retry = await client.query<{ id: string }>(
    `INSERT INTO dispatcher_runs
       (task_id, assignment_id, trigger, scope, agent_thread_id, agent_thread_generation, workspace_key, workspace_mode, workspace_source, message_delivery_id, status, cwd, codex_home,
        codex_thread_id, model, model_options, prompt, skills_snapshot)
     SELECT source_run.task_id, source_run.assignment_id, 'redelivery', source_run.scope, source_run.agent_thread_id,
            source_run.agent_thread_generation, source_run.workspace_key, source_run.workspace_mode, source_run.workspace_source, source_run.message_delivery_id, 'queued', source_run.cwd, source_run.codex_home,
            COALESCE($3, source_run.codex_thread_id), source_run.model, source_run.model_options,
            $4, source_run.skills_snapshot
     FROM dispatcher_runs source_run
     WHERE source_run.id = $1
       AND source_run.message_delivery_id = $2
       AND NOT EXISTS (
         SELECT 1
         FROM dispatcher_runs overlapping_run
         WHERE overlapping_run.message_delivery_id = $2
           AND overlapping_run.id <> source_run.id
           AND overlapping_run.status IN ('queued', 'running', 'cancel_requested')
       )
     RETURNING id`,
    [runId, deliveryId, delivery.provider_thread_id, withInterruptedPreamble(await runPrompt(client, runId))]
  );
  const newRunId = retry.rows[0]?.id;
  if (!newRunId) return false;
  await client.query(
    `UPDATE message_deliveries
     SET status = 'retrying', available_at = now(), interrupted_count = interrupted_count + 1,
         error = $2, updated_at = now()
     WHERE id = $1`,
    [deliveryId, encodePostgresText(error)]
  );
  await redeliverInterruptedInputs(client, runId, newRunId, error);
  return true;
}

async function runPrompt(client: Pick<DbPool, "query">, runId: string): Promise<string> {
  const result = await client.query<{ prompt: string }>("SELECT prompt FROM dispatcher_runs WHERE id = $1", [runId]);
  return result.rows[0]?.prompt ?? "";
}

// Inputs the interrupted turn had already presented ('delivering') get the
// same treatment as its main delivery. Inputs still 'queued' were never seen
// and are moved by failPendingAgentTurnInputsInTransaction's requeue.
async function redeliverInterruptedInputs(
  client: Pick<DbPool, "query">,
  sourceRunId: string,
  newRunId: string,
  error: string
): Promise<void> {
  const presented = await client.query<{ id: string; message_delivery_id: string; message: string }>(
    `SELECT input.id, input.message_delivery_id, input.message
     FROM agent_turn_inputs input
     JOIN message_deliveries delivery ON delivery.id = input.message_delivery_id
     LEFT JOIN task_assignments ON task_assignments.id = delivery.assignment_id
     LEFT JOIN tasks ON tasks.id = task_assignments.task_id
     WHERE input.dispatcher_run_id = $1
       AND input.status = 'delivering'
       AND delivery.status = 'running'
       AND delivery.interrupted_count < COALESCE(NULLIF(tasks.orchestration_policy->>'maxAssignmentAttempts', '')::integer, 3)
     ORDER BY delivery.seq ASC NULLS LAST, input.created_at ASC
     FOR UPDATE OF input, delivery`,
    [sourceRunId]
  );
  for (const input of presented.rows) {
    await client.query(
      `UPDATE message_deliveries
       SET status = 'retrying', available_at = now(), interrupted_count = interrupted_count + 1,
           error = $2, updated_at = now()
       WHERE id = $1`,
      [input.message_delivery_id, encodePostgresText(error)]
    );
    await client.query(
      `UPDATE agent_turn_inputs
       SET status = 'queued', dispatcher_run_id = $2, message = $3, error = NULL, updated_at = now()
       WHERE id = $1`,
      [input.id, newRunId, withInterruptedPreamble(input.message)]
    );
  }
}

// Crash recovery for a coordination run that stopped before it ever sent its
// prompt (no launch attempt, nothing presented): queue a retry run instead of
// failing a message the recipient never saw.
async function requeueUnpresentedRunDelivery(
  client: Pick<DbPool, "query">,
  runId: string,
  deliveryId: string,
  error: string
): Promise<boolean> {
  const result = await client.query<{
    status: string;
    attempt_count: number;
    presented_at: Date | null;
    agent_thread_id: string | null;
    agent_thread_generation: number;
    ownership_generation: number | null;
    launch_attempted_at: Date | null;
  }>(
    `SELECT delivery.status,
            delivery.attempt_count,
            delivery.presented_at,
            source_run.launch_attempted_at,
            source_run.agent_thread_id,
            source_run.agent_thread_generation,
            agent_threads.ownership_generation
     FROM message_deliveries delivery
     JOIN dispatcher_runs source_run
       ON source_run.id = $2 AND source_run.message_delivery_id = delivery.id
     LEFT JOIN agent_threads ON agent_threads.id = source_run.agent_thread_id AND agent_threads.archived_at IS NULL
     WHERE delivery.id = $1
     FOR UPDATE OF delivery`,
    [deliveryId, runId]
  );
  const delivery = result.rows[0];
  if (!delivery || delivery.presented_at || delivery.launch_attempted_at) return false;
  if (!["queued", "retrying", "running"].includes(delivery.status) || delivery.attempt_count >= 3) return false;
  if (delivery.agent_thread_id && delivery.agent_thread_generation !== delivery.ownership_generation) return false;
  const retry = await client.query<{ id: string }>(
    `INSERT INTO dispatcher_runs
       (task_id, assignment_id, trigger, scope, agent_thread_id, agent_thread_generation, workspace_key, workspace_mode, workspace_source, message_delivery_id, status, cwd, codex_home,
        codex_thread_id, model, model_options, prompt, skills_snapshot)
     SELECT source_run.task_id, source_run.assignment_id, 'retry', source_run.scope, source_run.agent_thread_id,
            source_run.agent_thread_generation, source_run.workspace_key, source_run.workspace_mode, source_run.workspace_source, source_run.message_delivery_id, 'queued', source_run.cwd, source_run.codex_home,
            source_run.codex_thread_id, source_run.model, source_run.model_options,
            source_run.prompt, source_run.skills_snapshot
     FROM dispatcher_runs source_run
     WHERE source_run.id = $1
       AND source_run.message_delivery_id = $2
       AND NOT EXISTS (
         SELECT 1
         FROM dispatcher_runs overlapping_run
         WHERE overlapping_run.message_delivery_id = $2
           AND overlapping_run.id <> source_run.id
           AND overlapping_run.status IN ('queued', 'running', 'cancel_requested')
       )
     RETURNING id`,
    [runId, deliveryId]
  );
  if (!retry.rows[0]) return false;
  await client.query(
    `UPDATE message_deliveries
     SET status = 'retrying', available_at = now(), error = $2, updated_at = now()
     WHERE id = $1`,
    [deliveryId, error]
  );
  return true;
}

async function failPendingAgentTurnInputs(
  pool: DbPool,
  kind: "worker" | "dispatcher",
  runId: string,
  finalStatus: "succeeded" | "failed" | "cancelled"
): Promise<void> {
  await withTransaction(pool, async (client) => {
    await failPendingAgentTurnInputsInTransaction(client, kind, runId, finalStatus);
  });
}

export async function getDispatcherAgent(pool: Queryable): Promise<{
  id: string;
  model: string;
  model_options: unknown;
  provider_instance_id: string | null;
  instructions: string;
}> {
  const result = await pool.query<{ id: string; model: string; model_options: unknown; provider_instance_id: string | null; instructions: string }>(
    `SELECT id, model, model_options, provider_instance_id, instructions
     FROM agents
     WHERE kind = 'dispatcher' AND enabled = true
     ORDER BY created_at ASC
     LIMIT 1`
  );
  return mustRow(result.rows[0]);
}

type Queryable = Pick<DbPool, "query">;

async function resolveAgentSkills(
  pool: Queryable,
  agentId: string,
  promptSkillNames: string[] = []
): Promise<CodexSkillSnapshot[]> {
  const result = await pool.query<{
    id: string;
    name: string;
    description: string;
    instructions: string;
    files: unknown;
    source: string;
  }>(
    `SELECT skills.id,
            skills.name,
            skills.description,
            skills.instructions,
            skills.files,
            selected.source
     FROM skills
     JOIN (
       SELECT id AS skill_id, 'default'::text AS source FROM skills WHERE default_for_agents = true
       UNION ALL SELECT skill_id, 'agent' FROM agent_skills WHERE agent_id = $1
       UNION ALL
         SELECT skills.id, 'instruction'
         FROM skills
         JOIN agents ON agents.id = $1
         WHERE position('@skill(' || skills.name || ')' in agents.instructions) > 0
       UNION ALL SELECT id, 'prompt' FROM skills WHERE name = ANY($2::text[])
     ) selected ON selected.skill_id = skills.id
     WHERE skills.enabled = true
     ORDER BY skills.name ASC`
    , [agentId, promptSkillNames]
  );
  const byId = new Map<string, CodexSkillSnapshot>();
  for (const row of result.rows) {
    const existing = byId.get(row.id);
    if (existing) {
      if (!existing.sources.includes(row.source)) existing.sources.push(row.source);
      continue;
    }
    byId.set(row.id, {
      id: row.id,
      name: row.name,
      description: row.description,
      instructions: row.instructions,
      files: normalizeSkillFiles(row.files),
      sources: [row.source]
    });
  }
  return [...byId.values()];
}

function normalizeSkillFiles(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const files: Record<string, string> = {};
  for (const [path, content] of Object.entries(value as Record<string, unknown>)) {
    if (typeof content === "string") files[path] = content;
  }
  return files;
}

async function getDispatcherContext(pool: DbPool): Promise<{
  tasks: Array<Record<string, unknown>>;
  agents: Array<Record<string, unknown>>;
  projects: Array<Record<string, unknown>>;
}> {
  const tasks = await pool.query(
    `SELECT tasks.id,
            tasks.number,
            tasks.title,
            tasks.body,
            tasks.status,
            tasks.project_id,
            tasks.work_scope,
            tasks.work_key,
            tasks.parent_task_id,
            parent.number AS parent_task_number,
            tasks.orchestration_policy,
            (SELECT count(*)::int FROM task_assignments assignment
               WHERE assignment.task_id = tasks.id AND assignment.status IN ('queued', 'running')) AS active_assignment_count,
            (SELECT count(*)::int FROM tasks child
               WHERE child.parent_task_id = tasks.id AND child.status NOT IN ('completed', 'blocked', 'cancelled')) AS active_child_count,
            COALESCE((SELECT json_agg(json_build_object(
              'number', assignment.number,
              'key', assignment.assignment_key,
              'status', assignment.status,
              'attempt_count', assignment.attempt_count,
              'assigned_agent_name', assigned.name
            ) ORDER BY assignment.number)
              FROM task_assignments assignment
              JOIN agents assigned ON assigned.id = assignment.assigned_agent_id
              WHERE assignment.task_id = tasks.id), '[]'::json) AS assignments,
            projects.name AS project_name,
            CASE WHEN agents.kind = 'dispatcher' THEN 'Auto-route' ELSE agents.name END AS agent_name,
            agents.kind AS agent_kind,
            latest.status AS latest_worker_status,
            latest.id AS latest_worker_run_id
     FROM tasks
     LEFT JOIN projects ON projects.id = tasks.project_id
     LEFT JOIN tasks parent ON parent.id = tasks.parent_task_id
     JOIN agents ON agents.id = tasks.agent_id
     LEFT JOIN LATERAL (
       SELECT id, status
       FROM task_runs
       WHERE task_runs.task_id = tasks.id AND task_runs.run_kind = 'worker'
       ORDER BY created_at DESC
       LIMIT 1
     ) latest ON true
     WHERE latest.status IN ('queued', 'running', 'cancel_requested', 'failed')
        OR tasks.status IN ('needs_attention', 'blocked')
        OR (
          tasks.status = 'open'
          AND COALESCE(latest.status::text, '') NOT IN ('queued', 'running', 'cancel_requested', 'succeeded')
        )
     ORDER BY tasks.created_at ASC`
  );
  const agents = await pool.query(
    `SELECT id, kind, name, description, model, enabled
     FROM agents
     WHERE enabled = true
     ORDER BY kind ASC, created_at ASC`
  );
  const projects = await pool.query(
    `SELECT id, name, source, local_path, workspace_mode, default_branch
     FROM projects
     WHERE active = true
     ORDER BY created_at ASC`
  );
  return { tasks: tasks.rows, agents: agents.rows, projects: projects.rows };
}

async function readSecret(pool: DbPool, name: string): Promise<string | undefined> {
  const snapshot = await readSecretSnapshot(pool, name);
  return snapshot?.value;
}

async function readSecretSnapshot(
  pool: DbPool,
  name: string
): Promise<{ value: string; encryptedValue: string } | undefined> {
  const result = await pool.query<{ encrypted_value: string }>(
    "SELECT encrypted_value FROM secrets WHERE name = $1",
    [name]
  );
  const row = result.rows[0];
  return row
    ? {
        value: decryptSecret(row.encrypted_value, env.secretKey),
        encryptedValue: row.encrypted_value
      }
    : undefined;
}

async function readAgentAccessibleSecrets(pool: DbPool): Promise<string[]> {
  const result = await pool.query<{ encrypted_value: string }>(
    "SELECT encrypted_value FROM secrets WHERE agent_accessible = true"
  );
  return result.rows.map((row) => decryptSecret(row.encrypted_value, env.secretKey));
}

async function readSecretById(pool: DbPool, id: string): Promise<string> {
  const result = await pool.query<{ encrypted_value: string }>(
    "SELECT encrypted_value FROM secrets WHERE id = $1",
    [id]
  );
  return decryptSecret(mustRow(result.rows[0]).encrypted_value, env.secretKey);
}

async function git(args: string[], cwd?: string): Promise<{ stdout: string; stderr: string }> {
  return runGitCommand(args, cwd, { managedRoot: env.managedRoot });
}

async function defaultBranch(cwd: string): Promise<string> {
  const result = await git(["symbolic-ref", "refs/remotes/origin/HEAD"], cwd);
  return result.stdout.trim().split("/").pop() || "main";
}

function mustRow<T>(row: T | undefined): T {
  if (!row) throw new Error("Expected database row was not found");
  return row;
}

function harnessDriver(value: string | null | undefined): ProviderDriver {
  return value === "cursor" || value === "opencode" || value === "devin" || value === "claude" ? value : "codex";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function positiveNumber(value: string | undefined, fallback: number, maximum = Number.MAX_SAFE_INTEGER): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, maximum) : fallback;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
