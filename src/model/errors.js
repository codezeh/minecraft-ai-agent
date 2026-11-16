/**
 * 分层骨架的**共享错误类型**。
 *
 * ★ 为什么放在 model/ 而不是别处：依赖方向规则（`mindcraft/eslint.config.js` 的
 *   `no-restricted-imports`，见 ADR-0002）里，`model/` 是**唯一任何层都能 import** 的目录
 *   （entity/dto 是纯数据，没有依赖、没有副作用）。错误类型同样是"纯声明、零依赖"，
 *   放这里才能让 dao/、api/、service/、logic/、controller/ 都用同一个错误类，
 *   而不必为了一个 Error 类去打破层序。
 *
 * 约定：这些是**流程控制用的类型**，不是业务错误的全部。业务语义错误（例如"任务已被领取"）
 * 应由各域自己定义（放 `api/` 的契约里），不要往这里塞。
 */

/** 所有分层错误的基类：带稳定的 `code`，方便 controller 映射成协议错误码而不必匹配字符串。 */
export class LayerError extends Error {
    /**
     * @param {string} message 人读的消息（要能直接贴进日志/面板）
     * @param {string} code 稳定的机器码（大写下划线）
     */
    constructor(message, code) {
        super(message);
        this.name = new.target.name;
        this.code = code;
    }
}

/**
 * 「这一层还没有实现」—— 骨架期的**正常状态**，不是 bug。
 *
 * ★ 为什么单独一个类型：远程形态（`logic/<domain>/remote.js`）在本轮只有占位，
 *   调用它会抛这个错误。有了独立类型，调用方/测试可以 `err.code === 'NOT_IMPLEMENTED'`
 *   精确区分「没实现」与「实现里出错了」，而不是靠正则匹配错误文本。
 */
export class NotImplementedError extends LayerError {
    /**
     * @param {string} what 哪个能力（例如 `board.local.listJobs`）
     * @param {string} why 为什么还没实现 + 该去哪儿看（迁移落点、缺什么前置条件）
     */
    constructor(what, why) {
        super(`${what} 尚未实现：${why}`, 'NOT_IMPLEMENTED');
        this.what = what;
        this.why = why;
    }
}

/**
 * 调用了**还没注册实现**的 service。
 *
 * ★ 这是骨架里最容易踩的坑，所以错误文本要能自解释：
 *   「service X 未注册，请在启动装配处 register」—— 看到这句话的人应该立刻想到
 *   `logic/assemble.js` 的 `assemble()` 没被调用（或调用时 mode 选错）。
 */
export class ServiceNotRegisteredError extends LayerError {
    /**
     * @param {string} service service 名（例如 `board`）
     * @param {string} method 被调用的方法名
     */
    constructor(service, method) {
        super(
            `service ${service} 未注册，请在启动装配处 register（logic/assemble.js 的 assemble()）`
            + `——本次调用的是 ${service}.${method}()`,
            'SERVICE_NOT_REGISTERED'
        );
        this.service = service;
        this.method = method;
    }
}

/**
 * 注册的实现与门面声明的**方法清单对不上**（少方法/多方法/不是对象）。
 *
 * ★ 为什么要在这里判死：JS 没有接口检查，若允许"少实现一个方法"，那么缺的那个方法会在
 *   很久以后被调用时才炸（而且报的是 TypeError: not a function，与"忘记注册"看起来一样）。
 *   装配期一次性对齐，故障就暴露在启动而不是生产流量里。
 */
export class ServiceContractError extends LayerError {
    /**
     * @param {string} service service 名
     * @param {string} detail 具体哪条对不上（已拼好的人读文本）
     */
    constructor(service, detail) {
        super(`service ${service} 的实现与契约不符：${detail}`, 'SERVICE_CONTRACT_MISMATCH');
        this.service = service;
        this.detail = detail;
    }
}
