// The GitHub back end of the forge adapter, run with GitHub's command line
// tool, `gh`, which HIVE_GH names, as HIVE_CLAUDE names claude. gh signs in on
// its own, with `gh auth login`: hive keeps no token. Nothing it runs may
// ask: gh is told not to prompt, and every call names its repository.
//
// hive watch asks about every pull request it waits on in one `gh api
// graphql` call, PULLS_PER_CALL to a call, with an alias for each pull
// request and its owner, name and number passed as variables, so that nothing
// in them is read as GraphQL. gh prints GitHub's answer even when it names an
// error for one repository, then exits 1, so the answer is read whatever gh
// exits with, and an error fails only its own pull request. The call sends
// the merge info preview's Accept header, for mergeStateStatus.
//
// It reads, too, whether each pull request is in conflict with its base, and
// each check on its newest commit, the newest run of each in its check suite,
// so that a failed
// check is named, with its link, only once none still runs. A failed job of
// GitHub Actions has its log read with `gh run view --job <id>
// --log-failed`, and another app's check run its title and summary, with
// `gh api`.
//
// It brings a pull request up to date with GitHub's Update branch, `gh api -X
// PUT .../update-branch`, with `expected_head_sha`, so that GitHub refuses
// when the head has moved since hive saw it.

import { spawnSync } from "node:child_process";
import { logTail } from "./forge.ts";
import type { ChecksSeen, FailedCheck, FailedLog, Forge, ForgeResult, PullAnswer, PullRef, PullRequest, PullSeen } from "./forge.ts";

/** The command to run: HIVE_GH, or `gh`. */
export function ghCommand(env: NodeJS.ProcessEnv): string {
  const set = env.HIVE_GH;
  return set === undefined || set === "" ? "gh" : set;
}

/**
 * How long one call of gh may take before hive stops it, so that a forge that
 * stops answering never holds a watch pass, or a run, for good: long enough
 * for a failed job's log of megabytes.
 */
export const GH_TIMEOUT_MS = 5 * 60 * 1000;

/** Why gh could not be run, with how long it was given when hive stopped it for taking too long. */
function couldNotRun(shown: string, error: Error): string {
  return (error as NodeJS.ErrnoException).code === "ETIMEDOUT"
    ? `${shown} took longer than ${GH_TIMEOUT_MS / 1000} seconds, so hive stopped it`
    : `could not run ${shown}: ${error.message}`;
}

/** How many pull requests one GraphQL call asks about. */
export const PULLS_PER_CALL = 100;

/**
 * The Accept header of GitHub's merge info preview, without which GitHub's
 * GraphQL hides `mergeStateStatus`, and fails the whole query that asks for it.
 */
export const MERGE_INFO_PREVIEW = "Accept: application/vnd.github.merge-info-preview+json";

/** How many of the checks on a pull request's newest commit are asked about: the last ones. */
export const CHECKS_PER_PULL = 100;

/**
 * The fields asked of each pull request: its state, its head, whether it is in
 * conflict or only behind, and its checks. mergeStateStatus needs
 * MERGE_INFO_PREVIEW.
 */
const PULL_FIELDS =
  "url state headRefOid mergeable mergeStateStatus statusCheckRollup { state " +
  `contexts(last: ${CHECKS_PER_PULL}) { nodes { __typename ` +
  "... on CheckRun { databaseId name status conclusion detailsUrl checkSuite { databaseId app { slug } } } " +
  "... on StatusContext { context state targetUrl } } } }";

/** The query that asks about `count` pull requests, aliased p0, p1 and so on, each from its variables o<i>, n<i> and p<i>. */
export function pullsQuery(count: number): string {
  const vars: string[] = [];
  const body: string[] = [];
  for (let i = 0; i < count; i++) {
    vars.push(`$o${i}: String!, $n${i}: String!, $p${i}: Int!`);
    body.push(`p${i}: repository(owner: $o${i}, name: $n${i}) { pullRequest(number: $p${i}) { ${PULL_FIELDS} } }`);
  }
  return `query(${vars.join(", ")}) { ${body.join(" ")} }`;
}

const STATES: Record<string, PullSeen["state"]> = { OPEN: "open", MERGED: "merged", CLOSED: "closed" };

/**
 * What a statusCheckRollup's state says of the checks: SUCCESS is passed,
 * FAILURE and ERROR failed, no rollup none, and PENDING, EXPECTED or any
 * other running, so that the gate never opens on a state hive does not know.
 */
export function checksOf(rollup: unknown): ChecksSeen {
  if (rollup === null || rollup === undefined) return "none";
  const state = (rollup as { state?: unknown }).state;
  if (state === "SUCCESS") return "passed";
  if (state === "FAILURE" || state === "ERROR") return "failed";
  return "running";
}

/** The conclusions of a check run that GitHub counts as failed. */
const FAILED_CONCLUSIONS = ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"];

/** A check on a pull request's newest commit, as hive reads it: whether it still runs, and when it failed, what it is. */
interface CheckSeen {
  key: string;
  /** Its id, which orders runs of the same check: the newest has the greatest. `-1` for a commit status, which GitHub gives once. */
  order: number;
  running: boolean;
  failed: FailedCheck | null;
}

/** What a node of a statusCheckRollup's contexts says of its check, or `null` for one hive can't read. */
function checkOf(node: unknown): CheckSeen | null {
  if (node === null || typeof node !== "object") return null;
  const n = node as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  if (n.__typename === "CheckRun") {
    const id = typeof n.databaseId === "number" ? n.databaseId : null;
    const suite = n.checkSuite as { databaseId?: unknown; app?: { slug?: unknown } } | null | undefined;
    const app = text(suite?.app?.slug);
    // A check is its name within its check suite: two workflows may each have a job of the same name, and a re-run
    // of a job is a newer check run in the same suite.
    const within = typeof suite?.databaseId === "number" ? String(suite.databaseId) : app;
    const failed = FAILED_CONCLUSIONS.includes(text(n.conclusion));
    return {
      key: `run ${within} ${text(n.name)}`,
      order: id ?? -1,
      running: n.status !== "COMPLETED",
      failed: failed
        ? { name: text(n.name), url: text(n.detailsUrl), job: app === "github-actions" ? id : null, checkRun: app === "github-actions" ? null : id }
        : null,
    };
  }
  if (n.__typename === "StatusContext") {
    const state = text(n.state);
    return {
      key: `status ${text(n.context)}`,
      order: -1,
      running: state === "PENDING" || state === "EXPECTED",
      failed: state === "FAILURE" || state === "ERROR" ? { name: text(n.context), url: text(n.targetUrl), job: null, checkRun: null } : null,
    };
  }
  return null;
}

/** The newest run of each check a statusCheckRollup's contexts give, in the order GitHub gives them. */
function newestChecks(rollup: unknown): CheckSeen[] {
  const nodes = (rollup as { contexts?: { nodes?: unknown } } | null | undefined)?.contexts?.nodes;
  const newest = new Map<string, CheckSeen>();
  for (const check of (Array.isArray(nodes) ? nodes : []).map(checkOf)) {
    if (check === null) continue;
    const had = newest.get(check.key);
    if (had === undefined || check.order >= had.order) newest.set(check.key, check);
  }
  return [...newest.values()];
}

interface GraphqlError {
  message?: unknown;
  path?: unknown;
}

/**
 * Reads GitHub's answer for the `count` pull requests of one call, or gives
 * `null` when it holds no data to read. An error on the checks alone reads as
 * running; any other error for a pull request, or no pull request, is that
 * one's error.
 */
export function readPulls(stdout: string, count: number): PullAnswer[] | null {
  let answer: { data?: unknown; errors?: unknown };
  try {
    answer = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (answer === null || typeof answer !== "object") return null;
  const data = answer.data;
  if (data === null || typeof data !== "object") return null;
  const errors = (Array.isArray(answer.errors) ? answer.errors : []) as GraphqlError[];
  const pathOf = (error: GraphqlError) => (Array.isArray(error.path) ? error.path : []);
  const answers: PullAnswer[] = [];
  for (let i = 0; i < count; i++) {
    const alias = `p${i}`;
    const mine = errors.filter((error) => pathOf(error)[0] === alias);
    const own = mine.find((error) => !pathOf(error).includes("statusCheckRollup"));
    const unchecked = mine.some((error) => pathOf(error).includes("statusCheckRollup"));
    const pull = ((data as Record<string, unknown>)[alias] as { pullRequest?: Record<string, unknown> | null } | null)
      ?.pullRequest;
    const state = typeof pull?.state === "string" ? STATES[pull.state] : undefined;
    if (own !== undefined || pull === null || pull === undefined || state === undefined) {
      const said = own?.message ?? errors.find((error) => pathOf(error).length === 0)?.message;
      answers.push({ ok: false, message: typeof said === "string" ? said : "GitHub gave no answer for it" });
      continue;
    }
    // A failed check reads as running while another still runs, so that the run is sent back only once each has ended.
    const checks = newestChecks(pull.statusCheckRollup);
    let seen = unchecked ? "running" : checksOf(pull.statusCheckRollup);
    if (seen === "failed" && checks.some((check) => check.running)) seen = "running";
    answers.push({
      ok: true,
      seen: {
        url: String(pull.url),
        state,
        head: typeof pull.headRefOid === "string" ? pull.headRefOid : "",
        checks: seen,
        // BEHIND is GitHub's word for a head out of date with its base and no conflict, which is DIRTY.
        behind: pull.mergeStateStatus === "BEHIND",
        conflict: pull.mergeable === "CONFLICTING",
        failed: seen === "failed" ? checks.flatMap((check) => (check.failed === null ? [] : [check.failed])) : [],
      },
    });
  }
  return answers;
}

/** GitHub, through gh. */
export function github(env: NodeJS.ProcessEnv): Forge {
  const command = ghCommand(env);
  const quiet = { ...env, GH_PROMPT_DISABLED: "1" };
  const gh = (args: string[], cwd?: string): ForgeResult<{ stdout: string }> => {
    // A failed job's log can run to megabytes, before it is cut to its end.
    const result = spawnSync(command, args, { encoding: "utf8", env: quiet, cwd, maxBuffer: 64 * 1024 * 1024, timeout: GH_TIMEOUT_MS });
    const shown = `${command} ${args.join(" ")}`;
    if (result.error !== undefined) return { ok: false, message: couldNotRun(shown, result.error) };
    if (result.status !== 0) {
      const said = `${result.stderr}`.trim() || `${result.stdout}`.trim() || `exit code ${result.status}`;
      return { ok: false, message: `${shown} failed: ${said}` };
    }
    return { ok: true, stdout: result.stdout };
  };

  return {
    name: "github",
    auth() {
      // What gh says of why it is not signed in, which names the way to sign in.
      const status = spawnSync(command, ["auth", "status"], { encoding: "utf8", env: quiet, timeout: GH_TIMEOUT_MS });
      if (status.error !== undefined) return { ok: false, message: couldNotRun(`${command} auth status`, status.error) };
      if (status.status !== 0) {
        return { ok: false, message: `${status.stderr}`.trim() || `${status.stdout}`.trim() || `gh auth status exited ${status.status}` };
      }
      return { ok: true };
    },
    open(pull: PullRequest) {
      const repo = `${pull.owner}/${pull.name}`;
      const listed = gh(["pr", "list", "--repo", repo, "--head", pull.head, "--state", "open", "--json", "url,number"], pull.cwd);
      if (!listed.ok) return listed;
      let open: { url: string; number: number }[];
      try {
        open = JSON.parse(listed.stdout);
        if (!Array.isArray(open)) throw new Error("not a list");
      } catch {
        return { ok: false, message: `gh pr list gave what hive can't read: ${listed.stdout.trim()}` };
      }
      const fields = ["--base", pull.base, "--title", pull.title, "--body-file", pull.bodyFile];
      const found = open[0];
      if (found !== undefined) {
        const edited = gh(["pr", "edit", String(found.number), "--repo", repo, ...fields], pull.cwd);
        if (!edited.ok) return edited;
        return { ok: true, url: found.url, number: found.number };
      }
      const created = gh(["pr", "create", "--repo", repo, "--head", pull.head, ...fields], pull.cwd);
      if (!created.ok) return created;
      // gh pr create prints the new pull request's link, last.
      const url = created.stdout.trim().split("\n").at(-1)!.trim();
      const number = /\/pull\/(\d+)$/.exec(url)?.[1];
      if (number === undefined) return { ok: false, message: `gh pr create gave no pull request's link: ${created.stdout.trim()}` };
      return { ok: true, url, number: Number(number) };
    },
    pulls(refs: PullRef[]) {
      const answers: PullAnswer[] = [];
      for (let from = 0; from < refs.length; from += PULLS_PER_CALL) {
        const part = refs.slice(from, from + PULLS_PER_CALL);
        const args = ["api", "graphql", "-H", MERGE_INFO_PREVIEW, "-f", `query=${pullsQuery(part.length)}`];
        part.forEach((ref, i) => args.push("-f", `o${i}=${ref.owner}`, "-f", `n${i}=${ref.name}`, "-F", `p${i}=${ref.number}`));
        const result = spawnSync(command, args, { encoding: "utf8", env: quiet, timeout: GH_TIMEOUT_MS });
        if (result.error !== undefined) return { ok: false, message: couldNotRun(`${command} api graphql`, result.error) };
        // Read whatever gh exits with: it exits 1 when GitHub names an error for one repository.
        const read = readPulls(`${result.stdout}`, part.length);
        if (read === null) {
          const said = `${result.stderr}`.trim() || `${result.stdout}`.trim() || `exit code ${result.status}`;
          return { ok: false, message: `${command} api graphql failed: ${said}` };
        }
        answers.push(...read);
      }
      return { ok: true, answers };
    },
    failedLogs(ref: PullRef, checks: FailedCheck[]) {
      const repo = `${ref.owner}/${ref.name}`;
      return checks.map((check): FailedLog => {
        let read: ForgeResult<{ stdout: string }>;
        if (check.job !== null) {
          read = gh(["run", "view", "--job", String(check.job), "--log-failed", "--repo", repo]);
        } else if (check.checkRun !== null) {
          read = gh(["api", `repos/${repo}/check-runs/${check.checkRun}`, "--jq", '[.output.title // "", .output.summary // ""] | join("\n\n")']);
        } else {
          read = { ok: false, message: "it is a commit status, which keeps no log hive can read: its link says more" };
        }
        const log = read.ok ? logTail(read.stdout) : `hive could not read its log: ${read.message}`;
        return { name: check.name, url: check.url, log: log === "" ? "Its log is empty." : log };
      });
    },
    updateBranch(ref: PullRef, head: string) {
      const updated = gh(["api", "-X", "PUT", `repos/${ref.owner}/${ref.name}/pulls/${ref.number}/update-branch`, "-f", `expected_head_sha=${head}`]);
      return updated.ok ? { ok: true } : updated;
    },
  };
}
