import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { WorkloadNameSchema } from "@pstdio/pocketcoder-contracts";
import { z } from "zod";
import type { WorkspaceSandbox } from "../sandbox/agentos-sandbox";

export async function installAgentContent(workspace: WorkspaceSandbox, cwd: string, instructions?: string) {
  const content = workspace.agentContent;
  if (!content) return instructions;
  const { sandbox } = workspace;
  const parts = instructions ? [instructions] : [];
  const root = ".pocketcoder";
  await sandbox.mkdir(`${cwd}/${root}`);
  if (content.instructions) {
    await sandbox.writeFile(`${cwd}/${root}/AGENTS.md`, content.instructions.text);
    parts.push(content.instructions.text);
  }
  const skills = Object.entries(content.skills ?? {});
  for (const [name, file] of skills) {
    const directory = `${cwd}/${root}/skills/${name}`;
    await sandbox.mkdir(directory);
    await sandbox.writeFile(`${directory}/SKILL.md`, file.text);
  }
  if (skills.length) {
    const list = skills.map(([name]) => `- ${name}`);
    parts.push(`Call read_template_skill with the matching name before using a template skill.\n${list.join("\n")}`);
  }
  return parts.join("\n\n");
}

const SkillInput = z.strictObject({ name: WorkloadNameSchema });

export function templateSkills(skills: Readonly<Record<string, { text: string }>>) {
  return defineExtension({
    name: "pocketcoder-template-skills",
    tools: [
      defineTool({
        name: "read_template_skill",
        description: "Read a pinned skill from the template by name.",
        parameters: z.toJSONSchema(SkillInput),
        async execute(args) {
          const { name } = SkillInput.parse(args);
          const skill = Object.hasOwn(skills, name) ? skills[name] : undefined;
          if (!skill) throw new Error("Unknown template skill");
          return { output: [{ type: "text", text: skill.text }] };
        },
      }),
    ],
  });
}
