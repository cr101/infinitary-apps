import {
  LOCAL_CHECK_RUNS_KEPT,
  type LocalCheckRun,
  type LocalCheckStep,
  runPassed,
} from "@shared/localChecks";
import { PROJECT_SETTINGS_PATH } from "@shared/projectFiles";
import type { RepoView } from "@shared/repos";
import { appTool } from "../axi/appToolWords";
import { type BoundedOutcome, runBoundedCommand } from "../jobs/boundedCommand";
import type { TaskRecord } from "../storage/taskRecords";
import type { ChangeEvidenceUpdate } from "../tasks/taskDeliveries";
import { runsInAsSaved } from "../tasks/taskRunsIn";
import { placeOf } from "../tasks/taskRunsOn";
import { checkoutOf } from "../workspace/git";

/**
 * Runs a repository's local checks for a crewmate (docs/project-files.md,
 * "Local checks") and records the run on its task: the sole writer of
 * `TaskDelivery.localChecks`.
 */

/** Each command may run this long; a test suite can take many minutes. */
export const LOCAL_CHECK_TIME_LIMIT_MS = 30 * 60_000;
/** The last bytes of a command's output kept to hand back, both streams together. */
const OUTPUT_TAIL_BYTES = 16_000;
/** How much of a failed command's output the answer quotes. */
const ANSWER_TAIL_CHARS = 4_000;

/**
 * The local check runs in flight, by task, so a task's end stops its running
 * check and everything that check started, as it stops the task's jobs.
 */
export class LocalChecksRunning {
  private readonly runs = new Map<string, Set<AbortController>>();

  /** A signal that ends at `outer` or at the task's stop; `done` lets it go. */
  track(taskId: string, outer?: AbortSignal): { signal: AbortSignal; done: () => void } {
    const controller = new AbortController();
    const onOuter = () => controller.abort();
    outer?.addEventListener("abort", onOuter, { once: true });
    if (outer?.aborted) controller.abort();
    const set = this.runs.get(taskId) ?? new Set();
    set.add(controller);
    this.runs.set(taskId, set);
    return {
      signal: controller.signal,
      done: () => {
        outer?.removeEventListener("abort", onOuter);
        set.delete(controller);
        if (!set.size && this.runs.get(taskId) === set) this.runs.delete(taskId);
      },
    };
  }

  stop(taskId: string): void {
    for (const controller of this.runs.get(taskId) ?? []) controller.abort();
  }
}

export type LocalCheckDeps = {
  tasks: {
    get(id: string): TaskRecord | undefined;
    delivery: { recordChangeEvidence(id: string, facts: ChangeEvidenceUpdate): void };
  };
  repos: { get(id: string): RepoView | undefined };
  now: () => number;
  running?: LocalChecksRunning;
};

/** The local checks the task's repository's applied file lists, or undefined for none. */
export function localChecksOf(
  record: TaskRecord | undefined,
  repos: LocalCheckDeps["repos"],
): readonly string[] | undefined {
  const commands = record?.repoId
    ? repos.get(record.repoId)?.fileSettings?.settings.localChecks
    : undefined;
  return commands?.length ? commands : undefined;
}

/**
 * Whether the app runs this task's local checks: its working copy is the
 * home's own and its commands run in no container, virtual machine or cloud
 * sandbox, as its place (`placeOf`) says. Where they run elsewhere, a listed
 * command from the task's branch would run on the home outside the isolation
 * the person chose, so neither the tool, its brief line nor the merge card's
 * state is served there.
 */
export function localChecksRunHere(
  record: TaskRecord,
  reads: Pick<LocalCheckDeps, "repos"> & { tasks: Pick<LocalCheckDeps["tasks"], "get"> },
): boolean {
  const repo = record.repoId ? reads.repos.get(record.repoId) : undefined;
  const place = placeOf(record, {
    task: (id) => reads.tasks.get(id),
    repo: (id) => reads.repos.get(id),
  });
  return !record.deviceId && runsInAsSaved(record, repo, place) === null;
}

/** The local checks the app runs for this task, or undefined where it runs none. */
export function localChecksServed(
  record: TaskRecord | undefined,
  reads: Parameters<typeof localChecksRunHere>[1],
): readonly string[] | undefined {
  if (!record) return undefined;
  return localChecksRunHere(record, reads) ? localChecksOf(record, reads.repos) : undefined;
}

function seconds(ms: number): string {
  return `${Math.max(0, Math.round(ms / 1000))} s`;
}

function stepOf(command: string, ran: BoundedOutcome, ms: number): LocalCheckStep {
  if (ran.kind === "exited")
    return { command, outcome: ran.code === 0 ? "passed" : "failed", exitCode: ran.code, ms };
  if (ran.kind === "timeout") return { command, outcome: "timeout", exitCode: null, ms };
  if (ran.kind === "failed") return { command, outcome: "not-started", exitCode: null, ms };
  // `aborted`: the crewmate's call ended, and the command was stopped with it.
  return { command, outcome: "failed", exitCode: null, ms };
}

// i18n-exempt: answers served to the crewmate's model, never shown to a person
const SAID = {
  passed: (step: LocalCheckStep) => `passed in ${seconds(step.ms)}`,
  timeout: () => `was stopped after ${seconds(LOCAL_CHECK_TIME_LIMIT_MS)}, its time limit`,
  notStarted: () => "could not start",
  changedFiles: (step: LocalCheckStep) =>
    `exited 0 after ${seconds(step.ms)} but changed the working copy`,
  stopped: (step: LocalCheckStep) => `was stopped after ${seconds(step.ms)}`,
  exited: (step: LocalCheckStep) => `exited with ${step.exitCode} after ${seconds(step.ms)}`,
  noTask: "This task is not on the record; nothing ran.",
  noList: `This project's applied ${PROJECT_SETTINGS_PATH} lists no localChecks, so there is nothing to run. A list on your branch applies only after the captain merges or applies it.`,
  elsewhere:
    "This task's working copy is on another computer, or its commands run in a container or virtual machine or in a cloud sandbox, where local checks do not run yet; nothing ran.",
  unreadable: "The task's working copy could not be read with git; nothing ran.",
  dirty: `The working copy holds changes that are not committed. A local check's result is recorded against a commit, so commit or remove them first, then call ${appTool("run_local_checks")} again; nothing ran.`,
  allPassed: (total: number, short: string) =>
    `All ${total} local checks passed at ${short}, recorded for the merge card:`,
  failed: (step: number, total: number, short: string) =>
    `Local check ${step} of ${total} failed at ${short}, recorded for the merge card; the commands after it did not run:`,
  lastOutput: "Its last output:",
  again: `Nothing retries. Fix the cause, commit, and call ${appTool("run_local_checks")} again: it runs the list from the first command.`,
};

function stepWords(step: LocalCheckStep): string {
  if (step.outcome === "passed") return SAID.passed(step);
  if (step.outcome === "timeout") return SAID.timeout();
  if (step.outcome === "not-started") return SAID.notStarted();
  if (step.outcome === "changed-files") return SAID.changedFiles(step);
  return step.exitCode === null ? SAID.stopped(step) : SAID.exited(step);
}

/**
 * Runs the applied list in the task's working copy at its committed head,
 * in order, stopping at the first command that fails, and records the run.
 * Refuses, recording nothing, when the project lists none or the working
 * copy holds uncommitted changes. Nothing retries.
 */
export async function runLocalChecks(
  deps: LocalCheckDeps,
  taskId: string,
  signal?: AbortSignal,
): Promise<string> {
  const record = deps.tasks.get(taskId);
  if (!record) return SAID.noTask;
  const commands = localChecksOf(record, deps.repos);
  if (!commands) return SAID.noList;
  if (!localChecksRunHere(record, deps)) return SAID.elsewhere;
  const before = await checkoutOf(record.worktreeDir);
  if (!before) return SAID.unreadable;
  if (before.dirty) return SAID.dirty;
  const run: LocalCheckRun = {
    commit: before.head,
    at: deps.now(),
    total: commands.length,
    steps: [],
  };
  let failedOutput = "";
  const tracked = deps.running?.track(taskId, signal);
  const runSignal = tracked?.signal ?? signal;
  try {
    for (const command of commands) {
      const started = deps.now();
      const ran = await runBoundedCommand(command, {
        cwd: record.worktreeDir,
        owner: taskId,
        errors: true,
        tail: true,
        outputLimit: OUTPUT_TAIL_BYTES,
        timeLimitMs: LOCAL_CHECK_TIME_LIMIT_MS,
        ...(runSignal ? { signal: runSignal } : {}),
      });
      let step = stepOf(command, ran, deps.now() - started);
      if (step.outcome === "passed") {
        const after = await checkoutOf(record.worktreeDir);
        if (!after || after.dirty || after.head !== before.head)
          step = { ...step, outcome: "changed-files" };
      }
      run.steps.push(step);
      if (step.outcome !== "passed") {
        failedOutput = ran.kind === "exited" ? ran.output : "";
        break;
      }
    }
  } finally {
    tracked?.done();
  }
  const kept = [...(record.delivery?.localChecks ?? []), run].slice(-LOCAL_CHECK_RUNS_KEPT);
  deps.tasks.delivery.recordChangeEvidence(taskId, { localChecks: kept });
  const short = run.commit.slice(0, 7);
  const lines = run.steps.map((step, index) => `${index + 1}. ${step.command}: ${stepWords(step)}`);
  if (runPassed(run)) return [SAID.allPassed(run.total, short), ...lines].join("\n");
  const failed = run.steps.length;
  const tail = failedOutput.trimEnd().slice(-ANSWER_TAIL_CHARS);
  return [
    SAID.failed(failed, run.total, short),
    ...lines,
    ...(tail ? [SAID.lastOutput, "```", tail, "```"] : []),
    SAID.again,
  ].join("\n");
}
