import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { api, model, placedWorldHooks, said, world } from "../../../tests/helpers/placedWorld";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { conversationRestartWake } from "../orchestrator/turnWakes";
import { renderWake } from "../orchestrator/wakes";
import { seedTask } from "../tasks/seedTask";

/**
 * A skill the person names for a task on another computer is read there, from
 * the personal set the task's conversation opened with, and served in each
 * place a name reaches a crewmate: the task's first prompt, a Crewmate tab line
 * and a conversation that replaces an earlier one (maintainer review of #3019,
 * "serve named skills on every computer that runs work"; docs/named-skills.md).
 * The home and the computer are real, composed as `createServices` composes
 * them (`tests/helpers/placedWorld.ts`); only the model stands in.
 */

// Integration budget (docs/test-cohorts.md): real git on the computer and
// here, as the other placed files; a poll waits for work that crosses the
// connection, so it waits for the rest of the test's budget.
vi.setConfig({ testTimeout: 10_000 });

// This file is about named skills, not the clamp below the UI (utilityQos.test.ts holds it).
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

placedWorldHooks({ now: () => Date.now(), reset: () => {} });

// A skill the person keeps for themselves: the model is never offered it unasked.
const DEPLOY = `---
name: deploy
description: Deploy the application to production
disable-model-invocation: true
---

Deploy $ARGUMENTS to production: run the release script.
`;

describe("a named skill for a task on another computer", () => {
  it("is read on that computer and served in the first prompt, a Crewmate tab line and a replacing conversation", async () => {
    vi.stubEnv("HOME", scratchDir("infinitary-named-computer-"));
    const home = scratchDir("infinitary-named-home-");
    const dir = join(home, ".agents", "skills", "deploy");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), DEPLOY);
    const at = await world(undefined, { personal: { home } });
    const id = "t-named";
    const asked = () => at.ordered.filter((channel) => channel === "inf:session:skills").length;

    // The first prompt: the task's ask kept the name.
    model([{ text: "Done." }, { text: "Done." }]);
    const before = api.requests.length;
    seedTask(at.home().tasks, {
      id,
      title: "Ship the release",
      prompt: "/deploy staging",
      status: "queued",
      deviceId: at.deviceId,
      intent: {
        goal: "Ship the release",
        userWords: "/deploy staging",
        skills: [{ name: "deploy", arguments: "staging" }],
      },
    });
    await at.home().supervisor.starts.dispatchQueuedTask(id);
    await expect.poll(() => api.requests.length).toBe(before + 1);
    expect(said(api.requests.at(-1))).toContain(
      "Deploy staging to production: run the release script.",
    );
    expect(said(api.requests.at(-1))).not.toContain("which is not served");
    expect(asked()).toBe(1);

    // A Crewmate tab line.
    expect(await at.home().supervisor.steer.steerFromCrewmateTab(id, "/deploy production")).toEqual(
      {
        ok: true,
      },
    );
    await expect.poll(() => api.requests.length).toBe(before + 2);
    expect(said(api.requests.at(-1))).toContain(
      "Deploy production to production: run the release script.",
    );
    expect(asked()).toBe(2);

    // A conversation that replaces the earlier one opens on the skills the
    // Crewmate tab named.
    // The home starts again: the conversation it opens holds none of the
    // earlier reads, so it asks the computer again as it opens.
    await at.restartHome();
    await at.inReach(id);
    await at.home().supervisor.sessions.resumeTask(id, "lane-resume");
    await expect.poll(asked).toBe(3);
    const [row] = at.home().supervisor.sessions.withStandingNow(id, [
      conversationRestartWake({
        restart: { from: "earlier-conversation", changed: "context" },
        taskKey: "INF-1",
      }),
    ]);
    const restart = row ? renderWake(row) : "";
    expect(restart).toContain("named these skills in the Crewmate tab earlier in this task");
    expect(restart).toContain("Deploy production to production: run the release script.");
  });
});
