/**
 * identity 存储运行时的晚绑定点。
 *
 * `assemble()` 在 `mindcraft.js` 启动早期执行，而文件读写原语由 composition root
 * (`mindserver.js`) 注入。因此 local 实现通过本模块在**请求发生前**取得已绑定的原语，
 * 与 board/job 的 runtime 采用了同一条依赖方向：logic 不反过来 import 历史目录。
 */

let runtime = null;

export function bindIdentityRuntime(next) {
    if (!next || typeof next !== 'object') throw new Error('bindIdentityRuntime 需要运行时对象');
    if (runtime && runtime !== next) {
        throw new Error('identity runtime 已绑定到另一个对象，拒绝覆盖：先 unbindIdentityRuntime()');
    }
    runtime = next;
}

export function getIdentityRuntime() {
    if (!runtime) {
        throw new Error('identity runtime 尚未绑定：请在 composition root 注入身份存储原语后调用 bindIdentityRuntime()');
    }
    return runtime;
}

export function unbindIdentityRuntime() {
    runtime = null;
}