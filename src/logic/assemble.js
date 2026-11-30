/**
 * **装配点**：启动时按部署形态选实现并注册到 service 门面。
 *
 * ══ 为什么装配点放在 logic/ 而不是 service/ ══
 * 装配要 import 具体实现（`logic/<domain>/local.js`）。若把它放进 `service/`，
 * 就变成 `service → logic` 的依赖 —— 而依赖方向规则明确禁止（service 只能 import model/api）。
 * 那会让 service 层反向依赖实现细节，双形态立刻退化成"service 里写死 local"。
 * 放 logic/ 则方向天然正确：`logic → service`（注册）＋ `logic → logic`（实现），
 * 且装配是一次性的启动动作，本来就属于"业务编排"。
 *
 * ══ 形态从哪来（优先级，从高到低）══
 *   1. 调用方显式传 `mode`（自测/脚本用）—— source = 'explicit'
 *   2. 环境变量 `MINDCRAFT_DEPLOY_MODE`      —— source = 'env'
 *   3. `config/network.json` 的 `deployment.mode` —— source = 'config'
 *   4. 默认 `local`                            —— source = 'default'
 *
 * ★ 关于第 3 条的现实情况（别被文件名骗了）：`config/network.json` 现在**没有**
 *   `deployment` 字段 —— 它描述的是 Minecraft 服务端的监听/准入（bind / whiteList /
 *   onlineMode），**不等于**面板与 MC 的拓扑形态。所以：
 *     · 有 `deployment.mode` 就用它（这是给未来的显式开关，加了就生效）；
 *     · **不从 `bind` 猜形态**。bind=localhost 只能说明"别的机器连不进来"，
 *       推不出"面板在远端"或"面板在本机"，猜出来的值会让排查时看到假结论。
 *     · 因此当下真实生效的只有 1/2/4，而默认 local 与现状（bind=localhost）一致。
 *
 * ══ P3（2026-11-16）改动：非法值由"抛"改为"回落 local + 单行警告" ══
 * 原行为：`deployment.mode` 写成 `lan` 之类 ⇒ 直接抛，装配失败。
 * 现行为：**写错的值 ⇒ 回落 local + 一行警告**，绝不阻断启动。
 *
 * 为什么反过来（这与 r11 SEC-02「缺 Node 就明确失败」方向相反，别混）：
 *   · SEC-02 是**安全收敛**：判据不明时继续跑等于把高危入口打开，必须炸；
 *   · 这里是**可用性回落**：形态是一个可选开关，缺省态（local）就是现状，
 *     为一个写错的开关位让整个面板起不来，代价远大于收益。
 * 代价必须被明确抵掉 —— 所以**写错不是静默的**：
 *   ① 写错/非法时 push 一行 warnings（启动日志按「[deploy] 警告：…」打印）；
 *   ② 启动时打印「当前形态：local/remote」；形态与来源都能在日志里一眼看到。
 *
 * ══ F3（2026-11-16 收口清单）：**"没写" 与 "写错" 不是一回事** ══
 * 上一版把两者都当"回落"，于是"本仓 config/network.json 没有 deployment 段"
 * 这种**正常默认**也每次启动打一行警告 —— 默认配置被当成故障，警告随即贬值。
 * 现在（判据在 `service/deployment.js` 的 `inspectDeploymentDeclaration`）：
 *   · 没有 `deployment` 段 / 段里没有 `mode` / 配置文件根本不存在 ⇒ **静默**走 local（正常默认）；
 *   · `mode` 写了但非法（`"xxx"`）或为空/形状不对 ⇒ **一行警告**（真的配错了）；
 *   · `mode` 合法 ⇒ 生效，不叫警告；
 *   · 文件在但读坏了（坏 JSON / 不是对象 / I/O 错）⇒ **一行警告**（环境或文件坏了）。
 * 也就是说：**警告只留给"有人写错了"或"东西坏了"**，默认值不再占用注意力。
 *
 * ★ 显式传入的 `mode` 仍然**抛**（不回落）：那不是配置，是代码/自测入参。
 *   静默回落会让"我明明传了 remote 却测了 local"变成一种悄悄发生的假通过。
 *
 * ══ 运行中不变 ══
 * 形态在**启动时决定一次**：`assembleAtStartup()` 记忆化，后续调用直接返回同一结论，
 * 不重新读配置、不重新注册。运行中途换实现会让"同一请求走两套逻辑"，是最难查的一类故障。
 */

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

import { describeRegistry, registerService, __unregisterForTests as unregisterForTests } from '../service/registry.js';
import { board } from '../service/board.js';
import { terrain } from '../service/terrain.js';
import { connection } from '../service/connection.js';
import { job } from '../service/job.js';
import { identity } from '../service/identity.js';
import { config } from '../service/config.js';
import { DEPLOYMENT_MODES, describeDeploymentModes, isDeploymentMode, inspectDeploymentDeclaration, DEPLOYMENT_DECLARATION } from '../service/deployment.js';

import { createLocalBoardImpl } from './board/local.js';
import { createRemoteBoardImpl } from './board/remote.js';
import { createLocalTerrainImpl } from './terrain/local.js';
import { createRemoteTerrainImpl } from './terrain/remote.js';
import { createLocalConnectionImpl } from './connection/local.js';
import { createRemoteConnectionImpl } from './connection/remote.js';
import { createLocalJobImpl } from './job/local.js';
import { createRemoteJobImpl } from './job/remote.js';
import { createLocalConfigImpl } from './config/local.js';
import { createRemoteConfigImpl } from './config/remote.js';
import { createLocalIdentityImpl } from './identity/local.js';
import { createRemoteIdentityImpl } from './identity/remote.js';

/**
 * 部署形态常量（**单一真源在 `service/deployment.js`**，这里只做本模块的入口再导出，
 * 免得历史调用点 `import { DEPLOYMENT_MODES } from './assemble.js'` 断掉）。
 * @type {{LOCAL: 'local', REMOTE: 'remote'}}
 */
export { DEPLOYMENT_MODES };

/** 环境变量名（覆盖配置文件；运维临时切形态不必改文件）。 */
export const ENV_DEPLOY_MODE = 'MINDCRAFT_DEPLOY_MODE';

/** 仓库根 `config/network.json` 的默认位置（本文件在 mindcraft/src/logic/，向上 3 层是仓库根）。 */
export const DEFAULT_NETWORK_CONFIG_URL = new URL('../../../config/network.json', import.meta.url);

/**
 * @typedef {Object} ResolvedDeployment
 * @property {'local'|'remote'} mode 生效形态
 * @property {'explicit'|'env'|'config'|'default'} source 结论来源（排查"配置没生效"看这个）
 * @property {string} reason 人读解释（可直接贴日志/面板）
 * @property {string[]} warnings 回落原因/配置矛盾等告警（空数组 = 无）
 */

/**
 * 解析部署形态（**纯函数**：不读文件、不注册、无副作用，便于测试）。
 *
 * 取值顺序：显式 mode → 环境变量 → `config/network.json` 的 `deployment.mode` → 默认 local。
 * 任何一路**缺失或非法**都继续往下/回落到 local，并在 warnings 里留一行原因。
 *
 * @param {Object} [input]
 * @param {NodeJS.ProcessEnv} [input.env] 环境变量表（默认 process.env）
 * @param {object|null} [input.networkConfig] 已解析的 config/network.json（默认 null = 没有）
 * @param {'local'|'remote'} [input.mode] 显式指定（最高优先级；非法则抛，见下）
 * @param {boolean} [input.configUnavailable] 配置文件本身读不到/不是对象
 *        （此时"未设置 deployment.mode"的警告已经由 `loadNetworkConfig` 给过，
 *         这里不再重复 —— 一次回落只留**一行**警告，不然日志里全是同一件事）
 * @returns {ResolvedDeployment}
 * @throws {Error} **显式传入的** mode 非法 —— 那是代码/自测入参，不回落。
 *         配置/环境变量非法**不抛**：回落 local + warnings（可用性优先，见文件头）。
 */
export function resolveDeploymentMode(input = {}) {
    const env = input.env || process.env;
    const networkConfig = input.networkConfig || null;
    const configUnavailable = input.configUnavailable === true;

    /** @type {string[]} */
    const warnings = [];
    const hasValue = (v) => v !== undefined && v !== null && v !== '';

    /** 友好地念一个非法值（`null`/`123` 混在两个合法字符串里最容易看岔）。 */
    const showValue = (v) => (typeof v === 'string' ? `"${v}"` : JSON.stringify(v) ?? String(v));

    const explicit = input.mode;
    const fromEnv = env[ENV_DEPLOY_MODE];
    // ★ F3：配置里"声明了什么"由 service/deployment.js 的判据回答（absent/blank/declared），
    //   本函数只负责"这个结论该不该报警"和"回落成什么"。判据与打印分开，理由见那边的注释。
    const declaration = inspectDeploymentDeclaration(networkConfig);
    const fromConfig = declaration.state === DEPLOYMENT_DECLARATION.DECLARED ? declaration.value : undefined;

    /** @type {{mode: 'local'|'remote', source: 'explicit'|'env'|'config'|'default', reason: string}} */
    let resolved;

    /** 回落：形态取 local，并留**一行**警告（source 记 default，见 service/deployment.js 的说明）。 */
    const fallback = (warning, reason) => {
        warnings.push(warning);
        return { mode: DEPLOYMENT_MODES.LOCAL, source: 'default', reason };
    };

    if (hasValue(explicit)) {
        // ★ 显式入参非法 ⇒ 抛（不回落）：静默回落会让自测"以为测了 remote"却测了 local。
        if (!isDeploymentMode(explicit)) {
            throw new Error(
                `显式传入的 mode 非法：${showValue(explicit)}（只接受 ${describeDeploymentModes()}）。`
                + '这是调用方代码错误，不做回落 —— 静默回落会让自测误以为切换生效了。'
            );
        }
        resolved = {
            mode: explicit,
            source: 'explicit',
            reason: '调用方显式指定形态（自测/脚本）',
        };
    } else if (hasValue(fromEnv)) {
        if (isDeploymentMode(fromEnv)) {
            resolved = {
                mode: /** @type {'local'|'remote'} */ (fromEnv),
                source: 'env',
                reason: `由环境变量 ${ENV_DEPLOY_MODE} 指定`,
            };
        } else {
            resolved = fallback(
                `环境变量 ${ENV_DEPLOY_MODE} 的值非法：${showValue(fromEnv)}（只接受 ${describeDeploymentModes()}）`
                + '⇒ 已回落 local；请改正该变量或删掉它',
                `环境变量 ${ENV_DEPLOY_MODE} 值非法 ⇒ 回落 local（详见 warnings）`
            );
        }
    } else if (declaration.state === DEPLOYMENT_DECLARATION.DECLARED) {
        if (isDeploymentMode(fromConfig)) {
            resolved = {
                mode: /** @type {'local'|'remote'} */ (fromConfig),
                source: 'config',
                reason: '由 config/network.json 的 deployment.mode 指定',
            };
        } else {
            resolved = fallback(
                `config/network.json 的 deployment.mode 非法：${showValue(fromConfig)}`
                + `（只接受 ${describeDeploymentModes()}）⇒ 已回落 local；请改正该字段`,
                'config/network.json 的 deployment.mode 值非法 ⇒ 回落 local（详见 warnings）'
            );
        }
    } else if (declaration.state === DEPLOYMENT_DECLARATION.BLANK) {
        // ★ F3：**写了但没写对**（`mode: ""` / `deployment: "local"` 之类）—— 这是真的配置错误，
        //   与"根本没写这一段"（正常默认，静默）必须分开，否则默认配置会被当成故障。
        resolved = fallback(
            `config/network.json 的 deployment 写坏了：期望 { mode: ${describeDeploymentModes()} }，`
            + `实际是 ${showValue(declaration.value)} ⇒ 已回落 local；请补全 deployment.mode 或删掉该字段`,
            'config/network.json 的 deployment.mode 为空/形状不对 ⇒ 回落 local（详见 warnings）'
        );
    } else if (configUnavailable) {
        // 配置文件读不到 / 不是对象 ⇒ loadNetworkConfig 已经给过一行警告，这里不再重复。
        resolved = {
            mode: DEPLOYMENT_MODES.LOCAL,
            source: 'default',
            reason: 'config/network.json 不可用（原因见 warnings）⇒ 默认 local',
        };
    } else {
        // ★ F3：**正常默认，静默**。
        //   原来这里 push 一行「未设置部署形态 ⇒ 回落 local」，可本仓 config/network.json
        //   本来就没有 deployment 段 —— 等于每次启动都把默认配置报成异常。
        //   默认值不是警告：只有"写错了"（上面的非法/空白）才值得占用注意力。
        //   仍保留 reason（诊断/面板可读），但不再进 warnings。
        resolved = {
            mode: DEPLOYMENT_MODES.LOCAL,
            source: 'default',
            reason: `未声明部署形态（config/network.json 无 deployment.mode，环境变量 ${ENV_DEPLOY_MODE} 也未设置）`
                + '⇒ 默认 local（默认值，不是异常）',
        };
    }

    // ── 矛盾检查：只告警，不抛（见文件头「配置自相矛盾时怎么办」）──
    const mainBind = networkConfig && networkConfig.servers && networkConfig.servers.main
        ? networkConfig.servers.main.bind
        : undefined;
    if (resolved.mode === DEPLOYMENT_MODES.REMOTE && mainBind === 'localhost') {
        warnings.push(
            'deployment.mode=remote，但 config/network.json 的 servers.main.bind=localhost：'
            + '本机 Minecraft 服务端只监听回环，远程形态基本不可用。'
            + '（注意 bind 只描述服务端监听，用它推形态是不合法的 —— 这里只做矛盾提示，不覆盖 mode）'
        );
    }

    return { ...resolved, warnings };
}

/**
 * 读 `config/network.json`。
 *
 * 读不到**不抛**：这份配置是"可选的形态开关"，不是启动必需品；缺文件时按 default 走
 * —— 让"为什么是 local"有据可查（看 `resolveDeploymentMode` 的 reason），而不是悄悄降级。
 *
 * ★ F3（2026-11-16）：**文件不存在 ⇒ 不警告**。
 *   原来 ENOENT 会 push 一行「找不到 …/config/network.json ⇒ 按默认形态（local）处理」。
 *   但"没有这个文件"是**正常默认态**（很多部署根本不带这份配置），把它报成警告就是
 *   把默认值当异常 —— 与本次刚清掉的 `[deploy] 警告：未设置部署形态` 是同一类噪音。
 *   **仍然警告**的是"文件在、但读坏了"：坏 JSON / 不是对象 / 权限或 I/O 失败 ——
 *   那是有人写错或环境坏了，必须让人看见。
 *
 * @param {URL|string} [url] 配置文件位置（默认仓库根 config/network.json）
 * @returns {{config: object|null, warnings: string[]}}
 */
export function loadNetworkConfig(url = DEFAULT_NETWORK_CONFIG_URL) {
    const warnings = [];
    try {
        const p = url instanceof URL ? url : pathToFileURL(String(url));
        const raw = fs.readFileSync(p, 'utf8');
        const config = JSON.parse(raw);
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
            warnings.push('config/network.json 解析结果不是对象 ⇒ 当作没有配置，回落 local');
            return { config: null, warnings };
        }
        return { config, warnings };
    } catch (err) {
        // ★ 文件不存在 = 默认态（静默）；其它错误 = 真的坏了（警告）
        if (err && err.code === 'ENOENT') {
            return { config: null, warnings };
        }
        const msg = `读 config/network.json 失败（${err && err.message}）⇒ 按默认形态（local）处理`;
        warnings.push(msg);
        return { config: null, warnings };
    }
}

/**
 * @typedef {Object} AssembleResult
 * @property {'local'|'remote'} mode 生效形态
 * @property {'explicit'|'env'|'config'|'default'} source
 * @property {string} reason
 * @property {string[]} warnings
 * @property {{name: string, impl: string|null}[]} registry 装配后的登记快照
 */

/**
 * 装配：按形态选实现并注册所有 service。
 *
 * ★ 幂等性：**不幂等，且有意如此**。重复调用会因"服务已注册"抛错 —— 启动期被调用两次
 *   说明有两处装配入口在抢，那正是要暴露的缺陷（静默覆盖会让"到底哪套实现生效"变成运气）。
 *   自测需要重复装配时，显式先调 `__resetAssemblyForTests()`；
 *   启动路径请用 `assembleAtStartup()`（记忆化 + 不抛）。
 *
 * @param {Object} [options]
 * @param {NodeJS.ProcessEnv} [options.env] 环境变量表（默认 process.env）
 * @param {object|null} [options.networkConfig] 已解析配置；不传则自行读 config/network.json
 * @param {URL|string} [options.networkConfigUrl] 配置文件位置（自测用最小夹具；默认仓库根那份）
 * @param {'local'|'remote'} [options.mode] 显式指定形态
 * @param {Array<{facade: object, factory: Function, domain: string}>} [options.services]
 *        自定义服务清单（自测用：可只装一个域）。默认装配 board/terrain/connection 三个域。
 * @returns {AssembleResult}
 * @throws {Error} 显式 mode 非法、或服务重复注册（含"装配被调了两次"）
 */
export function assemble(options = {}) {
    const env = options.env || process.env;

    /** @type {string[]} */
    const preWarnings = [];
    let networkConfig = options.networkConfig;
    /** 配置文件本身是否不可用（读不到/坏 JSON/不是对象）—— 决定要不要再补一行"未设置"的警告 */
    let configUnavailable = false;
    if (networkConfig === undefined) {
        const loaded = loadNetworkConfig(options.networkConfigUrl || DEFAULT_NETWORK_CONFIG_URL);
        networkConfig = loaded.config;
        preWarnings.push(...loaded.warnings);
        configUnavailable = loaded.config === null;
    }

    const resolved = resolveDeploymentMode({ env, networkConfig, mode: options.mode, configUnavailable });
    // ★ 冻结：装配后形态是**只读结论**。任何下游想改它只能重新装配（有意的门槛）。
    const deps = Object.freeze({
        mode: resolved.mode,
        source: resolved.source,
        reason: resolved.reason,
        networkConfig: networkConfig || null,
    });

    const isRemote = resolved.mode === DEPLOYMENT_MODES.REMOTE;
    /** 默认服务清单：每个域一对 (门面, 实现工厂)。形态在**这里**一次性二选一。 */
    const defaultServices = [
        { domain: 'board', facade: board, factory: isRemote ? createRemoteBoardImpl : createLocalBoardImpl },
        { domain: 'terrain', facade: terrain, factory: isRemote ? createRemoteTerrainImpl : createLocalTerrainImpl },
        { domain: 'connection', facade: connection, factory: isRemote ? createRemoteConnectionImpl : createLocalConnectionImpl },
        { domain: 'job', facade: job, factory: isRemote ? createRemoteJobImpl : createLocalJobImpl },
        { domain: 'config', facade: config, factory: isRemote ? createRemoteConfigImpl : createLocalConfigImpl },
        { domain: 'identity', facade: identity, factory: isRemote ? createRemoteIdentityImpl : createLocalIdentityImpl },
    ];
    const services = options.services || defaultServices;

    for (const entry of services) {
        const impl = entry.factory(deps);
        registerService(entry.facade, impl, { implName: `${entry.domain}/${resolved.mode}` });
    }

    return {
        mode: resolved.mode,
        source: resolved.source,
        reason: resolved.reason,
        warnings: [...preWarnings, ...resolved.warnings],
        registry: describeRegistry(),
    };
}

/**
 * 启动日志的那一行（**纯函数**，便于自测断言、也便于面板显示同一句话）。
 *
 * 形如：`[deploy] 当前形态：local（来源：default；实现：board/local, connection/local, terrain/local）`
 *
 * ★ 为什么把"来源"和"实现"都塞进同一行：用户/运维看到的就是这一行，
 *   要能独立回答三件事 ——「现在是哪种形态」「这个结论凭什么」「实际装的是哪套实现」。
 *   分三行打印时，日志一滚就只剩第一行可见。
 *
 * @param {AssembleResult} result `assemble()` 的返回
 * @returns {string}
 */
export function formatDeploymentLine(result) {
    const impls = (result.registry || [])
        .map((r) => r.impl || `${r.name}/未注册`)
        .join(', ');
    return `[deploy] 当前形态：${result.mode}（来源：${result.source || 'unknown'}；实现：${impls || '无'}）`;
}

/** 上一次 `assembleAtStartup()` 的结论（运行中不变；未装配过为 null）。 */
let startupResult = null;

/** 归一化 logger（自测注入假 logger 用；缺方法就退回 console，绝不因为日志炸启动）。 */
function normalizeLogger(logger) {
    const l = logger || {};
    return {
        log: typeof l.log === 'function' ? (...a) => l.log(...a) : (...a) => console.log(...a),
        warn: typeof l.warn === 'function' ? (...a) => l.warn(...a) : (...a) => console.warn(...a),
    };
}

/**
 * **启动路径专用**的装配：记忆化 + 打印形态 + 绝不抛。
 *
 * 与 `assemble()` 的分工（两者都在，因为用途不同）：
 *   · `assemble()`      —— 严格版：重复注册/显式非法都抛。给自测与脚本用，错了要立刻知道；
 *   · `assembleAtStartup()` —— 可用性版：形态已定就不再重新装配；任何意外错误只警告不抛。
 *
 * 为什么启动版必须"不抛"：装配在面板启动路径上。一个写错的开关位或一次
 * 重复装配，不该让用户连面板都打不开 —— 真没装上的后果是**调用 service 时**
 * 抛 `ServiceNotRegisteredError`（消息里直接写"去 assemble() 注册"），既明确又晚得有限。
 *
 * @param {Object} [options] 同 `assemble()`；另支持 `options.logger`（`{log, warn}`，自测注入）
 * @returns {AssembleResult|null} 装配成功的结果；失败返回 null（已告警）
 */
export function assembleAtStartup(options = {}) {
    const logger = normalizeLogger(options.logger);

    // ★ 形态在启动时决定一次：已经装配过就直接返回同一结论，不重读配置、不重复注册。
    if (startupResult) return startupResult;

    let result;
    try {
        result = assemble(options);
    } catch (err) {
        logger.warn(
            '[deploy] 装配失败，已跳过（面板照常启动；调用 service 时会抛 ServiceNotRegisteredError）：'
            + `${err && err.message ? err.message : err}`
        );
        return null;
    }

    startupResult = result;
    try {
        logger.log(formatDeploymentLine(result));
        for (const w of result.warnings) logger.warn(`[deploy] 警告：${w}`);
    } catch {
        // 日志本身不该成为启动失败的原因（例如注入的 logger 抛了）
    }
    return result;
}

/**
 * 当前生效的装配结论（诊断/面板用）。未装配过返回 null —— **不返回假结论**。
 * @returns {AssembleResult|null}
 */
export function currentDeployment() {
    return startupResult;
}

/**
 * 撤销装配 —— **只给自测用**（生产中途换实现会让同一请求走两套逻辑）。
 *
 * 会同时清掉 `assembleAtStartup()` 的记忆化结论：否则自测"重置后再按 remote 装配"
 * 会被记忆化挡下，表现为"配置改了却没生效"的假红。
 *
 * @param {Array<object>} [facades] 要撤销的门面；默认三个默认域
 * @returns {string[]} 实际被撤销的服务名（便于自测断言）
 */
export function __resetAssemblyForTests(facades = [board, terrain, connection, job, config, identity]) {
    startupResult = null;
    const cleared = [];
    for (const facade of facades) {
        if (unregisterForTests(facade)) cleared.push(facade.__serviceName);
    }
    return cleared;
}

export default assemble;
