/**
 * board:add 的唯一业务实现。
 *
 * 负责补默认值、生成稳定 id、落库并返回 mapper DTO；socket adapter 的技能/参数、
 * 身份、限流与未终结单上限校验仍在其边界完成。
 */

import { insertJobRow, selectJobById } from '../../dao/board.js';
import { BOARD_DEFAULT_MAX_ATTEMPTS } from '../../model/entity/board_job.js';
import { mapBoardRow } from './mapper.js';
import { ALL_STATES, JOB_STATE } from './state.js';

const json = (value) => (value == null ? null : JSON.stringify(value));

let seqCounter = 0;
const ID_SALT = Math.floor(Math.random() * 0x10000).toString(36).padStart(3, '0');

function newId(now) {
    const d = new Date(now);
    const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    seqCounter = (seqCounter + 1) % 10000;
    return `j_${ymd}_${String(seqCounter).padStart(4, '0')}_${ID_SALT}`;
}

function insert(handle, job, id, state, now) {
    insertJobRow(handle.db, [
        id,
        job.kind ?? 'personal',
        job.parentId ?? null,
        job.title ?? null,
        job.skill ?? null,
        json(job.args ?? {}),
        job.why ?? null,
        Number.isFinite(job.priority) ? job.priority : 5,
        job.source ?? null,
        job.assignee ?? null,
        json(job.requires ?? null),
        json(job.claims ?? null),
        state,
        0,
        Number.isFinite(job.maxAttempts) ? job.maxAttempts : BOARD_DEFAULT_MAX_ATTEMPTS,
        null, null,
        json(job.progress ?? null),
        json(job.checkpoint ?? null),
        json(job.result ?? null),
        json(job.interrupted ?? null),
        job.notBefore ?? null,
        job.repeat?.everyMs ?? null,
        json(job.dependsOn ?? null),
        now, now,
    ]);
    return mapBoardRow(selectJobById(handle.db, id));
}

/**
 * @param {{db: object}} handle
 * @param {object} job 已通过 adapter 校验且已归一化的任务
 * @param {{now?: number}} [opts]
 * @returns {object} 落库后的任务视图
 */
export function applyBoardAdd(handle, job, opts = {}) {
    const now = opts.now ?? Date.now();
    const state = job?.state ?? JOB_STATE.READY;
    if (!ALL_STATES.has(state)) throw new Error(`addJob: 非法状态 ${state}`);

    const insertId = job?.id ?? newId(now);
    try {
        return insert(handle, job ?? {}, insertId, state, now);
    } catch (e) {
        if (job?.id || !/UNIQUE constraint failed: jobs\.id/.test(String(e?.message ?? ''))) throw e;
        return insert(handle, job ?? {}, newId(now + 1), state, now);
    }
}

export default applyBoardAdd;
