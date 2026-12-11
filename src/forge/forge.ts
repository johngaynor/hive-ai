// The forge adapter: where a run's work goes up as pull requests. A delivery
// stage puts each changed repository's branch up on the forge its OFS
// `codeForge` names, through the back end forgeFor gives. GitHub is the one
// back end so far, run with `gh` (github.ts).

import { github } from "./github.ts";

export type ForgeResult<T> = ({ ok: true } & T) | { ok: false; message: string };

/** A pull request to open, or to bring up to date when the branch has one open already. */
export interface PullRequest {
  owner: string;
  name: string;
  /** The branch it goes into: the repository's default branch. */
  base: string;
  /** The branch it comes from: the run's. */
  head: string;
  title: string;
  /** A file that holds its description. */
  bodyFile: string;
  /** The folder to run the forge's command in: the repository's worktree. */
  cwd: string;
}

export interface Forge {
  /** The forge's name, as a codeForge gives it. */
  name: string;
  /** Whether hive is signed in to the forge, or why not, as the forge's tool says it. */
  auth(): ForgeResult<object>;
  /**
   * Opens the pull request, or, when its head has one open already, gives it
   * the title, description and base, so that a branch never has two. Gives
   * its link and number.
   */
  open(pull: PullRequest): ForgeResult<{ url: string; number: number }>;
}

/** The back end for the forge a repository's `codeForge` names, or `null` when hive has none for it. */
export function forgeFor(codeForge: string | null, env: NodeJS.ProcessEnv): Forge | null {
  return codeForge === "github" ? github(env) : null;
}
