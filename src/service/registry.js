/**
 * service 层的**通用注册机制** —— 本骨架的两个核心机制之一（另一个是 lint 依赖方向）。
 *
 * ══ 它解决什么问题 ══
 * 联机有双形态（局域网/远程），同一批方法要能换实现而不改调用方。JS 没有接口，于是：
 *   · `defineService(name, methods)` 造一个**门面**（facade）：方法名固定、实现可换；
 *   · 实现由 `registerService(facade, impl)` 在**装配期**注入（见 `logic/assemble.js`）；
 *   · 没注册就调用 ⇒ 抛 `ServiceNotRegisteredError`（带"请去 assemble() 注册"的指引），
 *     而不是 `undefined is not a function`。
 *
 * ══ 为什么门面是"动态生成函数"而不是 class ══
 * 用 class 需要在每个域手写一遍 `this.impl.x(...)`，漏一个方法就变成运行时 TypeError；
 * 这里由方法清单**生成**转发函数，再加一道"实现必须齐全"的注册检查（ServiceContractError），
 * 把"少实现一个方法"从运行期提前到装配期。
 *
 * ══ 纪律 ══
 * · 本文件**只做转发与登记**，不许有业务判断（if 业务分支 → 去 logic）。
 * · 门面不缓存返回值、不做参数校验（校验在 api/ 的 zod 契约，由 controller 调用）。
 * · 未注册时**同步抛**（fail fast）：异步 reject 会把"装配没做"伪装成一个普通的 Promise 失败。
 */

import { ServiceContractError, ServiceNotRegisteredError } from '../model/errors.js';

/**
 * @typedef {Object} ServiceRegistration
 * @property {string} implName 实现名（例如 `board/local`），用于诊断与面板显示
 * @property {Record<string, Function>} impl 实现对象（必须覆盖门面声明的每个方法）
 */

/**
 * 门面对象：方法名 + 一个非枚举的登记信息。
 * 方法本身是转发函数；调用时若没注册就抛。
 *
 * @typedef {Object} ServiceFacade
 * @property {string} __serviceName 服务名（诊断用，非枚举）
 * @property {() => boolean} __isRegistered 是否已注册
 * @property {() => string|null} __implName 已注册的实现名
 */

/** @type {WeakMap<ServiceFacade, ServiceRegistration>} */
const registrations = new WeakMap();

/** @type {Map<string, ServiceFacade>} */
const facadesByName = new Map();

/**
 * 定义一个 service 门面。
 *
 * @param {string} name 服务名（小写、无空格；会出现在错误消息与诊断里）
 * @param {readonly string[]} methods 方法名清单 —— **这就是契约**，实现必须全部覆盖
 * @returns {ServiceFacade} 门面对象；把它 `export` 出去给调用方用
 * @throws {Error} 名字/方法清单不合法，或同名服务已定义
 *
 * @example
 * export const board = defineService('board', ['listJobs', 'countJobs']);
 * // 调用方：await board.listJobs({ state: 'pending' })
 * // 未注册时：ServiceNotRegisteredError（提示去 logic/assemble.js 注册）
 */
export function defineService(name, methods) {
    if (typeof name !== 'string' || name.trim() === '') throw new Error('defineService: name 必须是非空字符串');
    if (!Array.isArray(methods) || methods.length === 0) throw new Error(`defineService(${name}): methods 必须是非空数组`);
    if (facadesByName.has(name)) throw new Error(`defineService(${name}): 同名服务已定义（服务名是全局唯一的）`);

    /** @type {Record<string, Function>} */
    const facade = {};

    for (const method of methods) {
        if (typeof method !== 'string' || method.trim() === '') {
            throw new Error(`defineService(${name}): 方法名必须是非空字符串（收到 ${String(method)}）`);
        }
        if (typeof facade[method] === 'function') throw new Error(`defineService(${name}): 方法名重复 ${method}`);
        facade[method] = (...args) => {
            const reg = registrations.get(facade);
            if (!reg) throw new ServiceNotRegisteredError(name, method);
            return reg.impl[method](...args);
        };
    }

    // 诊断信息用非枚举属性挂上去：`Object.keys(board)` 仍只看到方法名，
    // JSON.stringify / 展开运算符也不会把这些内部字段漏进业务数据里。
    Object.defineProperty(facade, '__serviceName', { value: name, enumerable: false, writable: false });
    Object.defineProperty(facade, '__isRegistered', { value: () => registrations.has(facade), enumerable: false });
    Object.defineProperty(facade, '__implName', {
        value: () => (registrations.has(facade) ? registrations.get(facade).implName : null),
        enumerable: false,
    });

    facadesByName.set(name, facade);
    return /** @type {ServiceFacade} */ (facade);
}

/**
 * 把一个实现注册到门面（**只在装配期调用**，见 `logic/assemble.js`）。
 *
 * @param {ServiceFacade} facade `defineService` 返回的门面
 * @param {Record<string, Function>} impl 实现对象
 * @param {{implName: string}} meta 实现名（必填：错误消息/诊断要能说清"现在用的是哪套实现"）
 * @returns {void}
 * @throws {ServiceContractError} 实现不是对象 / 少方法 / 多方法 / 不是函数
 * @throws {Error} implName 缺失，或该门面已注册过（重复注册会让"到底哪套实现生效"变成运气）
 */
export function registerService(facade, impl, meta) {
    const name = facade && facade.__serviceName;
    if (!name) throw new Error('registerService: 第一个参数必须是 defineService 返回的门面');
    const implName = meta && typeof meta.implName === 'string' ? meta.implName.trim() : '';
    if (implName === '') throw new Error(`registerService(${name}): 必须给 meta.implName（诊断要能说清用的是哪套实现）`);

    if (registrations.has(facade)) {
        throw new Error(`registerService(${name}): 该服务已注册为 ${registrations.get(facade).implName}，拒绝重复注册`);
    }
    if (!impl || typeof impl !== 'object') throw new ServiceContractError(name, `实现必须是对象（收到 ${typeof impl}）`);

    const declared = Object.keys(facade).filter((k) => typeof facade[k] === 'function');
    const missing = declared.filter((m) => typeof impl[m] !== 'function');
    if (missing.length) throw new ServiceContractError(name, `缺少方法：${missing.join(', ')}`);

    const extra = Object.keys(impl).filter((k) => !declared.includes(k) && typeof impl[k] === 'function');
    if (extra.length) {
        // 多实现方法不直接判死，但要吵一声：多半是契约改了名字而门面没同步（或实现抄自旧版本）
        console.warn(`[service] ${name} 的实现 ${implName} 声明了契约外的方法：${extra.join(', ')}（门面不会转发它们）`);
    }

    registrations.set(facade, { implName, impl });
}

/**
 * 该门面是否已注册。
 * @param {ServiceFacade} facade
 * @returns {boolean}
 */
export function isRegistered(facade) {
    return Boolean(facade && registrations.has(facade));
}

/**
 * 诊断快照：全部已定义服务的名字与生效实现（面板/启动日志用）。
 * @returns {{name: string, impl: string|null}[]}
 */
export function describeRegistry() {
    return [...facadesByName.entries()]
        .map(([name, facade]) => ({
            name,
            impl: registrations.has(facade) ? registrations.get(facade).implName : null,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * 解除注册 —— **只给自测/装配回滚用**。
 * 生产路径不许调用：运行中途换实现会让"同一请求走两套逻辑"，是最难查的一类故障。
 * @param {ServiceFacade} facade
 * @returns {boolean} 之前是否注册过
 */
export function __unregisterForTests(facade) {
    const had = Boolean(facade && registrations.has(facade));
    if (had) registrations.delete(facade);
    return had;
}
