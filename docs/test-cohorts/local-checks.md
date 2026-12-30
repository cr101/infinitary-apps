# A project's local checks

`src/core/orchestrator/localCheckRuns.git.test.ts` keeps vitest's 5 s default (Linux slowest case 0.15 s).
It runs real git and real `node` commands in a throwaway working copy:
a project's local checks run in order at the committed head,
the refusals,
and a task's stop ending a running check and the program it started ([project-files.md](../project-files.md),
"Local checks").
