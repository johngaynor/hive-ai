// The blueprint interpreter: a state machine over a blueprint's stages. It
// works from the resolved model alone. Before anything is made, it checks that
// it can run the blueprint: leaf stages, entered from one stage, each run by a
// worker on the claude-code harness, whose gates each list their answers.
// Then it enters each stage in turn: it
// logs the entry, runs the stage in a session of its worker, and reads the
// stage's hand-off from the log, which hive handoff has checked against the
// stage's `to` edges and `outputs`. Only then does it log the next stage, from
// the hand-off's `next`, or end the run: a session never moves a run on its own
// say. The next stage may be one the run has entered before, or the same one,
// as when a review sends a change back to its build: the run enters it again,
// unless it has entered it as many times as the stage's maxEntries, its cap,
// when the run ends failed instead. As SPEC §5.3 runs a stage whose worker is
// its scope's inline in that worker's session, the foreman's stages are one
// Claude Code session, started in the first stage it runs and resumed, with its
// context, in each after it. A stage another worker runs is a child run: a
// fresh session of that worker, given the stage's inputs, the ask and what the
// run's stages have handed off, whose hand-off moves the run on as any stage's
// does. The foreman's session, when the run comes back to it, is told first
// what the children handed off since it last ran. A run that hive resume picks
// up goes on from its log alone: from the move its last hand-off says, in the
// foreman's session resumed in the stage it was in, or in a fresh session of
// the worker whose stage it was in.
//
// A stage's hand-off of `done` that opens gates, whoever runs the stage, pauses
// the run: rather than entering the next stage, it gives an ending that waits
// at the first gate it opens, in the order the tree declares them, which hive
// run logs, with nothing of the run left running. Once hive answer has logged
// a human's answer, it picks the run up from its log as hive resume does. An
// answer an edge names takes that edge, back to an earlier stage or to the
// gated stage itself, and ends the asking there. An answer whose edge goes to
// `end` ends the run there, as failed, with no session started, and why says
// the gate, the answer and the human's words; but merged, at a delivery
// stage, ends it as done. Any other answer passes its
// gate: the run waits at the next open gate with no answer, and once each is
// answered, makes the move the hand-off said. The stage it enters is told each
// answer given at the stage, in turn, and what the human said. A run picked up after a gated stage's
// hand-off with an open gate that has no answer yet is put at that gate.
//
// A stage marked `x-hive: { deliver: pull-request }` is run by hive itself,
// with no session (deliver.ts): it puts the run's work up as pull requests and
// gives an ending that waits for their checks, with nothing of the run left
// running. Its one gate's answers say what became of the pull requests, and
// its edges are taken on those answers or on what the forge says of them,
// since it has no hand-off. A run picked up at the stage before its pull
// requests were logged delivers again, and one picked up after waits again,
// unless an answer to its gate is logged: then it takes that answer's edge,
// to end, or to a stage it enters, as when changes sends it back to build,
// whose hand-off brings it back here to deliver again, on the same branch and
// pull request. One picked up with hive watch's send-back logged, on a failed
// check or a conflict, enters the stage of the edge that names it under
// `x-hive.forge`, checked against that stage's cap as any entry is, and that
// stage is told what failed, and told again when the run is picked up in it.
// For a conflict, hive first merges the default branch into each worktree in
// conflict, never rebasing, before it logs the stage's entry, and leaves the
// merge under way, for the session to settle by editing files and for this
// stage's next commit to conclude, once no conflict marker is left.

import { randomUUID } from "node:crypto";
import path from "node:path";
import { deliverStage } from "./deliver.ts";
import { answerEndReason, answersInto, nextGate, takenEdge } from "./gates.ts";
import { NO_GATES, listed, namedGates, whenGates } from "./handoff.ts";
import { startSession } from "./harness/claude-code.ts";
import type { SessionExit, SessionId, SessionSpec } from "./harness/claude-code.ts";
import { answerPart, askPart, catchUpPart, childMessage, forgePart, stagePart } from "./harness/instructions.ts";
import type { Conflicted } from "./harness/instructions.ts";
import { DEFAULT_HARNESS } from "./loader/resolve.ts";
import type { BlueprintScope, BlueprintStage, ForgeEvent, ResolvedWorker } from "./model.ts";
import { mergeBase } from "./runner/worktree.ts";
import { watchSession } from "./run.ts";
import type { Ending } from "./run.ts";
import type { Output } from "./commands/validate.ts";
import { appendEvent, foldRun, readEvents } from "./store/log.ts";
import type { HandoffEvent, RunEvent, RunState, SendBackEvent } from "./store/log.ts";

/** Where the next stage of a hand-off of `done` is `end`, the run ends. */
const END = "end";

/**
 * The stage a blueprint's run enters first, or why hive can't run the
 * blueprint yet. Every reason it finds is given. The foreman's own harness is
 * checked by hive run, which runs it with or without a blueprint.
 */
export function checkBlueprint(
  blueprint: BlueprintScope,
  foreman: string,
  workers: Record<string, ResolvedWorker>,
): { ok: true; first: string } | { ok: false; reasons: string[] } {
  const reasons: string[] = [];
  const starts = [...new Set(blueprint.start.map((edge) => edge.stage))];
  if (starts.length > 1) {
    reasons.push(
      `its blueprint's start has edges to more than one stage, ${listed(starts)}, and hive can't judge a when on start, with no session to judge it`,
    );
  } else if (starts.length === 0 || starts[0] === END) {
    reasons.push(`its blueprint's start goes to no stage, so there is no stage to run`);
  }

  for (const stage of Object.values(blueprint.stages)) {
    if (stage.scope !== null) reasons.push(`the stage ${stage.name} is a nested scope, which hive does not run yet`);
    const harness = workers[stage.worker]?.harness.type;
    if (stage.worker !== foreman && harness !== DEFAULT_HARNESS) {
      reasons.push(
        `the stage ${stage.name} is run by ${stage.worker}, which runs on the ${harness} harness, and hive runs only ${DEFAULT_HARNESS} so far`,
      );
    }
    reasons.push(...gateReasons(stage));
    reasons.push(...answerEdgeReasons(stage));
    reasons.push(...deliveryReasons(stage));
  }

  return reasons.length > 0 ? { ok: false, reasons } : { ok: true, first: starts[0]! };
}

/**
 * Why hive can't run a stage's gates: a gate with no answers, or a gate with a
 * when whose name a hand-off's gates line can't name, as one with a comma in
 * it, or `none`. hive resume and hive answer check the model a run's start
 * logged, and one an earlier hive logged has no `answers` on its gates, so a
 * field that is not there reads as `null`, as it does in the edges below.
 */
function gateReasons(stage: BlueprintStage): string[] {
  const reasons: string[] = [];
  for (const [name, gate] of Object.entries(stage.gates)) {
    if ((gate.answers ?? null) === null) {
      reasons.push(
        `the gate ${name} of the stage ${stage.name} lists no answers under x-hive: answers, and hive passes a gate only on an answer it lists`,
      );
    }
  }
  for (const name of whenGates(stage)) {
    if (namedGates(name).length !== 1 || namedGates(name)[0] !== name) {
      reasons.push(
        `the gate ${name} of the stage ${stage.name} has a when, and a hand-off can't name it on its gates line, which takes names without commas, or ${NO_GATES}`,
      );
    }
  }
  return reasons;
}

/**
 * Why hive can't run a stage's edges that an answer to its gate takes: a
 * stage whose every edge an answer takes, whose hand-off would have no next
 * to name. An edge to end that an answer takes ends the run, failed, as
 * runStages says.
 */
function answerEdgeReasons(stage: BlueprintStage): string[] {
  // A delivery stage has no hand-off: deliveryReasons checks its edges.
  if (isDelivery(stage)) return [];
  if (stage.to.length > 0 && stage.to.every((edge) => edge.answer)) {
    return [`every edge of the stage ${stage.name} is taken on an answer to its gate, so its hand-off has no next to name`];
  }
  return [];
}

/** Whether hive runs the stage itself, as it is marked `x-hive: { deliver: pull-request }`. A model an earlier hive logged has no `deliver`. */
export function isDelivery(stage: BlueprintStage): boolean {
  return (stage.deliver ?? null) !== null;
}

/**
 * The answers a delivery stage's gate lists, which say what became of its pull
 * requests, and which only hive watch records, from what a human did on the forge.
 */
export const DELIVERY_ANSWERS = ["merged", "closed"];

/** What the forge may say of a delivery stage's pull requests, each of which takes one edge. */
const FORGE_EVENTS = ["check-failed", "conflict"] as const;

/** The stage a delivery stage's edge taken on what the forge says goes to, or `null` when no edge names it. */
export function forgeEdge(stage: BlueprintStage, event: ForgeEvent): string | null {
  return stage.to.find((edge) => (edge.forge ?? []).includes(event))?.stage ?? null;
}

/**
 * Why hive can't run a delivery stage, which has no hand-off to go on from,
 * so that each way on is an edge a gate's answer or the forge takes: one gate,
 * with no `when`, that lists merged and closed, an edge for every answer it
 * lists, merged's to end, one edge to a stage for each of check-failed and
 * conflict, and no other edge.
 */
function deliveryReasons(stage: BlueprintStage): string[] {
  if (!isDelivery(stage)) return [];
  const reasons: string[] = [];
  const at = `the delivery stage ${stage.name}`;
  const gates = Object.entries(stage.gates);
  if (gates.length !== 1) {
    reasons.push(
      `${at} has ${gates.length === 0 ? "no gate" : `${gates.length} gates, ${listed(gates.map(([name]) => name))}`}, and needs one, whose answers say what became of its pull requests, ${listed(DELIVERY_ANSWERS, "or")}`,
    );
  }
  const [name, gate] = gates.length === 1 ? gates[0]! : [];
  if (name !== undefined && gate !== undefined) {
    if (gate.when !== null) reasons.push(`the gate ${name} of ${at} has a when, and a delivery stage's gate opens on every delivery`);
    // A gate with no answers is named by gateReasons.
    const answers = gate.answers ?? null;
    if (answers !== null) {
      for (const needed of DELIVERY_ANSWERS) {
        if (!answers.includes(needed)) {
          reasons.push(`the gate ${name} of ${at} does not list ${needed} under x-hive: answers, which says its pull requests were ${needed}`);
        }
      }
      for (const answer of answers) {
        const taken = takenEdge(stage, { gate: name, answer });
        if (taken === null) {
          reasons.push(`the answer ${answer} to the gate ${name} of ${at} takes no edge, and a delivery stage has no hand-off to go on from`);
        } else if (answer === "merged" && taken !== END) {
          reasons.push(`the answer merged to the gate ${name} of ${at} takes the edge to ${taken}, and a run whose pull requests are merged goes to end`);
        }
      }
    }
  }
  for (const event of FORGE_EVENTS) {
    const edges = stage.to.filter((edge) => (edge.forge ?? []).includes(event));
    if (edges.length !== 1) {
      reasons.push(`${at} has ${edges.length === 0 ? "no edge" : `${edges.length} edges`} taken on ${event} under x-hive: forge, and needs one, to the stage that fixes it`);
    } else if (edges[0]!.stage === END) {
      reasons.push(`the edge of ${at} taken on ${event} goes to end, and goes to the stage that fixes it`);
    }
  }
  for (const edge of stage.to) {
    if ((edge.answer ?? null) === null && (edge.forge ?? null) === null) {
      reasons.push(
        `the edge from ${at} to ${edge.stage} is taken on neither an answer to its gate nor what the forge says, and a delivery stage has no hand-off to take it`,
      );
    }
  }
  return reasons;
}

export interface StagesRun {
  run: { id: string; dir: string };
  blueprint: BlueprintScope;
  /** The stage the run enters first, as checkBlueprint gives it. */
  first: string;
  ask: string;
  /** The foreman's name. */
  foreman: string;
  /** What every launch of a worker's session shares, by the worker's name: its prompt and model, and the run's folder. */
  spec: (worker: string) => Omit<SessionSpec, "message" | "stages" | "session">;
  env: NodeJS.ProcessEnv;
  output: Output;
  /**
   * For a run hive resume picks up, its state folded from its log, which says
   * where it goes on from. Absent for a new run, which enters `first`.
   */
  from?: RunState;
}

/** What a session that was stopped or killed partway through a stage is told when hive resume picks the run up. */
export const PICKED_UP =
  "This run was stopped partway through the stage below, and hive resume has picked it up here: carry on with the stage from where you were.";

/** The exit of a session that never started, for a run picked up after its last hand-off. */
const NO_SESSION: SessionExit = { code: null, signal: null, error: null, passed: null };

/**
 * Runs the blueprint's stages, the foreman's in its one session and each
 * other worker's in a fresh session of that worker, from the first stage, or
 * for a run picked up, from where its log says it is, until a hand-off ends
 * the run, and gives how the last stage's session ended: on a hand-off of
 * `done` with `end` next, on one of `failed`, or with none, or, when the
 * hand-off's next stage has reached its cap, with why the run ends there, or,
 * when hive was sent an interrupt, a terminate or a hangup that it passed on
 * to the session, with that signal as `stopped`, unless the hand-off ended the
 * run, or, when a gated stage hands off done, with the gate the run waits at
 * as `gate`, or, for a run picked up on an answer whose edge goes to end,
 * with no session, and why the run ends failed there as `failure`, or as
 * `done` for merged at a delivery stage, or, at a delivery stage, with no
 * session, with the pull requests it opened, which it logs, as `checks`, or
 * why it could not as `failure`. A run picked up on hive watch's send-back
 * that may not enter the stage, as at its cap, or whose merge of the default
 * branch failed, ends failed, with why as `failure`. Neither the run's end,
 * nor its stop, nor its gate is logged here.
 */
export async function runStages(r: StagesRun): Promise<Ending> {
  const at = () => new Date().toISOString();
  const from = r.from;
  const home = r.spec(r.foreman).home;
  const events = () => readEvents(home, r.run.id);
  // The foreman's one session: started with its id in the first stage it runs, and resumed by it after.
  const session = from?.session ?? randomUUID();
  let started = from !== undefined && from.session !== null;
  let name: string;
  // Whether the session goes on in the stage it was in, rather than entering a stage.
  let pickedUp = false;
  // hive watch's send-back the run was picked up on, which the stage it enters is told.
  let sentBack: SendBackEvent | null = null;
  const delivery = from?.stage == null ? undefined : r.blueprint.stages[from.stage];
  if (from === undefined || from.stage === null) {
    name = r.first;
  } else if (from.answer !== null && delivery !== undefined && isDelivery(delivery) && takenEdge(delivery, from.answer) !== null) {
    // A delivery stage has no hand-off: an answer to its gate takes its edge. merged's edge to end ends the run done,
    // and any other answer's to end ends it failed, as below.
    const taken = takenEdge(delivery, from.answer)!;
    const ended = answerEndReason(from.answer);
    if (taken === END) {
      return from.answer.answer === "merged"
        ? { handoff: null, exit: NO_SESSION, done: ended }
        : { handoff: null, exit: NO_SESSION, failure: ended, fromSession: false };
    }
    name = taken;
    const capped = capReached(r, name);
    if (capped !== null) return { handoff: null, exit: NO_SESSION, failure: capped, fromSession: false };
  } else if ((from.sendBack ?? null) !== null && delivery !== undefined && isDelivery(delivery)) {
    // hive watch sent the run back on a failed check or a conflict: the edge that names it, which checkBlueprint
    // has checked is there, goes to the stage that fixes it, entered as any stage is, under its cap.
    const taken = forgeEdge(delivery, from.sendBack!.reason);
    if (taken === null || taken === END) {
      return { handoff: null, exit: NO_SESSION, failure: `the delivery stage ${delivery.name} has no edge to a stage taken on ${from.sendBack!.reason}`, fromSession: false };
    }
    name = taken;
    const capped = capReached(r, name);
    if (capped !== null) return { handoff: null, exit: NO_SESSION, failure: capped, fromSession: false };
    sentBack = from.sendBack;
  } else if (from.handoff !== null) {
    // The stage handed off before the run stopped: make the move it says, as the loop below does,
    // once each gate it opened is answered, or to the stage of the edge an answer takes, which ends the asking.
    const handed = r.blueprint.stages[from.stage];
    const taken = from.answer === null || handed === undefined ? null : takenEdge(handed, from.answer);
    // An answer whose edge goes to end ends the run there, failed, before any other gate is asked or session started.
    if (taken === END) return { handoff: from.handoff, exit: NO_SESSION, failure: answerEndReason(from.answer!), fromSession: false };
    const answered = from.answers.map((answer) => answer.gate);
    const gated = taken === null ? atGate(handed, from.handoff, answered) : undefined;
    if (gated !== undefined) return { handoff: from.handoff, exit: NO_SESSION, gate: gated };
    // A gate opens only on a hand-off of done, which names its next.
    const next = taken ?? from.handoff.next;
    if (!moves(from.handoff.status, next)) return { handoff: from.handoff, exit: NO_SESSION };
    name = next!;
    const capped = capReached(r, name);
    if (capped !== null) return { handoff: from.handoff, exit: NO_SESSION, failure: capped, fromSession: false };
  } else {
    name = from.stage;
    pickedUp = true;
    // A stage the run was sent back to, picked up partway, is told again what failed, as a fresh session needs.
    sentBack = sendBackInto(events());
  }
  for (;;) {
    const stage = r.blueprint.stages[name];
    if (stage === undefined) throw new Error(`the blueprint has no stage ${name}`);
    // The stage the run was sent back to is told what failed; for a conflict, once the default branch is merged in,
    // before its entry is logged, so that a run killed between the two is sent back again from its log.
    let forge: string[] = [];
    if (sentBack !== null) {
      const merged = sentBack.reason === "conflict" ? mergeDefaults(r, from!, sentBack) : { ok: true as const, conflicted: [] };
      if (!merged.ok) return { handoff: null, exit: NO_SESSION, failure: merged.reason, fromSession: false };
      forge = [forgePart(sentBack, merged.conflicted)];
      sentBack = null;
    }
    if (!pickedUp) appendEvent(r.run.dir, { kind: "stage", at: at(), stage: name });
    if (isDelivery(stage)) {
      // Picked up once its pull requests are logged, the run waits for their checks again; before, it delivers again.
      if (pickedUp && from?.checking != null) return { handoff: null, exit: NO_SESSION, checks: from.checking };
      r.output.err(`hive: run ${r.run.id}: hive puts the run's work up at the stage ${name}, with no session`);
      const delivered = deliverStage({ run: r.run, stage, home, env: r.env });
      return delivered.ok
        ? { handoff: null, exit: NO_SESSION, checks: { stage: name, pulls: delivered.pulls } }
        : { handoff: null, exit: NO_SESSION, failure: delivered.reason, fromSession: false };
    }
    const child = stage.worker !== r.foreman;
    const spec = r.spec(stage.worker);
    let message: string;
    let id: SessionId;
    if (child) {
      // A child run is a fresh session, whether the run enters its stage or is picked up in it: one cut off
      // partway has nothing worth carrying on for another worker's fresh context.
      r.output.err(`hive: run ${r.run.id}: the worker ${stage.worker} is at work on the stage ${name}, as a child run, in ${spec.cwd}`);
      message = [childMessage(r.run.id, stage, r.ask, handoffs(events()), answersInto(events())), ...forge].join("\n\n");
      id = { id: randomUUID(), resume: false };
    } else {
      r.output.err(`hive: run ${r.run.id}: the foreman ${r.foreman} is at work on the stage ${name} in ${spec.cwd}`);
      // What the children handed off since the foreman's session last ran, which it is told first.
      const caughtUp = childHandoffs(r, events());
      // The human's answers, when the run entered the stage on them.
      const answers = answersInto(events());
      const parts = [
        // A session picked up partway through a stage is told so.
        ...(pickedUp && started ? [PICKED_UP] : []),
        ...(caughtUp.length > 0 ? [catchUpPart(caughtUp)] : []),
        stagePart(r.run.id, stage),
        ...(answers.length > 0 ? [answerPart(answers)] : []),
        ...forge,
        // A session that has not started yet is given the ask.
        ...(started ? [] : [askPart(r.ask)]),
      ];
      message = parts.join("\n\n");
      id = { id: session, resume: started };
    }
    const running = startSession({ ...spec, message, stages: true, session: id }, r.env);
    appendEvent(r.run.dir, {
      kind: "session",
      at: at(),
      worker: stage.worker,
      session: id.id,
      mode: id.resume ? "resumed" : "started",
      pid: running.pid,
    });
    if (!child) started = true;
    pickedUp = false;
    const ending = await watchSession(
      running,
      () => foldRun(r.run.id, events())?.handoff ?? null,
      // The foreman's session, when it goes on to another stage, is let end its turn, so that its transcript is
      // whole for the resume. A child's is resumed by nothing, so it is stopped on its hand-off.
      (handoff) => !child && moves(handoff.status, handoff.next),
    );
    const { handoff, exit } = ending;
    // A signal hive passed on stopped the session: the run stops with it, unless its hand-off ended the run.
    if (exit.passed !== null && (handoff === null || moves(handoff.status, handoff.next))) {
      return { ...ending, stopped: { signal: exit.passed, stage: name } };
    }
    // A hand-off that opens gates waits at the first, with its session ended, for a human's answer.
    const gated = handoff === null ? undefined : atGate(stage, handoff, []);
    if (gated !== undefined) return { ...ending, gate: gated };
    if (handoff === null || !moves(handoff.status, handoff.next)) return ending;
    name = handoff.next!;
    const capped = capReached(r, name);
    if (capped !== null) return { ...ending, failure: capped, fromSession: false };
  }
}

/**
 * The send-back that took the run into the stage it is in: the last logged
 * in the entry before it, with no answer after it there, which would have
 * taken the run instead, or `null`.
 */
function sendBackInto(events: RunEvent[]): SendBackEvent | null {
  const entered = events.findLastIndex((event) => event.kind === "stage");
  if (entered === -1) return null;
  const before = events.slice(0, entered).findLastIndex((event) => event.kind === "stage");
  const entry = events.slice(before + 1, entered);
  const sent = entry.findLastIndex((event) => event.kind === "sendback");
  if (sent === -1 || entry.slice(sent + 1).some((event) => event.kind === "answer")) return null;
  return entry[sent] as SendBackEvent;
}

/**
 * Merges the default branch into the worktree of each repository whose pull
 * request a conflict's send-back names, as mergeBase does, and gives the
 * files in conflict in each, or why it could not.
 */
function mergeDefaults(r: StagesRun, from: RunState, sendBack: SendBackEvent): { ok: true; conflicted: Conflicted[] } | { ok: false; reason: string } {
  const conflicted: Conflicted[] = [];
  for (const pull of sendBack.pulls) {
    const key = `${pull.owner}/${pull.name}`;
    const base = from.start.repositories.find((repo) => repo.owner === pull.owner && repo.name === pull.name)?.base ?? null;
    if (base === null) return { ok: false, reason: `${key}'s worktree is on no branch cut from its origin's default branch, so hive can't merge it in` };
    const merged = mergeBase(path.join(r.run.dir, "work", pull.owner, pull.name), base, sendBack.at);
    if (!merged.ok) return { ok: false, reason: `hive could not merge ${key}'s default branch in, for the conflict of ${pull.url}: ${merged.message}` };
    conflicted.push({ repo: key, files: merged.files });
  }
  return { ok: true, conflicted };
}

/**
 * Why the run may not enter the stage `name` again, as it has entered it as
 * many times as its cap, so that a loop ends, or `null` when it may.
 */
function capReached(r: StagesRun, name: string): string | null {
  const cap = r.blueprint.stages[name]?.maxEntries;
  const entered = foldRun(r.run.id, readEvents(r.spec(r.foreman).home, r.run.id))?.entries[name] ?? 0;
  if (cap === undefined || entered < cap) return null;
  return `the stage ${name} has been entered ${entered} ${entered === 1 ? "time" : "times"}, its cap, so the run did not enter it again`;
}

/**
 * The gate a stage's hand-off stops the run at, or `undefined` when it goes
 * on: the next gate it opens that is not among the gates `answered` since the
 * run entered the stage.
 */
function atGate(stage: BlueprintStage | undefined, handoff: HandoffEvent, answered: readonly string[]): Ending["gate"] {
  if (stage === undefined) return undefined;
  const opened = nextGate(stage, handoff, answered);
  if (opened === null) return undefined;
  return { stage: stage.name, gate: opened.name, prompt: opened.gate.prompt, answers: [...(opened.gate.answers ?? [])] };
}

/** The accepted hand-offs of the run's stages, in the order they were logged. */
function handoffs(events: RunEvent[]): HandoffEvent[] {
  return events.filter((event): event is HandoffEvent => event.kind === "handoff" && event.stage !== undefined);
}

/**
 * The hand-offs of stages other workers ran, logged since the foreman's
 * session last started or was resumed, or since the run's start when it has
 * not run yet.
 */
function childHandoffs(r: StagesRun, events: RunEvent[]): HandoffEvent[] {
  const last = events.findLastIndex((event) => event.kind === "session" && event.worker === r.foreman);
  return handoffs(events.slice(last + 1)).filter((handoff) => r.blueprint.stages[handoff.stage!]?.worker !== r.foreman);
}

/** Whether a hand-off moves the run to another stage, rather than ending it. */
function moves(status: string, next: string | null | undefined): boolean {
  return status === "done" && next !== undefined && next !== null && next !== END;
}
