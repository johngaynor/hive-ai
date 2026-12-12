// The forge adapter: where a run's work goes up as pull requests. A delivery
// stage puts each changed repository's branch up on the forge its OFS
// `codeForge` names, through the back end forgeFor gives. GitHub is the one
// back end so far, run with `gh` (github.ts). hive watch asks it, in one
// call, what became of the pull requests of every run that waits on it, and
// has it bring one that is only behind its default branch up to date.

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

/** A pull request to ask the forge about, by its repository and number. */
export interface PullRef {
  owner: string;
  name: string;
  number: number;
}

/**
 * What the checks on a pull request's newest commit came to, as the forge
 * sums them up, counting only the newest run of each check: every one passed,
 * one still running, one failed, or none on the commit.
 */
export type ChecksSeen = "passed" | "running" | "failed" | "none";

/** What the forge shows of a pull request. */
export interface PullSeen {
  url: string;
  state: "open" | "merged" | "closed";
  /** The commit at its head. */
  head: string;
  checks: ChecksSeen;
  /**
   * Whether the forge says it is only behind the branch it goes into, with no
   * conflict, which a default branch that takes only a pull request up to
   * date with it, as `main` does in hive-ai, will not merge.
   */
  behind: boolean;
}

/** What the forge showed of one pull request, or why it could not say. */
export type PullAnswer = { ok: true; seen: PullSeen } | { ok: false; message: string };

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
  /**
   * What the forge shows of each pull request, in the order given, asked in
   * as few calls as the forge allows: an error for one pull request is that
   * one's alone. Fails as a whole only when the forge could not be asked.
   */
  pulls(refs: PullRef[]): ForgeResult<{ answers: PullAnswer[] }>;
  /**
   * Has the forge bring the pull request up to date with the branch it goes
   * into, by a merge on its side, but only while its head is still `head`,
   * so that a push since is never merged over unseen. Gives why when the
   * forge refused, as when the head has moved.
   */
  updateBranch(ref: PullRef, head: string): ForgeResult<object>;
}

/** The back end for the forge a repository's `codeForge` names, or `null` when hive has none for it. */
export function forgeFor(codeForge: string | null, env: NodeJS.ProcessEnv): Forge | null {
  return codeForge === "github" ? github(env) : null;
}
