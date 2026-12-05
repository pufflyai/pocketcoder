// Prompts that drive Pi's edit and shell tools, for checks of an agent attached to a dev machine.
// Each returns the next tool call, or the final answer once the call's result came back.

const EDIT_PROMPT = /^Replace "(.+)" with "(.+)" in (\S+)\.$/s;
const RUN_PROMPT = /^Run `(.+)`\.$/s;

export const editPrompt = (path: string, from: string, to: string) => `Replace "${from}" with "${to}" in ${path}.`;
export const runPrompt = (command: string) => `Run \`${command}\`.`;

type Next = { call: { name: string; args: Record<string, unknown> } } | { content: string };

// results are this turn's tool results, oldest first.
export function toolPromptReply(asked: string, results: string[]): Next | undefined {
  const edit = EDIT_PROMPT.exec(asked);
  if (edit) {
    const [, oldText, newText, path] = edit;
    if (results.length === 0) return { call: { name: "edit", args: { path, edits: [{ oldText, newText }] } } };
    return { content: `Edited: ${results[0]}` };
  }
  const run = RUN_PROMPT.exec(asked);
  if (!run) return undefined;
  if (results.length === 0) return { call: { name: "bash", args: { command: run[1] } } };
  return { content: `Ran: ${results[0]}` };
}
