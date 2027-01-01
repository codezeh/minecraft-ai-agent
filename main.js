import * as Mindcraft from './src/mindcraft/mindcraft.js';
import settings from './settings.js';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { readFileSync } from 'fs';
import { parseInsecureCoding, insecureCodingBanner, toInt, toBool, parseJsonEnv } from './src/utils/env_flags.js';
import { resolveMindserverPort } from './src/utils/mindserver_endpoint.js';

/**
 * 读一个 JSON 文件并解析（★ R11 CORE-15）。
 *
 * 为什么要包一层：原来 `JSON.parse(readFileSync(...))` 直接写在**模块顶层**，
 * 文件缺失/写错一个字符 ⇒ 非 async 的顶层 `SyntaxError`/`ENOENT`，Node 打印一段堆栈后退出，
 * 用户看到的是"SyntaxError: Unexpected token }"而不是"你的 task_path 指错了"。
 *
 * @param {string} fp 文件路径
 * @param {string} what 人话名字（进错误文案）
 * @returns {any} 解析结果
 */
function readJsonFile(fp, what) {
    let raw;
    try {
        raw = readFileSync(fp, 'utf8');
    } catch (e) {
        const why = e?.code === 'ENOENT' ? '文件不存在' : (e?.message ?? e);
        throw new Error(`读取${what}失败（${fp}）：${why}`);
    }
    try {
        return JSON.parse(raw);
    } catch (e) {
        throw new Error(`${what}不是合法 JSON（${fp}）：${e?.message ?? e}`);
    }
}

function parseArguments() {
    return yargs(hideBin(process.argv))
        .option('profiles', {
            type: 'array',
            describe: 'List of agent profile paths',
        })
        .option('task_path', {
            type: 'string',
            describe: 'Path to task file to execute'
        })
        .option('task_id', {
            type: 'string',
            describe: 'Task ID to execute'
        })
        .help()
        .alias('help', 'h')
        .parse();
}
const args = parseArguments();
if (args.profiles) {
    settings.profiles = args.profiles;
}
if (args.task_path) {
    if (!args.task_id) {
        throw new Error('task_id is required when task_path is provided');
    }
    // ★ R11 CORE-15：文件缺失/坏 JSON 都转成人话（原来直接抛 SyntaxError/ENOENT 堆栈）
    const tasks = readJsonFile(args.task_path, '任务文件');
    const task = tasks?.[args.task_id];
    // ★ R11 CORE-15：`tasks[args.task_id]` 不存在时原来是
    //   `settings.task = undefined; settings.task.task_id = ...` ⇒ `TypeError: Cannot set
    //   properties of undefined`，与"你写错了 task_id"这件事完全对不上号。
    if (!task || typeof task !== 'object') {
        const known = Object.keys(tasks ?? {}).slice(0, 10).join(', ') || '（空文件）';
        throw new Error(`task_id "${args.task_id}" 不存在于 ${args.task_path}；可选值：${known}`);
    }
    settings.task = task;
    settings.task.task_id = args.task_id;
}

// these environment variables override certain settings
//
// ★★★ R11 CORE-04（2026-11-15）：**一律走类型化解析，不再裸赋值。**
//
//   缺陷原貌：`settings.max_messages = process.env.MAX_MESSAGES` 之类。
//   shell 里 `MAX_MESSAGES=50` 拿到的是字符串 "50"：
//     · `history.js` 的 `Number.isFinite("50")` 为 false ⇒ **静默回退 30**（用户以为调了）；
//     · `LOG_ALL=false` 是非空字符串 = truthy ⇒ 反而**打开**全量 prompt 落盘（与意图相反）。
//   现在：数字走 `toInt`（带上下界）、布尔走 `toBool`（白名单 1/true/yes/on）、
//   JSON 走 `parseJsonEnv`（坏 JSON 只告警不炸启动）。三个都是纯函数，可离线逐值断言。
if (process.env.MINECRAFT_PORT !== undefined) {
    settings.port = toInt(process.env.MINECRAFT_PORT, settings.port, 1, 65535);
}
// ★ CORE-15：`PROFILES` 原来被 JSON.parse 了**两次**（判断一次、赋值一次），且坏 JSON 直接抛。
{
    const parsed = parseJsonEnv(process.env.PROFILES, null, 'PROFILES');
    if (parsed.ok && parsed.value !== null) {
        if (Array.isArray(parsed.value)) {
            if (parsed.value.length > 0) settings.profiles = parsed.value;
        } else {
            console.warn('[配置] PROFILES 必须是字符串数组，已忽略本次覆盖');
        }
    }
}
// SEC-002（2026-11-06 深度检查）：原来是「排除法」——只把 0/false/no/off 当关闭，
// 其它**任何非空值**都开闸，于是 `INSECURE_CODING=disabled` 反而打开了本机代码执行。
// 现在一律走白名单解析（只认 1/true/yes/on），未知值保持关闭并告警。
{
    const flag = parseInsecureCoding(process.env.INSECURE_CODING);
    if (flag.enabled) {
        settings.allow_insecure_coding = true;
        console.warn(insecureCodingBanner());
    }
    else if (flag.warn) {
        console.warn(flag.warn);
    }
}
// ★ CORE-15：`BLOCKED_ACTIONS` 坏 JSON 原来直接抛（模块顶层 = 整个进程起不来）
{
    const parsed = parseJsonEnv(process.env.BLOCKED_ACTIONS, null, 'BLOCKED_ACTIONS');
    if (parsed.ok && parsed.value !== null) {
        if (Array.isArray(parsed.value)) {
            settings.blocked_actions = parsed.value;
        } else {
            console.warn('[配置] BLOCKED_ACTIONS 必须是字符串数组，已忽略本次覆盖');
        }
    }
}
// ★ CORE-04：数字与布尔都转类型（白名单/夹紧），见上。
if (process.env.MAX_MESSAGES !== undefined) {
    settings.max_messages = toInt(process.env.MAX_MESSAGES, settings.max_messages, 1, 1000);
}
if (process.env.NUM_EXAMPLES !== undefined) {
    settings.num_examples = toInt(process.env.NUM_EXAMPLES, settings.num_examples, 0, 50);
}
if (process.env.LOG_ALL !== undefined) {
    // ★ 关键：`LOG_ALL=false` / `=0` / `=no` 现在**真的关闭**（原来是 truthy ⇒ 反而全量落盘）
    settings.log_all_prompts = toBool(process.env.LOG_ALL, settings.log_all_prompts);
}
if (process.env.SETTINGS_JSON) {
    try {
        Object.assign(settings, JSON.parse(process.env.SETTINGS_JSON));
    } catch (err) {
        console.error("Failed to parse environment variable for SETTINGS_JSON:", err);
    }
}


settings.mindserver_port = resolveMindserverPort(process.env, settings.mindserver_port);
Mindcraft.init(false, settings.mindserver_port, settings.auto_open_ui);

// ★★★ R11 CORE-15（2026-11-15）：启动循环必须**先全部解析成功、再统一创建**。
//
//   缺陷原貌：
//   ```js
//   for (let profile of settings.profiles) {
//       const profile_json = JSON.parse(readFileSync(profile, 'utf8'));   // 任一坏 ⇒ 整轮中断
//       settings.profile = profile_json;
//       Mindcraft.createAgent(settings);                                  // 且不 await
//   }
//   ```
//   循环到第 N 个 profile 才失败时，前 N-1 个 agent **已经 spawn 起来**，mindserver 也在跑
//   ⇒ 留下"起了一半"的进程组，需要人工清理（`shutdownAndWait` 从没被调用）。
//
//   现在两段：
//     ① 先把所有 profile **读+解析**完（这一步失败不会留下任何进程），坏的只记下来；
//     ② 再逐个 `createAgent`（await，能拿到成功/失败），单个失败不影响其它 bot。
//   全部失败（一个都没建起来）⇒ 关掉 mindserver 再退出，不留半套。
async function startAll() {
    const profiles = [];
    const rejected = [];
    for (const fp of settings.profiles ?? []) {
        try {
            const profile_json = readJsonFile(fp, 'agent profile');
            if (!profile_json || typeof profile_json !== 'object' || !profile_json.name) {
                throw new Error(`profile 缺少 name 字段（${fp}）`);
            }
            profiles.push(profile_json);
        } catch (e) {
            rejected.push({ path: fp, error: e?.message ?? String(e) });
            console.error(`[启动] profile 不可用，已跳过：${e?.message ?? e}`);
        }
    }

    if (profiles.length === 0) {
        console.error(`[启动] 没有任何可用的 agent profile（${rejected.length} 个不可用）⇒ 退出，不留半套服务`);
        try { await Mindcraft.shutdownAndWait({ exitAfter: false }); } catch { /* 还没起来也无所谓 */ }
        process.exit(1);
    }

    const failed = [];
    for (const profile_json of profiles) {
        settings.profile = profile_json;
        try {
            const res = await Mindcraft.createAgent(settings);
            if (res && res.success === false) {
                failed.push({ name: profile_json.name, error: res.error });
                console.error(`[启动] agent "${profile_json.name}" 创建失败：${res.error}`);
            }
        } catch (e) {
            failed.push({ name: profile_json.name, error: e?.message ?? String(e) });
            console.error(`[启动] agent "${profile_json.name}" 创建时抛错（已兜住，继续其它 bot）：`, e);
        }
    }

    if (rejected.length || failed.length) {
        console.warn(`[启动] 汇总：成功 ${profiles.length - failed.length} 个，创建失败 ${failed.length} 个，`
            + `profile 不可用 ${rejected.length} 个`);
    }
    if (failed.length === profiles.length) {
        console.error('[启动] 所有 agent 都创建失败 ⇒ 关掉 mindserver 后退出（不留半套服务）');
        try { await Mindcraft.shutdownAndWait({ exitAfter: false }); } catch (e) {
            console.error('[启动] 关停时异常（已兜住）:', e);
        }
        process.exit(1);
    }
}

startAll().catch((e) => {
    // ★ CORE-15：任何没料到的启动期异常都要变成"人话 + 非 0 退出码"，
    //   而不是一段未处理 rejection 的堆栈（Node 24 会直接把进程带走）。
    console.error('[启动] 顶层启动异常（已兜住）：', e?.stack ?? e);
    try { Mindcraft.shutdownAndWait({ exitAfter: false }); } catch { /* ignore */ }
    process.exit(1);
});
