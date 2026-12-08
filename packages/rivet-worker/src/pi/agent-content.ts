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
    const list = skills.map(([name]) => `- ${name}: ${root}/skills/${name}/SKILL.md`);
    parts.push(`Read the matching template skill before using it.\n${list.join("\n")}`);
  }
  return parts.join("\n\n");
}
