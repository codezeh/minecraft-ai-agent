/**
 * panel job 域的 socket 契约。
 *
 * 作业状态的真实定义在 `model/entity/panel_job.js`；本文件只描述真实
 * socket 的位置参数、agent ack 和 `job:changed` 推送帧，不持作业状态。
 */

import { z } from 'zod';
import { JOB_STATES } from '../model/entity/panel_job.js';

export { JOB_STATES };
export const JobState = z.enum(JOB_STATES);

/**
 * 作业快照的 wire 视图。只有 id 是必填字段：当前 `jobWireFrame()` 只要求 id，
 * 其余字段由 agent 侧快照演进；契约保持 loose，避免新增诊断字段导致旧面板拒绝帧。
 */
export const JobFrame = z.looseObject({
    id: z.string().min(1),
    agent: z.string().nullable().optional(),
    command: z.string().nullable().optional(),
    message: z.string().nullable().optional(),
    state: JobState.optional(),
    attempt: z.number().int().optional(),
    retryOf: z.string().nullable().optional(),
    previousFailure: z.string().nullable().optional(),
    progress: z.unknown().optional(),
    reason: z.string().nullable().optional(),
    detail: z.string().nullable().optional(),
    settledBy: z.string().nullable().optional(),
    executed: z.boolean().optional(),
    executedAt: z.number().nullable().optional(),
    executedLabel: z.string().nullable().optional(),
    createdAt: z.number().optional(),
    updatedAt: z.number().optional(),
    startedAt: z.number().nullable().optional(),
    endedAt: z.number().nullable().optional(),
    why: z.string().nullable().optional(),
});

/** 面板 job 事件的真实位置参数：`(agentName, options, ack)`。 */
export const JobListRequest = z.tuple([
    z.string(),
    z.looseObject({ limit: z.unknown().optional() }).nullable(),
]);

/** `(agentName, jobId, ack)`；controller 负责先 trim/截断 jobId。 */
export const JobStopRequest = z.tuple([z.string(), z.string().min(1)]);
export const JobRetryRequest = z.tuple([z.string(), z.string().min(1)]);

/** agent → 服务端的 `(agentName, frame)` 状态推送。 */
export const JobStateRequest = z.tuple([z.string(), JobFrame]);

/** 服务端 → 面板的 `job:changed` 推送。 */
export const JobChangedPayload = z.tuple([z.string(), JobFrame]);

const JobFailure = z.looseObject({
    ok: z.literal(false),
    code: z.string().min(1).optional(),
    message: z.string().optional(),
    reason: z.string().optional(),
});

export const JobListSuccess = z.looseObject({
    ok: z.literal(true),
    jobs: z.array(JobFrame),
    limit: z.unknown().optional(),
});
export const JobListResponse = z.union([JobListSuccess, JobFailure]);

export const JobStopSuccess = z.looseObject({
    ok: z.literal(true),
    state: z.string().optional(),
    job: JobFrame.optional(),
    interrupted: z.boolean().optional(),
    actionWasRunning: z.boolean().optional(),
    stillExecuting: z.boolean().optional(),
});
export const JobStopResponse = z.union([JobStopSuccess, JobFailure]);

export const JobRetrySuccess = z.looseObject({
    ok: z.literal(true),
    jobId: z.string().min(1),
    state: z.string().optional(),
    job: JobFrame.optional(),
});
export const JobRetryResponse = z.union([JobRetrySuccess, JobFailure]);

export default {
    JOB_STATES,
    JobState,
    JobFrame,
    JobListRequest,
    JobListResponse,
    JobStopRequest,
    JobStopResponse,
    JobRetryRequest,
    JobRetryResponse,
    JobStateRequest,
    JobChangedPayload,
};
