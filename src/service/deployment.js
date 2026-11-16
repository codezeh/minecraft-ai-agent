/**
 * 部署形态的**纯判据**（service 层，零 I/O、零副作用）。
 *
 * ══ 为什么这段判断要单独放在 service/ 而不是直接写进 logic/assemble.js ══
 * 「合法形态有哪些」不是一个域的业务，它是**两形态共同承认的契约事实**：
 *   · `api/connection.js` 的 `DeploymentModeSchema` 是它的**单一真源**（zod 枚举）；
 *   · 选择器（`logic/assemble.js`）要用它判配置合法性；
 *   · 自测/脚本/面板诊断也要用它，而不该各自手写一份 `['local','remote'].includes(...)`。
 * 手写第二份的后果很具体：将来加第三种形态（例如 `lan`）时，只改了一处，
 * 另一处会把合法值判成非法 —— 而这属于"配置没生效"里最难查的一类。
 *
 * ══ 为什么不放 api/ ══
 * `api/` 是**协议契约**（入参/出参形状、事件名），它的消费者是 controller 与前端生成器；
 * 本文件是**装配期的判据**，消费者是 logic/assemble.js。放 service/ 的好处是
 * 依赖方向天然正确（`logic → service → api`），且 service 层本就"只声明能力、不做 I/O"。
 *
 * ══ 纪律 ══
 * 本文件不许读文件、不许读 process.env、不许注册服务 —— 它只回答"这个值合不合法"。
 * 值从哪儿来（config/network.json、环境变量、显式入参）是 `logic/assemble.js` 的事。
 */

import { DeploymentModeSchema } from '../api/connection.js';

/**
 * 合法形态常量。
 *
 * ★ 用 `Object.freeze` 而不是普通对象：这玩意儿会被各层 import 后当判据用，
 *   任何一处 `DEPLOYMENT_MODES.LOCAL = 'lan'` 的意外赋值都会让全进程的判据一起漂。
 *
 * @type {{LOCAL: 'local', REMOTE: 'remote'}}
 */
export const DEPLOYMENT_MODES = Object.freeze({
    LOCAL: 'local',
    REMOTE: 'remote',
});

/** 合法取值的**有序**清单（错误消息里按这个顺序念给人听）。 */
export const DEPLOYMENT_MODE_VALUES = Object.freeze(Object.values(DEPLOYMENT_MODES));

/**
 * 形态的结论来源（排查"配置为什么没生效"看这个）。
 *
 * · `explicit` —— 调用方显式传入（自测/脚本）
 * · `env`      —— 环境变量 `MINDCRAFT_DEPLOY_MODE`
 * · `config`   —— `config/network.json` 的 `deployment.mode`
 * · `default`  —— 以上都没有（或值非法被回落）⇒ local
 *
 * ★ `default` 同时承担"回落"的语义：**非法值与缺失值都落到这里**，
 *   区别写在 `warnings` 与 `reason` 里。为什么不给"非法"单开一个 source：
 *   source 是给排查用的**分类轴**（"这个值从哪条通路来"），不是"这次成功没有"；
 *   把失败与否混进 source 会让 `source === 'config'` 这类判断变得不可靠。
 */
export const DEPLOYMENT_SOURCES = Object.freeze({
    EXPLICIT: 'explicit',
    ENV: 'env',
    CONFIG: 'config',
    DEFAULT: 'default',
});

/**
 * 这个值是不是合法形态。
 *
 * ★ 判据本身**委托给 api 契约**（zod 枚举的 `safeParse`），不在这里重抄一遍字面量：
 *   契约是单一真源，重抄一份就等于埋一处必然漂移。
 *
 * @param {unknown} value 待判定的值
 * @returns {boolean}
 */
export function isDeploymentMode(value) {
    return typeof value === 'string' && DeploymentModeSchema.safeParse(value).success;
}

/**
 * 合法取值的**人读**表述（错误消息用，避免各调用点自己拼）。
 * @returns {string} 例如 `"local" 或 "remote"`
 */
export function describeDeploymentModes() {
    return DEPLOYMENT_MODE_VALUES.map((m) => `"${m}"`).join(' 或 ');
}

/**
 * "配置里到底有没有声明形态"这件事的三种状态（**F3**，2026-11-16 收口清单）。
 *
 * ★ 为什么必须区分（这就是 F3 的要害）：
 *   · `absent`  —— 没有 `deployment` 段，或段里没有 `mode` 键。**这是正常默认**：
 *     绝大多数部署（含本仓 `config/network.json`）根本不写这一段，写不写都是 local。
 *     把它当异常报警告，等于**把默认配置当成故障**，每次启动刷一行噪音，
 *     最后所有人对警告免疫（连同真正该看的警告一起）。
 *   · `blank`   —— 写了 `deployment` / 写了 `mode` 但值是空的（`""`/`null`），
 *     或 `deployment` 根本不是对象。**这是配置写坏了**：有人本想配却没填对，必须警告。
 *   · `declared` —— 有非空值（合不合法由 `isDeploymentMode` 判）。合法 ⇒ 正常生效；
 *     非法 ⇒ 一行警告 + 回落 local。
 *
 * ★ 为什么放在 service/ 而不是塞进 assemble.js 的 if 链：
 *   它是**判据**（"配置声明了什么"），与 `isDeploymentMode`（"这个值合不合法"）同层同源。
 *   打印/告警是 `logic/assemble.js` 的事。混在一起以后，加第三种形态时要改两处判断。
 */
export const DEPLOYMENT_DECLARATION = Object.freeze({
    ABSENT: 'absent',
    BLANK: 'blank',
    DECLARED: 'declared',
});

/**
 * 读出 `config/network.json` 里**声明了什么形态**（纯函数，零 I/O）。
 *
 * @param {unknown} networkConfig 已解析的配置对象（可能是 null / 任意脏值）
 * @returns {{state: 'absent'|'blank'|'declared', value: unknown}} `value` 只在 declared/blank 有意义
 */
export function inspectDeploymentDeclaration(networkConfig) {
    const isObject = networkConfig && typeof networkConfig === 'object' && !Array.isArray(networkConfig);
    const deployment = isObject ? networkConfig.deployment : undefined;

    // 没有这个段（最常见）⇒ 正常默认，不是问题
    if (deployment === undefined || deployment === null) {
        return { state: DEPLOYMENT_DECLARATION.ABSENT, value: undefined };
    }
    // 写了但写成了非对象（`"deployment": "local"`）⇒ 写坏了
    if (typeof deployment !== 'object' || Array.isArray(deployment)) {
        return { state: DEPLOYMENT_DECLARATION.BLANK, value: deployment };
    }
    // 段存在但没有 mode 键 ⇒ 与"没写这一段"等价（写别的东西是允许的：未来可能加别的开关）
    if (!Object.prototype.hasOwnProperty.call(deployment, 'mode')) {
        return { state: DEPLOYMENT_DECLARATION.ABSENT, value: undefined };
    }
    const mode = deployment.mode;
    // 写了 mode 但值是空 ⇒ 写坏了（`hasOwnProperty` 说明**有人明确写过这个键**）
    if (mode === undefined || mode === null || mode === '') {
        return { state: DEPLOYMENT_DECLARATION.BLANK, value: mode };
    }
    return { state: DEPLOYMENT_DECLARATION.DECLARED, value: mode };
}

export default {
    DEPLOYMENT_MODES,
    DEPLOYMENT_MODE_VALUES,
    DEPLOYMENT_SOURCES,
    DEPLOYMENT_DECLARATION,
    isDeploymentMode,
    describeDeploymentModes,
    inspectDeploymentDeclaration,
};
