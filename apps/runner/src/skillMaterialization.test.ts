import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadPlatformSkills } from "@aisevak/core";
import { materializedSkillsRoot, materializeSkills } from "./index.js";

const cleanup: string[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("skill materialization", () => {
  it("uses an isolated skill view under the thread's Codex home", () => {
    expect(materializedSkillsRoot("/srv/aisevak/codex-homes/thread-1"))
      .toBe("/srv/aisevak/codex-homes/thread-1/.agents/skills");
  });

  it("materializes an installed Aisevak CLI skill into an isolated Codex home", async () => {
    const codexHome = await mkdtemp(join(tmpdir(), "aisevak-skill-home-"));
    cleanup.push(codexHome);
    const [skill] = await loadPlatformSkills();
    if (!skill) throw new Error("Expected installed Aisevak CLI skill");

    await materializeSkills(codexHome, [{
      id: "installed-aisevak-cli",
      name: skill.name,
      description: skill.description,
      instructions: skill.instructions,
      files: skill.files,
      sources: ["default"]
    }]);

    // Codex reads .agents/skills; Claude Code reads .claude/skills.
    for (const root of [join(codexHome, ".agents", "skills", "aisevak-cli"), join(codexHome, ".claude", "skills", "aisevak-cli")]) {
      expect(await readFile(join(root, "SKILL.md"), "utf8")).toContain("# Aisevak CLI");
      expect(await readFile(join(root, "references", "commands.md"), "utf8")).toContain("aisevak tasks create");
      expect(await readFile(join(root, "agents", "openai.yaml"), "utf8")).toContain("$aisevak-cli");
    }
  });
});
