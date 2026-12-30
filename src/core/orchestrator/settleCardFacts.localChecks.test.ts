/**
 * A project's local checks on a merge card (issue 1822, as its maintainer
 * welcomed it: the results show with the change's other evidence, in a
 * project that lives only on the computer too; docs/project-files.md,
 * "Local checks").
 */
import type { LocalCheckRun } from "@shared/localChecks";
import type { RepoDelivery, RepoView } from "@shared/repos";
import { describe, expect, it } from "vitest";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import { openInMemoryDatabase } from "../storage/db";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import type { CrewSupervisorOptions } from "./crewSupervisorOptions";
import { SettleFacts } from "./settleCardFacts";

const now = Date.parse("2026-12-30T12:00:00Z");
const OFFERED = "c0ffee1".padEnd(40, "0");
const EARLIER = "bead123".padEnd(40, "0");
const LIST = ["pnpm lint", "pnpm test"];

function run(commit: string, failAt?: number): LocalCheckRun {
  const steps = LIST.slice(0, failAt === undefined ? LIST.length : failAt + 1).map(
    (command, index) => ({
      command,
      outcome: index === failAt ? ("failed" as const) : ("passed" as const),
      exitCode: index === failAt ? 1 : 0,
      ms: 1200,
    }),
  );
  return { commit, at: now - 60_000, total: LIST.length, steps };
}

/** The local checks' words on the strip of a task offering OFFERED, or undefined for none. */
function localChecks(
  localChecks: LocalCheckRun[] | undefined,
  listed: string[] | undefined,
  delivery: RepoDelivery = "direct-pr",
): string | undefined {
  const tasks = new TaskService({ db: openInMemoryDatabase(), strict: true, now: () => now });
  seedTask(tasks, {
    id: "t1",
    title: "Keep the meter's reading",
    status: "completed",
    repoId: "r1",
  });
  seedDelivery(tasks, "t1", {
    mode: delivery,
    headSha: OFFERED,
    ...(localChecks ? { localChecks } : {}),
  });
  const repo = {
    id: "r1",
    name: "meter",
    fileSettings: { settings: listed ? { localChecks: listed } : {} },
  };
  const facts = new SettleFacts(
    {
      tasks,
      repos: { get: (id: string) => (id === "r1" ? repo : undefined) },
    } as unknown as CrewSupervisorOptions,
    { now: () => now, taskDelivery: () => delivery, reviewOpen: () => false },
  );
  const parts = (facts.strip("t1") ?? "")
    .split(/(?=<span class="inf-foot-(?:state|rest|ref)|<\/p>)/)
    .filter((part) => /data-(?:fact|rest)="localChecks"/.test(part));
  if (!parts.length) return undefined;
  return parts
    .join(" ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

describe("a merge card's local checks", () => {
  it("names the newest run at the offered version and the commit it ran at", () => {
    expect(localChecks([run(OFFERED, 1), run(OFFERED)], LIST)).toBe(
      "Local checks all 2 passed Run by the app at c0ffee1",
    );
  });

  it("names the command that failed and its step", () => {
    expect(localChecks([run(OFFERED, 1)], LIST, "local-only")).toBe(
      "Local checks pnpm test failed Step 2 of 2, run by the app at c0ffee1",
    );
  });

  it("says none ran at the offered version when only an earlier version's run passed", () => {
    expect(localChecks([run(EARLIER)], LIST)).toBe("Local checks not run at this version");
  });

  it("shows nothing in a project that lists no local checks and never ran any", () => {
    expect(localChecks(undefined, undefined)).toBeUndefined();
  });
});
