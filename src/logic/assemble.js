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
 * ══ 配置自相矛盾时怎么办 ══
 * 不静默通过：若 mode=remote 但 `servers.main.bind === 'localhost'`，说明本机服务端
 * 只监听回环 ⇒ 远程形态基本不可用。这种情况**返回 warnings**（面板/启动日志能看到），
 * 但**不抛**：装配是启动路径，抛异常会让面板起不来；而且 remote 实现本就是占位，
 * 真正调用 connect 时会抛 NotImplemented —— 那里才是该失败的地方。
 */

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

import { describeRegistry, registerService, __unregisterForTests as unregisterForTests } from '../service/registry.js';
import { board } from '../service/board.js';
import { terrain } from '../service/terrain.js';
import { connection } from '../service/connection.js';

import { createLocalBoardImpl } from './board/local.js';
import { createRemoteBoardImpl } from './board/remote.js';
import { createLocalTerrainImpl } from './terrain/local.js';
import { createRemoteTerrainImpl } from './terrain/remote.js';
import { createLocalConnectionImpl } from './connection/local.js';
import { createRemoteConnectionImpl } from './connection/remote.js';

/**
 * 部署形态常量。
 * @type {{LOCAL: 'local', REMOTE: 'remote'}}
 */
export const DEPLOYMENT_MODES = Object.freeze({ LOCAL: 'local', REMOTE: 'remote' });

/** 环境变量名（覆盖配置文件；运维临时切形态不必改文件）。 */
export const ENV_DEPLOY_MODE = 'MINDCRAFT_DEPLOY_MODE';

/** 仓库根 `config/network.json` 的默认位置（本文件在 mindcraft/src/logic/，向上 3 层是仓库根）。 */
const DEFAULT_NETWORK_CONFIG_URL = new URL('../../../config/network.json', import.meta.url);

/**
 * @typedef {Object} ResolvedDeployment
 * @property {'local'|'remote'} mode 生效形态
 * @property {'explicit'|'env'|'config'|'default'} source 结论来源（排查"配置没生效"看这个）
 * @property {string} reason 人读解释（可直接贴日志/面板）
 * @property {string[]} warnings 配置矛盾等告警（空数组 = 无）
 */

/**
 * 解析部署形态（**纯函数**：不读文件、不注册、无副作用，便于测试）。
 *
 * @param {Object} [input]
 * @param {NodeJS.ProcessEnv} [input.env] 环境变量表（默认 process.env）
 * @param {object|null} [input.networkConfig] 已解析的 config/network.json（默认 null = 没有）
 * @param {'local'|'remote'} [input.mode] 显式指定（最高优先级）
 * @returns {ResolvedDeployment}
 * @throws {Error} 取值非法（例如 env 写成 'lan'）——**不猜**：非法值静默回退会让运维以为切换生效了
 */
export function resolveDeploymentMode(input = {}) {
    const env = input.env || process.env;
    const networkConfig = input.networkConfig || null;
    const warnings = [];

    /** 合法值校验：非法就抛，并把"合法值有哪些"写进消息。 */
    const assertMode = (value, from) => {
        if (value === DEPLOYMENT_MODES.LOCAL || value === DEPLOYMENT_MODES.REMOTE) return value;
        throw new Error(`${from} 的值非法：${JSON.stringify(value)}（只接受 "local" 或 "remote"）`);
    };

    const explicit = input.mode;
    const fromEnv = env[ENV_DEPLOY_MODE];
    const fromConfig = networkConfig && networkConfig.deployment ? networkConfig.deployment.mode : undefined;

    /** @type {ResolvedDeployment} */
    let resolved;
    if (explicit !== undefined && explicit !== null && explicit !== '') {
        resolved = { mode: assertMode(explicit, '显式传入的 mode'), source: 'explicit', reason: '调用方显式指定形态（自测/脚本）', warnings };
    } else if (fromEnv !== undefined && fromEnv !== '') {
        resolved = { mode: assertMode(fromEnv, `环境变量 ${ENV_DEPLOY_MODE}`), source: 'env', reason: `由环境变量 ${ENV_DEPLOY_MODE} 指定`, warnings };
    } else if (fromConfig !== undefined && fromConfig !== null && fromConfig !== '') {
        resolved = {
            mode: assertMode(fromConfig, 'config/network.json 的 deployment.mode'),
            source: 'config',
            reason: '由 config/network.json 的 deployment.mode 指定',
            warnings,
        };
    } else {
        resolved = {
            mode: DEPLOYMENT_MODES.LOCAL,
            source: 'default',
            reason: 'config/network.json 未设置 deployment.mode、环境变量也未设置 ⇒ 默认 local（与当前 bind=localhost 的现状一致）',
            warnings,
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

    return resolved;
}

/**
 * 读 `config/network.json`。
 *
 * ★ 读不到**不抛**：这份配置是"可选的形态开关"，不是启动必需品；缺文件时按 default 走，
 *   并把原因放进 warnings —— 让"为什么是 local"有据可查，而不是悄悄降级。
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
        if (!config || typeof config !== 'object') {
            warnings.push('config/network.json 解析结果不是对象 ⇒ 当作没有配置');
            return { config: null, warnings };
        }
        return { config, warnings };
    } catch (err) {
        const msg = err && err.code === 'ENOENT'
            ? `找不到 ${String(url)} ⇒ 按默认形态处理`
            : `读 config/network.json 失败（${err && err.message}）⇒ 按默认形态处理`;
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
 *   自测需要重复装配时，显式先调 `__resetAssemblyForTests()`。
 *
 * @param {Object} [options]
 * @param {NodeJS.ProcessEnv} [options.env] 环境变量表（默认 process.env）
 * @param {object|null} [options.networkConfig] 已解析配置；不传则自行读 config/network.json
 * @param {'local'|'remote'} [options.mode] 显式指定形态
 * @param {Array<{facade: object, factory: Function, domain: string}>} [options.services]
 *        自定义服务清单（自测用：可只装一个域）。默认装配 board/terrain/connection 三个域。
 * @returns {AssembleResult}
 * @throws {Error} 形态取值非法、或服务重复注册（含"装配被调了两次"）
 */
export function assemble(options = {}) {
    const env = options.env || process.env;

    /** @type {string[]} */
    const preWarnings = [];
    let networkConfig = options.networkConfig;
    if (networkConfig === undefined) {
        const loaded = loadNetworkConfig();
        networkConfig = loaded.config;
        preWarnings.push(...loaded.warnings);
    }

    const resolved = resolveDeploymentMode({ env, networkConfig, mode: options.mode });
    const deps = {
        mode: resolved.mode,
        source: resolved.source,
        reason: resolved.reason,
        networkConfig: networkConfig || null,
    };

    const isRemote = resolved.mode === DEPLOYMENT_MODES.REMOTE;
    /** 默认服务清单：每个域一对 (门面, 实现工厂)。 */
    const defaultServices = [
        { domain: 'board', facade: board, factory: isRemote ? createRemoteBoardImpl : createLocalBoardImpl },
        { domain: 'terrain', facade: terrain, factory: isRemote ? createRemoteTerrainImpl : createLocalTerrainImpl },
        { domain: 'connection', facade: connection, factory: isRemote ? createRemoteConnectionImpl : createLocalConnectionImpl },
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
 * 撤销装配 —— **只给自测用**（生产中途换实现会让同一请求走两套逻辑）。
 * @param {Array<object>} [facades] 要撤销的门面；默认三个默认域
 * @returns {string[]} 实际被撤销的服务名（便于自测断言）
 */
export function __resetAssemblyForTests(facades = [board, terrain, connection]) {
    const cleared = [];
    for (const facade of facades) {
        if (unregisterForTests(facade)) cleared.push(facade.__serviceName);
    }
    return cleared;
}

export default assemble;
