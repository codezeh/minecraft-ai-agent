/**
 * terrain 域的 local service 实现。
 *
 * W4a 只承接面板 request-terrain 的转发：agentName 由 knownAgent 收口，时间预算和
 * get-terrain 回执保持原协议；扫描/缓存/SQL 仍在 agent 侧 terrain3d 兼容实现中。
 */

import { NotImplementedError } from '../../model/errors.js';
import { getTerrainRuntime } from './runtime.js';

export function createLocalTerrainImpl(deps) {
    return {
        /**
         * 面板地形查询：controller 已过 zod，service 负责 agent 解析与转发超时。
         * @param {{agentName:string, opts:object}} input
         * @returns {Promise<{kind:'ack',ack:any}|{kind:'unknown_agent'}|{kind:'agent_offline'}
         *   |{kind:'timeout',timeoutMs:number}|{kind:'emit_error',detail:string}>}
         */
        requestTerrain({ agentName, opts } = {}) {
            const rt = getTerrainRuntime();
            const name = typeof rt.knownAgent === 'function' ? rt.knownAgent(agentName) : null;
            if (!name) return Promise.resolve({ kind: 'unknown_agent' });
            const target = rt.connections?.[name];
            if (!target?.socket || target.in_game !== true) {
                return Promise.resolve({ kind: 'agent_offline' });
            }
            const timeoutMs = Number(rt.timeoutMs) > 0 ? Number(rt.timeoutMs) : 30000;
            return new Promise((resolve) => {
                let settled = false;
                let timer = null;
                const finish = (result) => {
                    if (settled) return;
                    settled = true;
                    if (timer) clearTimeout(timer);
                    resolve(result);
                };
                timer = setTimeout(() => finish({ kind: 'timeout', timeoutMs }), timeoutMs);
                try { timer.unref?.(); } catch { /* noop */ }
                try {
                    target.socket.emit('get-terrain', opts ?? {}, (ack) => finish({ kind: 'ack', ack }));
                } catch (e) {
                    finish({ kind: 'emit_error', detail: String(e?.message ?? e) });
                }
            });
        },

        stat(q) {
            throw new NotImplementedError(
                'terrain/local.stat',
                '地形概况读取仍待 DAO 收口（terrain3d 的 SQL 尚未迁入 src/dao/terrain.js）。'
                + `本次入参：${JSON.stringify(q ?? {})}（形态：${deps && deps.mode}）`
            );
        },
    };
}

export default createLocalTerrainImpl;