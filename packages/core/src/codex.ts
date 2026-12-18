import type { CodexPromptOptions, DispatcherPromptOptions } from "./types.js";

export function buildCodexAppServerArgs(): string[] {
  return ["app-server", "--listen", "stdio://"];
}

export function buildCodexConfigToml(model?: string | null): string {
  return [
    'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"',
    'cli_auth_credentials_store = "file"',
    isExplicitModel(model) ? `model = ${JSON.stringify(model)}` : undefined,
    "",
    "[history]",
    'persistence = "save-all"',
    "",
    "[sandbox_workspace_write]",
    "network_access = true",
    ""
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

function isExplicitModel(model: string | null | undefined): model is string {
  return Boolean(model && !["default", "auto", "codex-default"].includes(model.trim().toLowerCase()));
}

export function buildCodexPrompt(options: CodexPromptOptions): string {
  const lines = [
    "# Agent Instructions",
    `You are running as agent: ${options.agentName}.`,
    "Treat the following instructions as the controlling system prompt for this task.",
    options.agentInstructions.trim(),
    ...skillPromptSection(options.skills),
    "",
    "# Execution Context",
    `Project path: ${options.projectPath}`,
    options.branch ? `Git branch: ${options.branch}` : undefined,
    options.previousContext ? `Previous context: ${options.previousContext}` : undefined,
    "",
    "# Available Aisevak Tools",
    "Use the `aisevak` CLI that is already on PATH.",
    "- `aisevak credential list` lists admin-provided credentials available to this run.",
    "- `aisevak credential get <name>` fetches one credential only when it is needed.",
    "- `aisevak credential add <name> --value-stdin` stores a newly obtained credential for future runs.",
    "",
    "# Task",
    `Title: ${options.taskTitle}`,
    options.taskBody?.trim() ? options.taskBody.trim() : "No additional body was provided.",
    "",
    "Work autonomously. Make the required code changes, run appropriate checks, and summarize what changed."
  ];

  return lines.filter((line): line is string => line !== undefined).join("\n");
}

export function buildDispatcherPrompt(options: DispatcherPromptOptions): string {
  const lines = [
    "# Dispatcher Instructions",
    "You are Aisevak's Dispatcher agent. Your job is to turn task-board state into the next useful worker runs.",
    "Treat the following instructions as the controlling system prompt for this dispatcher session.",
    options.dispatcherInstructions.trim(),
    ...skillPromptSection(options.skills),
    "",
    "# Available Board Tools",
    "Use the `aisevak` CLI that is already on PATH. Do not write directly to the database.",
    "- `aisevak task show TASK-123` prints one task's fields, assignments and the start of its body.",
    "- `aisevak content TASK-123 [--cursor C]` prints a task's body a page at a time; repeat with `nextCursor` until it is null.",
    "- `aisevak task assign TASK-123 --agent \"Builder\" --run` assigns a worker and queues that worker run.",
    "- `aisevak task attention TASK-123 \"reason\"` moves a task to Needs attention with a comment.",
    "- `aisevak task comment TASK-123 \"note\"` leaves a task comment.",
    "- `aisevak task complete TASK-123 --summary \"summary\"` marks a task completed with a comment.",
    "- `aisevak task create --title \"...\" --body \"...\" --status needs_attention` creates follow-up work.",
    "- `aisevak credential list` lists admin-provided credentials available to this run.",
    "- `aisevak credential get <name>` fetches one credential only when it is needed.",
    "- `aisevak credential add <name> --value-stdin` stores a newly obtained credential for future runs.",
    "",
    "# Routing Rules",
    "Only route tasks to enabled worker agents. Do not route tasks to Dispatcher.",
    "Prefer one clear worker run per task. If a task is ambiguous, move it to Needs attention with a precise reason.",
    "If you can fully answer a task without a worker run, comment with the answer and complete it.",
    "If a task already has an active worker run, leave it alone.",
    options.targetTaskNumber
      ? `This is a user-requested single-task dispatch. Focus on TASK-${options.targetTaskNumber}.`
      : "This is a heartbeat dispatch. Review Todo and Needs attention tasks.",
    ...(options.targetTaskNumber && options.targetTaskBody?.trim()
      ? ["", `# TASK-${options.targetTaskNumber} Body`, options.targetTaskBody.trim()]
      : []),
    "",
    "# Current Tasks",
    "One line per task: number, [status], title, agent, then project, parent, children, assignments and latest worker run when set, and the start of its body. Read a task with `aisevak task show` and `aisevak content` before acting on it.",
    formatDispatcherTasks(options.tasks),
    "",
    "# Available Agents JSON",
    options.agentsJson,
    "",
    "# Projects JSON",
    options.projectsJson,
    "",
    "Inspect the repository only when that helps routing. Finish by summarizing which task-board actions you took."
  ];

  return lines.filter((line): line is string => line !== undefined).join("\n");
}

const TASK_PREVIEW_CHARS = 160;

// The dispatcher sees every actionable task on each heartbeat, so the board
// goes in as one line per task; `aisevak task show` has the rest.
export function formatDispatcherTasks(tasks: Array<Record<string, unknown>>): string {
  if (tasks.length === 0) return "No tasks.";
  return tasks.map(formatDispatcherTask).join("\n");
}

function formatDispatcherTask(task: Record<string, unknown>): string {
  const text = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");
  const count = (value: unknown) => Number(value ?? 0);
  const assignments = Array.isArray(task.assignments) ? (task.assignments as Array<Record<string, unknown>>) : [];
  const assignmentStates = [...new Set(assignments.map((assignment) => text(assignment.status)).filter(Boolean))];
  const parts = [
    `TASK-${task.number} [${text(task.status)}] ${JSON.stringify(text(task.title))}`,
    `agent=${text(task.agent_name) || "none"}`,
    text(task.project_name) && `project=${text(task.project_name)}`,
    task.parent_task_number != null && `parent=TASK-${task.parent_task_number}`,
    count(task.active_child_count) > 0 && `children=${count(task.active_child_count)}`,
    assignments.length > 0 &&
      `assignments=${assignments.length} (${count(task.active_assignment_count)} active; ${assignmentStates.join(", ")})`,
    text(task.latest_worker_status) && `latest=${text(task.latest_worker_status)}`
  ];
  const body = text(task.body);
  const chars = Array.from(body);
  const preview = chars.length > TASK_PREVIEW_CHARS ? `${chars.slice(0, TASK_PREVIEW_CHARS).join("")}…` : body;
  return [...parts.filter(Boolean), preview && `— ${preview}`].filter(Boolean).join(" ");
}

function skillPromptSection(skills: CodexPromptOptions["skills"]): string[] {
  const activeSkills = (skills ?? []).filter((skill) => skill.name.trim() && skill.description.trim());
  if (activeSkills.length === 0) return [];
  return [
    "",
    "# Available Skills",
    "Use a skill when its description matches the work. Each skill's instructions are in `$AISEVAK_SKILLS_DIR/<name>/SKILL.md`.",
    ...activeSkills.map((skill) => `- ${skill.name}: ${skill.description}`)
  ];
}

export function redactSecrets(text: string, secrets: Array<string | null | undefined>): string {
  let redacted = text;
  for (const secret of secrets) {
    if (!secret || secret.length < 6) continue;
    redacted = redacted.split(secret).join("[REDACTED]");
  }
  return redacted;
}
