/**
 * panel job 的 mindserver 运行时绑定。
 *
 * 这里只保存当前进程的 io/连接表/身份解析器，不保存作业状态。
 * 与 board runtime 一样，重复绑定同一对象幂等，绑定不同对象必须报错。
 */

let runtime = null;

export function bindJobRuntime(next) {
    if (!next || typeof next !== 'object') {
        throw new Error('bindJobRuntime 需要一个运行时对象');
    }
    if (runtime === next) return;
    if (runtime !== null) {
        throw new Error('job runtime 已绑定到另一个对象（不同对象）：拒绝覆盖');
    }
    runtime = next;
}

export function getJobRuntime() {
    if (runtime === null) throw new Error('job runtime 尚未绑定：先调用 bindJobRuntime()');
    return runtime;
}

export function unbindJobRuntime() {
    runtime = null;
}

export function isJobRuntimeBound() {
    return runtime !== null;
}
