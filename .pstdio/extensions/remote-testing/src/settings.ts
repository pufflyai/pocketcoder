export const settingsSchema = {
  templateName: {
    type: "string",
    title: "Template",
    scope: "project",
    default: "remote-tests",
    description: "PocketCoder CI template that checks out a commit and runs the test command.",
  },
  templateVersion: {
    type: "string",
    title: "Template version",
    scope: "project",
    default: "",
    description: "Exact published version of the template.",
  },
  repository: {
    type: "string",
    title: "Repository alias",
    scope: "project",
    default: "app",
    description: "The template's source repository that holds this project's commits.",
  },
  baseRef: {
    type: "string",
    title: "Base ref",
    scope: "project",
    default: "origin/main",
    description: "Remote-tracking ref the job sees at the same commit as this machine.",
  },
  testCommand: {
    type: "string",
    title: "Test command",
    scope: "project",
    default: "bun install --frozen-lockfile && bun run test",
    description: "Shell command that runs the tests in the repository root.",
  },
  artifacts: {
    type: "string",
    title: "Artifacts",
    scope: "project",
    default: "test-results",
    description: "Paths or patterns, separated by commas, that the job keeps after it ends.",
  },
  timeoutMinutes: {
    type: "number",
    title: "Timeout (minutes)",
    scope: "project",
    default: 60,
  },
} as const;

type Key = keyof typeof settingsSchema;

export function readSettings(values: Partial<Record<Key, unknown>>) {
  const text = (key: Exclude<Key, "timeoutMinutes">) => String(values[key] ?? settingsSchema[key].default).trim();
  const settings = {
    template: { name: text("templateName"), version: text("templateVersion") },
    repository: text("repository"),
    baseRef: text("baseRef"),
    testCommand: text("testCommand"),
    artifacts: list(text("artifacts")),
    timeoutMinutes: Number(values.timeoutMinutes ?? settingsSchema.timeoutMinutes.default),
  };
  const problems = (["templateName", "templateVersion", "repository", "baseRef", "testCommand"] as const)
    .filter((key) => !text(key))
    .map((key) => `Set the ${settingsSchema[key].title} setting.`);
  if (!(settings.timeoutMinutes > 0)) problems.push("Set a positive Timeout (minutes) setting.");
  return { settings, problems };
}

export const list = (value: string) =>
  value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
