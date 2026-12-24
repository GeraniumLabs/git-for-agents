// MergeFlow: one merge of the queue as a Cloudflare Workflow.
//
// The project's object still decides what merges and in what order (the SQL
// queue in alarm()); it starts one of these per batch. Each step calls back
// into the object for one step of the merge (src/coordinator/merge.ts) and
// the Workflow keeps the step's result, so when the object is reset partway
// (out of memory, a redeploy, the CPU limit) only that step runs again, with
// what the steps before it returned. The tip waits between steps on a branch
// of main's repository, not in the object's memory, and checks get a step of
// their own with no alarm's 15-minute limit over them.
//
// Steps that fail for the queue's own reasons (Artifacts errors, a runner
// that broke) are counted and requeued inside the object as before and return
// null, which ends the merge here. Only a step that throws (the object was cut
// off) is retried by the Workflow; once its retries run out, "end" settles
// the changes from main the way a cut-off merge always was.

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import type { ProjectCoordinator } from "./coordinator";
import type { Landed, Staged } from "./coordinator/merge";
import type { MergeFlowParams } from "./coordinator/mergeflow";
import type { Env } from "./env";
import { isJurisdiction, projectNamespace } from "./residency";

/** A git step: a cut-off is retried a few times, a little later each time. */
const STEP: WorkflowStepConfig = { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "10 minutes" };

/** The checks step: as long as the checks may take (FLOW_CHECKS_MS) and a few minutes for git. */
const CHECKS_STEP: WorkflowStepConfig = { retries: { limit: 2, delay: "30 seconds", backoff: "exponential" }, timeout: "30 minutes" };

/** The last step, which must happen: retried longer. */
const END_STEP: WorkflowStepConfig = { retries: { limit: 10, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" };

export class MergeFlow extends WorkflowEntrypoint<Env, MergeFlowParams> {
  async run(event: WorkflowEvent<MergeFlowParams>, step: WorkflowStep) {
    const { project, jurisdiction, run, ids } = event.payload;
    const coordinator = () => {
      const ns = projectNamespace(this.env, isJurisdiction(jurisdiction) ? jurisdiction : null);
      return ns.get(ns.idFromName(project)) as DurableObjectStub<ProjectCoordinator>;
    };
    let failed: string | undefined;
    try {
      // Step results go through structured clone; the casts give back the types RPC's Serializable wrapping hides.
      const folded = (await step.do("fold", STEP, async () => (await coordinator().mergeFlowFold(run, ids)) as Staged | null)) as Staged | null;
      const checked = folded && ((await step.do("checks", CHECKS_STEP, async () => (await coordinator().mergeFlowChecks(folded)) as Staged | null)) as Staged | null);
      const landed = checked && ((await step.do("land", STEP, async () => (await coordinator().mergeFlowLand(checked)) as Landed[] | null)) as Landed[] | null);
      if (landed?.length) await step.do("after", STEP, async () => { await coordinator().mergeFlowAfter(run, landed); });
    } catch (e: any) {
      failed = String(e?.message ?? e).slice(0, 500);
    }
    await step.do("end", END_STEP, async () => { await coordinator().mergeFlowEnd(run, failed); });
    return { run, failed: failed ?? null };
  }
}
