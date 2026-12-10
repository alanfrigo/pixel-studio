import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { DomainFailure } from "../errors";
import { makeTestStudio, seedIconJob } from "../testing";
import { JobRunner, reconcileStaging } from "./runner";

it("discards abandoned staging while keeping the current lease and shared temporary files", async () => {
  const studio = makeTestStudio();
  try {
    const { project } = seedIconJob(studio);
    const { job } = studio.queue.enqueue({ projectId: project.id, kind: "generation", request: {}, idempotencyKey: "recovery" });
    const stale = studio.queue.claim("old-worker")!.attempt;
    const oldDir = path.join(studio.config.paths.staging, job.id, stale.id);
    studio.clock.advance(31_000);
    const recovered = studio.queue.claim("new-worker")!;
    expect(recovered.job.id).toBe(job.id);
    const liveDir = path.join(studio.config.paths.staging, job.id, recovered.attempt.id);
    const shared = path.join(studio.config.paths.staging, "tmp", "upload");
    await Promise.all([oldDir, liveDir, shared].map((dir) => mkdir(dir, { recursive: true })));

    expect(await reconcileStaging(studio.deps)).toBe(1);
    await expect(stat(oldDir)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await stat(liveDir)).isDirectory()).toBe(true);
    expect((await stat(shared)).isDirectory()).toBe(true);
    expect(studio.queue.get(job.id)).toMatchObject({ state: "running", current_attempt_id: recovered.attempt.id });
  } finally {
    studio.cleanup();
  }
});

it("honors a retry delay, acknowledges cancellation, and clears the worker's current job", async () => {
  const studio = makeTestStudio();
  try {
    const { project } = seedIconJob(studio);
    const { job } = studio.queue.enqueue({ projectId: project.id, kind: "generation", request: {}, idempotencyKey: "retry" });
    const workerId = "retry-worker";
    let calls = 0;
    const runner = new JobRunner(studio.deps, {
      workerId,
      heartbeatMs: 60_000,
      handlers: {
        generation: async (ctx) => {
          expect(studio.db.get("SELECT current_job_id FROM worker_heartbeats WHERE worker_id = :workerId", { workerId })).toMatchObject({ current_job_id: job.id });
          calls++;
          if (calls === 1) throw new DomainFailure("provider_unavailable", "Try again later", { retryAfterMs: 5_000 });
          studio.queue.requestCancel(project.id, job.id);
          ctx.checkpoint();
        },
      },
    });
    runner.registerHeartbeat(process.pid);
    await expect(runner.runOnce()).resolves.toBe(true);
    expect(studio.queue.get(job.id)).toMatchObject({ state: "queued" });
    studio.clock.advance(4_999);
    await expect(runner.runOnce()).resolves.toBe(false);
    studio.clock.advance(1);
    runner.beat();
    await expect(runner.runOnce()).resolves.toBe(true);
    expect(studio.queue.get(job.id)).toMatchObject({ state: "cancelled", attempt_count: 2 });
    expect(studio.db.get("SELECT current_job_id, last_seen_at FROM worker_heartbeats WHERE worker_id = :workerId", { workerId })).toMatchObject({
      current_job_id: null,
      last_seen_at: studio.clock.now().toISOString(),
    });
  } finally {
    studio.cleanup();
  }
});
