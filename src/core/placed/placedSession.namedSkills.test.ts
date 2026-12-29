/**
 * A skill the person names for a task on another computer is read on that
 * computer, which alone reads the working copy and personal set the task's
 * conversation opened with, since a skill there is invisible here; an older
 * computer is never asked (`named-skills-there.md`).
 */
import type { WorkOrderChannel } from "@shared/work";
import { describe, expect, it } from "vitest";
import { CLAUDE_CONTROL_PROFILE } from "../claude/claudeQueryCore";
import { namedSkillsText } from "../session/namedSkills";
import { PlacedSession, type PlacedSessionLink } from "./placedSession";

const DEPLOY = {
  name: "deploy",
  dir: "/work/app/.agents/skills/deploy",
  text: "Deploy staging to production.",
  arguments: "prod",
};

function session(there: { lists: boolean; answer?: (args: unknown) => Promise<unknown> }) {
  const orders: { channel: WorkOrderChannel; args: unknown }[] = [];
  const link: PlacedSessionLink = {
    task: "t-1",
    backend: "claude",
    recordDir: "/tmp/t-1",
    callbacks: undefined,
    order: async (channel, args) => {
      orders.push({ channel, args });
      return (await (there.answer ?? (async () => ({ skills: [DEPLOY] })))(args)) as never;
    },
    inReach: () => true,
    takesIdleLetGo: () => false,
    takesFirstSteer: () => false,
    takesBackgroundCommands: () => false,
    takesNamedSkills: () => there.lists,
    copy: async () => {},
    interrupted: () => "",
    unheard: () => "",
    released: () => {},
  };
  const placed = new PlacedSession(link, CLAUDE_CONTROL_PROFILE, {
    sessionId: "0f3a2c1e-5b6d-4e7f-8a9b-0c1d2e3f4a5b",
    backend: "claude",
    controlProfile: CLAUDE_CONTROL_PROFILE,
    streaming: true,
  });
  return { placed, orders };
}

describe("a skill named for a task on another computer", () => {
  it("is asked of that computer by name, and its answer is what the crewmate is served", async () => {
    const there = session({ lists: true });
    const read = await there.placed.namedSkills([{ name: "deploy", arguments: "prod" }]);
    expect(there.orders).toEqual([
      {
        channel: "inf:session:skills",
        args: [{ task: "t-1", skills: [{ name: "deploy", arguments: "prod" }] }],
      },
    ]);
    expect(read).toEqual([DEPLOY]);
  });

  it("is never asked of an older computer, whose line says updating Infinitary there fixes it", async () => {
    const there = session({ lists: false });
    const read = await there.placed.namedSkills([{ name: "deploy" }]);
    expect(there.orders).toEqual([]);
    expect(namedSkillsText(read)).toContain(
      "The captain also named the skill deploy, which is not served: your task runs on another computer whose Infinitary cannot read named skills yet; updating Infinitary on that computer fixes it",
    );
  });

  it("reads as unanswered when the computer refuses or is out of reach", async () => {
    const there = session({ lists: true, answer: () => Promise.reject(new Error("closed")) });
    const read = await there.placed.namedSkills([{ name: "deploy" }]);
    expect(namedSkillsText(read)).toContain(
      "The captain also named the skill deploy, which is not served: your task runs on another computer, which did not answer when asked for the skill",
    );
  });

  // A computer's answer crosses a connection, so it is checked before a turn
  // is composed from it, and a name it leaves out cannot leave a reader
  // waiting on that name forever.
  it("reads a name the answer leaves out, or an answer out of shape, as unanswered", async () => {
    const unanswered = {
      name: "release-notes",
      notServed: "unanswered",
    };
    const partial = session({ lists: true });
    expect(
      await partial.placed.namedSkills([
        { name: "deploy", arguments: "prod" },
        { name: "release-notes" },
      ]),
    ).toEqual([DEPLOY, unanswered]);
    const garbled = session({
      lists: true,
      answer: async () => ({ skills: [{ name: "deploy", dir: "/x", text: 42 }] }),
    });
    expect(await garbled.placed.namedSkills([{ name: "deploy" }])).toEqual([
      { name: "deploy", notServed: "unanswered" },
    ]);
  });

  it("asks in orders the contract takes: 64 names at most, none longer than 128 characters", async () => {
    const there = session({
      lists: true,
      answer: async (args) => ({
        skills: (args as [{ skills: { name: string }[] }])[0].skills.map((skill) => ({
          name: skill.name,
          notServed: "none",
        })),
      }),
    });
    const many = Array.from({ length: 65 }, (_, at) => ({ name: `s${at}` }));
    const long = { name: `a${"b".repeat(128)}` };
    const read = await there.placed.namedSkills([...many, long]);
    const asked = there.orders.map(
      (order) => (order.args as [{ skills: { name: string }[] }])[0].skills.length,
    );
    expect(asked).toEqual([64, 1]);
    expect(read.map((skill) => skill.name).sort()).toEqual(
      [...many.map((skill) => skill.name), long.name].sort(),
    );
    expect(read.find((skill) => skill.name === long.name)).toEqual({
      name: long.name,
      notServed: "none",
    });
  });
});
