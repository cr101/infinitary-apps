/**
 * A project's local checks, run by the app for a crewmate in a real working
 * copy with real commands (issue 1822, as its maintainer welcomed it: the
 * app runs the listed commands at the exact commit the crewmate offers,
 * records each command, its result and that commit, and hands a failure
 * back as failed with nothing retried; docs/project-files.md, "Local checks").
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LocalCheckRun } from "@shared/localChecks";
import type { RepoView } from "@shared/repos";
import { describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import type { TaskRecord } from "../storage/taskRecords";
import { type LocalCheckDeps, LocalChecksRunning, runLocalChecks } from "./localCheckRuns";

function git(dir: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args],
    { encoding: "utf8" },
  ).trim();
}

/** A command line every shell runs the same: node, exiting with `code` after printing `said`. */
function node(code: number, said = ""): string {
  return `node -e "console.log('${said}'); process.exit(${code})"`;
}

/** A working copy on one commit, and a task in a repository whose applied file lists `commands`. */
function world(commands: string[] | undefined, runsIn: string | null = null) {
  const dir = scratchDir("infinitary-local-checks-");
  git(dir, "init", "--initial-branch=main");
  writeFileSync(join(dir, "README.md"), "Tide tables\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "init");
  const record = { id: "t1", repoId: "harbour", worktreeDir: dir } as TaskRecord;
  const written: LocalCheckRun[][] = [];
  const repo = {
    id: "harbour",
    runsIn,
    fileSettings: { settings: commands ? { localChecks: commands } : {} },
  } as RepoView;
  let clock = 1_000;
  const deps: LocalCheckDeps = {
    tasks: {
      get: (id) => (id === record.id ? record : undefined),
      delivery: {
        recordChangeEvidence: (_id, facts) => {
          if (facts.localChecks) {
            written.push(facts.localChecks);
            record.delivery = { mode: "direct-pr", localChecks: facts.localChecks };
          }
        },
      },
    },
    repos: { get: (id) => (id === repo.id ? repo : undefined) },
    now: () => clock++,
  };
  return { dir, deps, written, head: () => git(dir, "rev-parse", "HEAD") };
}

/** Whether `pid` is a live process; a zombie waiting for its parent to read it counts as ended. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== "linux") return true;
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

describe("local checks", () => {
  it("runs every command in order at the committed head and records each result", async () => {
    const { deps, written, head } = world([node(0, "lint ok"), node(0, "tests ok")]);
    const answer = await runLocalChecks(deps, "t1");
    expect(written).toHaveLength(1);
    const [run] = written[0] as [LocalCheckRun];
    expect(run.commit).toBe(head());
    expect(run.total).toBe(2);
    expect(run.steps.map(({ command, outcome, exitCode }) => [command, outcome, exitCode])).toEqual(
      [
        [node(0, "lint ok"), "passed", 0],
        [node(0, "tests ok"), "passed", 0],
      ],
    );
    expect(answer).toContain(`All 2 local checks passed at ${head().slice(0, 7)}`);
  });

  it("stops at the first failure, hands back its output and retries nothing", async () => {
    const { deps, written } = world([node(0), node(3, "lint found 2 problems"), node(0)]);
    const answer = await runLocalChecks(deps, "t1");
    const [run] = written[0] as [LocalCheckRun];
    expect(run.total).toBe(3);
    expect(run.steps.map(({ outcome, exitCode }) => [outcome, exitCode])).toEqual([
      ["passed", 0],
      ["failed", 3],
    ]);
    expect(answer).toContain("Local check 2 of 3 failed");
    expect(answer).toContain("lint found 2 problems");
    // A second run is the crewmate's call, and both stay on the record.
    await runLocalChecks(deps, "t1");
    expect(written.at(-1)).toHaveLength(2);
  });

  it("refuses a working copy with uncommitted changes, running and recording nothing", async () => {
    const { dir, deps, written } = world([node(0)]);
    writeFileSync(join(dir, "README.md"), "Tide tables, edited\n");
    const answer = await runLocalChecks(deps, "t1");
    expect(answer).toContain("not committed");
    expect(written).toEqual([]);
  });

  // The Dec 20 comment on issue 1822: a step that rewrites files must not
  // pass on files the commit does not hold.
  it("fails a command that exits 0 but leaves the working copy changed", async () => {
    const formatter = `node -e "require('fs').appendFileSync('README.md', 'formatted\\n')"`;
    const { deps, written } = world([formatter, node(0)]);
    await runLocalChecks(deps, "t1");
    const [run] = written[0] as [LocalCheckRun];
    expect(run.steps.map(({ outcome, exitCode }) => [outcome, exitCode])).toEqual([
      ["changed-files", 0],
    ]);
  });

  // The review of issue 1822's first part: a check is one of its task's
  // programs, so the task's end stops it and everything it started.
  it("stops a running check and the programs it started when its task stops", async () => {
    const outside = scratchDir("infinitary-local-checks-hold-");
    const marker = join(outside, "started").replaceAll("\\", "/");
    const hold = join(outside, "hold.js");
    writeFileSync(
      hold,
      [
        "const { spawn } = require('node:child_process');",
        "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
        `require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(child.pid));`,
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    const { deps, written } = world([`node "${hold.replaceAll("\\", "/")}"`, node(0)]);
    const running = new LocalChecksRunning();
    const answer = runLocalChecks({ ...deps, running }, "t1");
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 10_000 });
    const started = Number(readFileSync(marker, "utf8"));
    running.stop("t1");
    expect(await answer).toContain("was stopped after");
    const [run] = written[0] as [LocalCheckRun];
    expect(run.steps.map(({ outcome, exitCode }) => [outcome, exitCode])).toEqual([
      ["failed", null],
    ]);
    await vi.waitFor(() => expect(alive(started)).toBe(false), { timeout: 10_000 });
  });

  // The second review of issue 1822's first part: a program a check leaves
  // running ends with the check, rather than outliving the run and its task.
  it("ends what a check left running when the check closes", async () => {
    const outside = scratchDir("infinitary-local-checks-leftover-");
    const marker = join(outside, "left").replaceAll("\\", "/");
    const leave = join(outside, "leave.js");
    writeFileSync(
      leave,
      [
        "const { spawn } = require('node:child_process');",
        "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
        `require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(child.pid));`,
        "child.unref();",
      ].join("\n"),
    );
    const { deps, written } = world([`node "${leave.replaceAll("\\", "/")}"`]);
    expect(await runLocalChecks(deps, "t1")).toContain("All 1 local checks passed");
    expect(written).toHaveLength(1);
    const left = Number(readFileSync(marker, "utf8"));
    await vi.waitFor(() => expect(alive(left)).toBe(false), { timeout: 10_000 });
  });

  // The captain's choice on the review of issue 1822's first part: skip
  // container and virtual machine tasks for now, since a listed command would
  // run on the home outside the isolation the person chose.
  it("runs nothing for a task whose commands run in a container", async () => {
    const { deps, written } = world([node(0)], "docker");
    expect(await runLocalChecks(deps, "t1")).toContain("container or virtual machine");
    expect(written).toEqual([]);
  });

  it("runs nothing in a project whose applied file lists no local checks", async () => {
    const { deps, written } = world(undefined);
    expect(await runLocalChecks(deps, "t1")).toContain("lists no localChecks");
    expect(written).toEqual([]);
  });
});
