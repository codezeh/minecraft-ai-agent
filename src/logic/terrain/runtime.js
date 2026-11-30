/**
 * terrain 运行时晚绑定。
 *
 * controller/service 在 mindserver 进程里运行，而 agent 通道与 knownAgent 只在
 * composition root 里可见；因此 local 实现通过本模块在请求发生时取得已绑定的运行时。
 */

let runtime = null;

export function bindTerrainRuntime(next) {
    if (!next || typeof next !== 'object') throw new Error('bindTerrainRuntime 需要运行时对象');
    if (runtime && runtime !== next) {
        throw new Error('terrain runtime 已绑定到另一个对象，拒绝覆盖：先确认旧 mindserver 已关停');
    }
    runtime = next;
}

export function getTerrainRuntime() {
    if (!runtime) throw new Error('terrain runtime 尚未绑定：请在 composition root 注入 agent 通道');
    return runtime;
}

export function unbindTerrainRuntime() {
    runtime = null;
}