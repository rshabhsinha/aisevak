import { describe, expect, it } from "vitest";
import {
  buildCodexAppServerArgs,
  buildCodexConfigToml,
  buildCodexPrompt,
  buildDispatcherPrompt,
  formatDispatcherTasks,
  redactSecrets
} from "./codex.js";

describe("codex helpers", () => {
  it("builds app-server stdio args", () => {
    expect(buildCodexAppServerArgs()).toEqual(["app-server", "--listen", "stdio://"]);
  });

  it("writes the no-approval danger config", () => {
    const config = buildCodexConfigToml("gpt-5.5");
    expect(config).toContain('approval_policy = "never"');
    expect(config).toContain('sandbox_mode = "danger-full-access"');
    expect(config).toContain('cli_auth_credentials_store = "file"');
    expect(config).toContain('persistence = "save-all"');
  });

  it("prepends agent instructions to task prompt", () => {
    const prompt = buildCodexPrompt({
      agentName: "Fixer",
      agentInstructions: "Be direct.",
      taskTitle: "Fix bug",
      taskBody: "The test fails.",
      projectPath: "/repo",
      branch: "agent/1-fix-bug"
    });
    expect(prompt).toContain("Treat the following instructions as the controlling system prompt");
    expect(prompt).toContain("Be direct.");
    expect(prompt).toContain("Git branch: agent/1-fix-bug");
  });

  it("lists installed skills in task prompts", () => {
    const prompt = buildCodexPrompt({
      agentName: "Fixer",
      agentInstructions: "Be direct.",
      taskTitle: "Fix bug",
      projectPath: "/repo",
      skills: [{ name: "regression-tests", description: "Use when adding regression coverage." }]
    });
    expect(prompt).toContain("# Available Skills");
    expect(prompt).toContain("- regression-tests: Use when adding regression coverage.");
    expect(prompt).toContain("$AISEVAK_SKILLS_DIR/<name>/SKILL.md");
  });

  it("mentions on-demand credential tools in task prompts", () => {
    const prompt = buildCodexPrompt({
      agentName: "Fixer",
      agentInstructions: "Be direct.",
      taskTitle: "Call a service",
      projectPath: "/repo"
    });
    expect(prompt).toContain("aisevak credential list");
    expect(prompt).toContain("aisevak credential get <name>");
    expect(prompt).toContain("aisevak credential add <name> --value-stdin");
  });

  it("tells dispatchers how to complete answer-only tasks", () => {
    const prompt = buildDispatcherPrompt({
      dispatcherInstructions: "Route the board.",
      tasks: [],
      agentsJson: "[]",
      projectsJson: "[]"
    });
    expect(prompt).toContain("aisevak task complete TASK-123");
    expect(prompt).toContain("If you can fully answer a task without a worker run");
  });

  it("lists the board as one line per task with a body preview", () => {
    const prompt = buildDispatcherPrompt({
      dispatcherInstructions: "Route the board.",
      tasks: [
        {
          number: 12,
          title: "Check the \"deploy\"",
          status: "needs_attention",
          agent_name: "Builder",
          project_name: "desktop",
          parent_task_number: 3,
          active_child_count: 0,
          active_assignment_count: 1,
          assignments: [{ status: "running" }, { status: "completed" }],
          latest_worker_status: "failed",
          body: `First line\n\n${"x".repeat(400)}`
        },
        { number: 13, title: "Quiet", status: "open", agent_name: "Auto-route", body: "" }
      ],
      agentsJson: "[]",
      projectsJson: "[]"
    });
    expect(prompt).toContain(
      'TASK-12 [needs_attention] "Check the \\"deploy\\"" agent=Builder project=desktop parent=TASK-3 ' +
        "assignments=2 (1 active; running, completed) latest=failed — First line xxx"
    );
    expect(prompt).toContain('TASK-13 [open] "Quiet" agent=Auto-route\n');
    expect(prompt).not.toContain("x".repeat(200));
    expect(prompt).toContain("aisevak task show TASK-123");
    expect(prompt).toContain("aisevak content TASK-123");
    expect(prompt).not.toContain("aisevak context");
  });

  it("cuts a preview between characters, never inside an emoji", () => {
    const line = formatDispatcherTasks([{ number: 1, title: "t", status: "open", body: `${"a".repeat(159)}😀😀` }]);
    expect(line.endsWith(`${"a".repeat(159)}😀…`)).toBe(true);
  });

  it("gives a single-task dispatch the target's full body", () => {
    const body = `Full ${"y".repeat(300)}`;
    const prompt = buildDispatcherPrompt({
      dispatcherInstructions: "Route the board.",
      targetTaskNumber: 7,
      targetTaskBody: body,
      tasks: [{ number: 7, title: "Target", status: "open", body }],
      agentsJson: "[]",
      projectsJson: "[]"
    });
    expect(prompt).toContain(`# TASK-7 Body\n${body}`);
  });

  it("says when the board is empty", () => {
    expect(formatDispatcherTasks([])).toBe("No tasks.");
  });

  it("redacts configured secrets", () => {
    expect(redactSecrets("token abcdefghi here", ["abcdefghi"])).toBe("token [REDACTED] here");
  });
});
