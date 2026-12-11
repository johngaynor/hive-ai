// The GitHub back end of the forge adapter, run with GitHub's command line
// tool, `gh`, which HIVE_GH names, as HIVE_CLAUDE names claude. gh signs in on
// its own, with `gh auth login`: hive keeps no token. Nothing it runs may
// ask: gh is told not to prompt, and every call names its repository.

import { spawnSync } from "node:child_process";
import type { Forge, ForgeResult, PullRequest } from "./forge.ts";

/** The command to run: HIVE_GH, or `gh`. */
export function ghCommand(env: NodeJS.ProcessEnv): string {
  const set = env.HIVE_GH;
  return set === undefined || set === "" ? "gh" : set;
}

/** GitHub, through gh. */
export function github(env: NodeJS.ProcessEnv): Forge {
  const command = ghCommand(env);
  const quiet = { ...env, GH_PROMPT_DISABLED: "1" };
  const gh = (args: string[], cwd?: string): ForgeResult<{ stdout: string }> => {
    const result = spawnSync(command, args, { encoding: "utf8", env: quiet, cwd });
    const shown = `${command} ${args.join(" ")}`;
    if (result.error !== undefined) return { ok: false, message: `could not run ${shown}: ${result.error.message}` };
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
      const status = spawnSync(command, ["auth", "status"], { encoding: "utf8", env: quiet });
      if (status.error !== undefined) return { ok: false, message: `could not run ${command}: ${status.error.message}` };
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
  };
}
