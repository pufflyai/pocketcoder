// The commit a run tests and the base it compares against. The remote job checks out the
// commit from the template's repository, so it must already be pushed there.
export interface RunSource {
  revision: string;
  baseRef: string;
  baseSha: string;
}

type Git = (args: string[]) => Promise<string>;

export async function resolveSource(git: Git, input: { ref?: string; baseRef: string }): Promise<RunSource> {
  // The job sets this ref in its own clone, so it must name a remote-tracking branch.
  if (!input.baseRef.startsWith("origin/"))
    throw new Error(`The base must be a remote-tracking ref such as origin/main, not ${input.baseRef}.`);
  // Uncommitted edits would silently not be tested, so a run of the working tree needs a clean tree.
  if (!input.ref && (await git(["status", "--porcelain"])))
    throw new Error("The working tree has uncommitted changes. Commit and push them, or pass --ref <commit>.");
  const commit = (ref: string) => git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
  return {
    revision: await commit(input.ref ?? "HEAD"),
    baseRef: input.baseRef,
    baseSha: await commit(`refs/remotes/${input.baseRef}`),
  };
}
