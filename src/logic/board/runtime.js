/**
 * board 运行时句柄：由启动装配点绑定，logic/board 的实现按需读取。
 *
 * ★ 为什么用模块级运行时而不是把 handle 塞进 service 注册表：
 *   `openBoard()` 发生在 mindserver 启动阶段，而 service 实现在
 *   `assembleAtStartup()` 时就已注册。用 getter 晚绑定，业务实现才能在
 *   真正调用时拿到当前进程里唯一打开的 board handle，不必让 service 保存一份
 *   可能过期的对象快照。
 *
 * ★ 只允许绑定一个对象：重复绑定同一对象是幂等；不同对象意味着启动路径
 *   出现了第二个写者或上一个 server 没关干净，必须当场失败，不能静默覆盖。
 */

import { LayerError } from '../../model/errors.js';

/** @type {{db: object, dir?: string, path?: string, [key: string]: unknown}|null} */
let boardHandle = null;

/**
 * 绑定当前进程的 board handle。
 *
 * @param {{db: object, dir?: string, path?: string, [key: string]: unknown}} handle `openBoard()` 的返回值
 * @throws {LayerError} handle 为空或当前已绑定到另一个对象
 */
export function bindBoardHandle(handle) {
    if (handle == null || (typeof handle !== 'object' && typeof handle !== 'function')) {
        throw new LayerError(
            'bindBoardHandle(handle) 需要一个已打开的对象：请传 openBoard() 的返回值',
            'BOARD_HANDLE_INVALID',
        );
    }
    if (boardHandle === handle) return;
    if (boardHandle !== null) {
        throw new LayerError(
            'board handle 已绑定到另一个对象，拒绝覆盖：先确认旧 mindserver 已关停并调用 unbindBoardHandle()',
            'BOARD_HANDLE_ALREADY_BOUND',
        );
    }
    boardHandle = handle;
}

/**
 * 读取当前进程的 board handle。
 *
 * @returns {{db: object, dir?: string, path?: string, [key: string]: unknown}}
 * @throws {LayerError} 尚未绑定，错误码固定为 `BOARD_HANDLE_NOT_READY`
 */
export function getBoardHandle() {
    if (boardHandle === null) {
        throw new LayerError(
            'board handle 尚未就绪：请在 mindserver 的 openBoard() 成功后调用 bindBoardHandle(handle)',
            'BOARD_HANDLE_NOT_READY',
        );
    }
    return boardHandle;
}

/** 解绑（测试清理与进程关停使用）；重复调用是幂等的。 */
export function unbindBoardHandle() {
    boardHandle = null;
}

/** 当前是否已绑定 handle（供生命周期代码做无异常判断）。 */
export function isBoardHandleBound() {
    return boardHandle !== null;
}
