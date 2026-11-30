/**
 * F-EXEC-101 / F-EXEC-204：任务脚本里斜杠命令的唯一 sink 闸。
 *
 * 纯分类器在 src/logic/tasks/chat_policy.js；本文件负责注入 permissions 白名单，
 * 并保留 bot.chat 的安装/卸载与运行期开关。
 */
import { slashVerdict, LEVEL } from '../permissions.js';
import { classifyTaskChat as classifyWithPorts } from '../../logic/tasks/chat_policy.js';

/** 运行期开关：允许任务脚本发作弊类斜杠命令（默认关）。 */
export function taskCheatsAllowed() {
    return process.env.ALLOW_TASK_CHEATS === '1';
}

/**
 * @param {string} text
 * @param {{allowCheats?: boolean}} [opts]
 * @returns {{ok:boolean, command:string|null, cheat:boolean, reason:string}}
 */
export function classifyTaskChat(text, opts = {}) {
    return classifyWithPorts(text, {
        ...opts,
        level: LEVEL.OWNER,
        slashVerdict,
        allowCheats: opts.allowCheats ?? taskCheatsAllowed(),
    });
}

const GUARD_KEY = Symbol.for('mindcraft.taskChatGuard');

/** 这个 bot 上装了闸吗。 */
export function isTaskChatGuardInstalled(bot) {
    return !!(bot && bot[GUARD_KEY]);
}

/** 在 bot 上装 sink 级闸（幂等：重复调用不会套两层）。 */
export function installTaskChatGuard(bot, { onBlocked } = {}) {
    if (!bot || typeof bot.chat !== 'function') return false;
    if (bot[GUARD_KEY]) return false;

    const original = bot.chat.bind(bot);
    const wrapped = (message, ...rest) => {
        const verdict = classifyTaskChat(message);
        if (!verdict.ok) {
            const detail = `[F-EXEC-101] 拦住任务脚本的斜杠命令：${verdict.reason}`;
            console.error(detail);
            try { onBlocked?.(verdict, message); } catch { /* 记录失败不能挡住主流程 */ }
            return;   // **不发出去**
        }
        return original(message, ...rest);
    };
    bot[GUARD_KEY] = { original };
    bot.chat = wrapped;
    return true;
}

/** 撤掉闸（恢复原 bot.chat）。任务流程结束时调用。 */
export function uninstallTaskChatGuard(bot) {
    if (!bot || !bot[GUARD_KEY]) return false;
    bot.chat = bot[GUARD_KEY].original;
    delete bot[GUARD_KEY];
    return true;
}