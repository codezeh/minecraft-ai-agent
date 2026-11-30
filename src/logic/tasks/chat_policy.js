/**
 * Task slash-command classification.
 *
 * Pure decision logic: the concrete slash whitelist is injected as a port so this
 * module does not import agent permissions or bot runtime.
 */

/**
 * @param {string} text
 * @param {{allowCheats?: boolean, level?: string, slashVerdict?: Function}} opts
 * @returns {{ok:boolean, command:string|null, cheat:boolean, reason:string}}
 */
export function classifyTaskChat(text, opts = {}) {
    const s = String(text ?? '');
    const allowCheats = opts.allowCheats === true;

    if (!s.trimStart().startsWith('/')) {
        return { ok: true, command: null, cheat: false, reason: '普通聊天（非斜杠），不归本闸管' };
    }

    if (typeof opts.slashVerdict !== 'function') {
        throw new Error('classifyTaskChat 需要 slashVerdict port');
    }

    const v = opts.slashVerdict(s, { level: opts.level, cheat: true });
    if (!v.allowed) {
        return { ok: false, command: v.name, cheat: true, reason: v.why };
    }
    const isCheat = v.entry?.cheat === true;
    if (isCheat && !allowCheats) {
        return {
            ok: false, command: v.name, cheat: true,
            reason: `${v.name} 是作弊命令，任务脚本需要 ALLOW_TASK_CHEATS=1 才允许`,
        };
    }
    return { ok: true, command: v.name, cheat: isCheat, reason: v.why };
}