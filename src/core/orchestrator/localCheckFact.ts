import type { FactDotState } from "@shared/factDot";
import { type Said, type SaidSentence, said, saidMark } from "@shared/i18n/said";
import { localCheckReading } from "@shared/localChecks";
import type { TaskDelivery } from "../storage/taskRecords";

const LABEL = said("settleLocalChecksLabel");

/**
 * The local checks' state on a settle card's fact strip: the newest run at the
 * version on offer, in every delivery, a project that lives only on the
 * computer included (docs/project-files.md, "Local checks"). Undefined when
 * the project lists none and the task never ran any, or no version is on offer.
 */
export function localChecksFact(
  listed: readonly string[] | undefined,
  delivery: TaskDelivery | null | undefined,
): { dot: FactDotState; label: Said; value: string; rest?: SaidSentence } | undefined {
  const offered = delivery?.headSha;
  if (!offered || !(listed?.length || delivery?.localChecks?.length)) return undefined;
  const reading = localCheckReading(delivery?.localChecks, offered);
  const head = offered.slice(0, 7);
  if (reading.kind === "passed")
    return {
      dot: "ok",
      label: LABEL,
      value: saidMark(said("settleLocalChecksPassed", { count: reading.total })),
      rest: [said("settleLocalChecksAt", { head })],
    };
  if (reading.kind === "failed")
    return {
      dot: "failed",
      label: LABEL,
      value: saidMark(said("settleLocalChecksFailed", { command: reading.command })),
      rest: [
        said("settleLocalChecksStepAt", {
          step: String(reading.step),
          total: String(reading.total),
          head,
        }),
      ],
    };
  return { dot: "idle", label: LABEL, value: saidMark(said("settleLocalChecksNotRun")) };
}
