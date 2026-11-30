#!/usr/bin/env node
/**
 * `tools/gen_api_types.mjs` —— 契约 → TypeScript 类型（替代 GoFrame 的 `gf gen`）。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么不是原来那种"手抄一遍 types.ts"
 *
 * `web/src/api/types.ts` 是 223 行**手写**类型，靠人肉与服务端对齐。
 * R11 的 `WEB-01`「一条脏行整页白屏」就是这条链的后果：服务端多给/少给一个字段，
 * 前端那份手抄类型**永远不会报错**（它只是注释），于是运行时才炸。
 *
 * 现在的链路是单向的：
 *   `src/api/*.js`（zod，运行时**真**在校验） → `z.toJSONSchema()` → 本脚本 → `web/src/api/types.gen.ts`
 * 契约只有一份；类型是它的投影。改了 schema 忘了重新生成 ⇒ `--check` 会红。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 用法
 *   node tools/gen_api_types.mjs            # 写文件
 *   node tools/gen_api_types.mjs --check    # 只比对，不一致 exit 1（CI/发布门禁用）
 *   node tools/gen_api_types.mjs --out=path # 改输出位置（自测用，不污染仓）
 *
 * 纪律
 *   · **不新增依赖**：JSON Schema 是 zod 现算的，TS 是本脚本手写的字符串拼接。
 *   · **幂等**：输出里没有时间戳、没有绝对路径、没有 Map 迭代顺序依赖
 *     （schema 名与属性名都按声明顺序，输入相同 ⇒ 输出逐字节相同）。
 *   · **诚实**：JSON Schema 里本脚本没覆盖的构造（`$ref` / `allOf` / `not` …）
 *     一律 emit `unknown`，并在文件头「未覆盖」一节里**逐个列出**位置。
 *     宁可类型宽一点，也不许生成一个看起来精确、实际是猜的类型。
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, '..');                       // mindcraft/
const REPO_ROOT = resolve(PKG_ROOT, '..');                  // 仓库根
const DEFAULT_OUT = resolve(REPO_ROOT, 'web/src/api/types.gen.ts');
const SOURCE_FILES = ['src/api/agents.js', 'src/api/terrain.js', 'src/api/board.js', 'src/api/jobs.js', 'src/api/identity.js', 'src/api/federation.js', 'src/api/event-log.js', 'src/api/config.js', 'src/api/index.js'];

/** @typedef {{path: string, reason: string}} Uncovered */

// ─────────────────────────────────────────────────────────────────────────────
// JSON Schema → TypeScript
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 把一个 JSON Schema 片段映射成 TS 类型表达式。
 *
 * 覆盖子集（任务要求的最小集 + 我们实际用到的）：
 *   object（properties/required/additionalProperties）、array（items/prefixItems）、
 *   string/number/integer/boolean/null、enum、const、anyOf/oneOf（→ 联合）、type 数组（→ 联合）。
 *
 * @param {any} schema
 * @param {string} path 当前路径（只用于"未覆盖"报告，例如 `FullState.inventory.counts`）
 * @param {Uncovered[]} uncovered 收集未覆盖构造
 * @returns {string} TS 类型表达式
 */
function tsType(schema, path, uncovered) {
    if (schema === true || schema === undefined) return 'unknown';
    if (schema === false) return 'never';
    if (typeof schema !== 'object' || schema === null) return 'unknown';

    // ── 未覆盖的构造：一律 unknown + 记账（不猜）
    for (const key of ['$ref', 'allOf', 'not', 'if', 'then', 'else', 'patternProperties']) {
        if (schema[key] !== undefined) {
            uncovered.push({ path, reason: `不支持的 JSON Schema 构造 \`${key}\`` });
            return 'unknown';
        }
    }

    // ── const / enum（字面量联合）
    if ('const' in schema) return JSON.stringify(schema.const);
    if (Array.isArray(schema.enum)) {
        if (schema.enum.length === 0) return 'never';
        return schema.enum.map((v) => JSON.stringify(v)).join(' | ');
    }

    // ── anyOf / oneOf → 联合（去重；任一分支 unknown ⇒ 整体 unknown，避免假的精确）
    const branches = schema.anyOf ?? schema.oneOf;
    if (Array.isArray(branches)) {
        const parts = branches.map((b, i) => tsType(b, `${path}|${i}`, uncovered));
        const uniq = [...new Set(parts)];
        if (uniq.includes('unknown')) return 'unknown';
        return uniq.length === 1 ? uniq[0] : uniq.map(wrapUnionMember).join(' | ');
    }

    // ── type 可能是数组（nullable 的简写：["string","null"]）
    const type = schema.type;
    if (Array.isArray(type)) {
        const parts = [...new Set(type.map((t) => tsType({ ...schema, type: t }, path, uncovered)))];
        return parts.length === 1 ? parts[0] : parts.map(wrapUnionMember).join(' | ');
    }

    switch (type) {
        case 'string': return 'string';
        case 'number':
        case 'integer': return 'number';
        case 'boolean': return 'boolean';
        case 'null': return 'null';
        case 'array': {
            if (Array.isArray(schema.prefixItems)) {
                // ★ 可选尾元素：JSON Schema 用 `minItems` 表达"前 N 个必填"。
                //   不读它就会把 `[string, meta?]` 生成成 `[string, meta]`（把可选写死成必填 =
                //   对**老客户端**的契约撒谎：它们只传一个参数）。
                const minItems = Number.isInteger(schema.minItems) ? schema.minItems : schema.prefixItems.length;
                const items = schema.prefixItems.map((it, i) => {
                    const t = tsType(it, `${path}[${i}]`, uncovered);
                    return i >= minItems ? `${t}?` : t;
                });
                // 元组后有额外元素（items 是 schema 而不是 false）⇒ 用 [.., ...rest[]]
                if (schema.items && schema.items !== false) {
                    items.push(`...${wrapUnionMember(tsType(schema.items, `${path}[…]`, uncovered))}[]`);
                }
                return `[${items.join(', ')}]`;
            }
            const item = tsType(schema.items, `${path}[]`, uncovered);
            return `${wrapUnionMember(item)}[]`;
        }
        case 'object': return objectType(schema, path, uncovered);
        default: {
            if (schema.properties) return objectType(schema, path, uncovered);
            // 空 schema `{}` = 任意值
            if (Object.keys(schema).length === 0) return 'unknown';
            uncovered.push({ path, reason: `未识别的 type \`${String(type)}\`` });
            return 'unknown';
        }
    }
}

/** 联合成员放进数组/索引位置时要加括号：`(A | B)[]`。 */
function wrapUnionMember(t) {
    return t.includes(' | ') ? `(${t})` : t;
}

/** object：properties → 字段；additionalProperties → 索引签名 / Record。 */
function objectType(schema, path, uncovered) {
    const props = schema.properties;
    const addl = schema.additionalProperties;
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);

    // record 形态：没有 properties，但 additionalProperties 是 schema
    if (!props || Object.keys(props).length === 0) {
        if (addl === false) return 'Record<string, never>';
        if (!addl || (typeof addl === 'object' && Object.keys(addl).length === 0)) {
            return 'Record<string, unknown>';
        }
        return `Record<string, ${wrapUnionMember(tsType(addl, `${path}.*`, uncovered))}>`;
    }

    const lines = [];
    for (const [key, sub] of Object.entries(props)) {
        const optional = required.has(key) ? '' : '?';
        const safeKey = /^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key);
        lines.push(`${safeKey}${optional}: ${tsType(sub, `${path}.${key}`, uncovered)};`);
    }
    // additionalProperties 是**有类型**的 schema ⇒ 真的需要索引签名（Record 形态）。
    // ★ `additionalProperties: {}`（= loose object，允许任意额外字段）**不**补
    //   `[key: string]: unknown`：那会让每个字段的读写都退化成 unknown，
    //   把"契约精确"变成"看起来精确"。TS 的对象类型对读额外字段本来就宽松，
    //   而运行时的宽松性由 zod（looseObject）保证 —— 两件事不该混在一处表达。
    if (addl && typeof addl === 'object' && Object.keys(addl).length > 0) {
        lines.push(`[key: string]: ${wrapUnionMember(tsType(addl, `${path}.*`, uncovered))};`);
    }
    if (lines.length === 0) return 'Record<string, unknown>';
    return `{ ${lines.join(' ')} }`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 生成
// ─────────────────────────────────────────────────────────────────────────────

/** 稳定序列化（键顺序按对象自身顺序，数组保序）—— 只为算哈希，不用于输出。 */
function stableJson(v) {
    return JSON.stringify(v);
}

/**
 * 生成整个文件内容。
 * @returns {{content: string, hash: string, uncovered: Uncovered[], names: string[]}}
 */
export function render(apiModule) {
    const { SCHEMAS } = apiModule;
    const names = Object.keys(SCHEMAS).sort();
    if (names.length === 0) throw new Error('SCHEMAS 为空：src/api/index.js 没有导出任何 schema');

    /** @type {Uncovered[]} */
    const uncovered = [];
    const jsonByName = {};
    for (const name of names) jsonByName[name] = SCHEMAS[name].toJSONSchema({ target: 'draft-2020-12' });

    // 内容哈希：**只**覆盖输入（schema 的 JSON Schema 形态）。同一份契约 ⇒ 同一个哈希，
    // 与机器/时间/路径无关，所以 `--check` 与"是否漂移"都是可判定的。
    const hash = createHash('sha256').update(stableJson({ source: SOURCE_FILES, schemas: jsonByName })).digest('hex');

    const blocks = [];
    for (const name of names) {
        const json = jsonByName[name];
        // 顶层统一去掉 `$schema`（它对我们没用，且会让 diff 噪音变大）
        const body = tsType({ ...json }, name, uncovered);
        blocks.push(`/** ${describe(json)} */\nexport type ${name} = ${body};`);
    }

    const uncoveredLines = uncovered.length
        ? uncovered.map((u) => `//   · ${u.path} — ${u.reason}`).join('\n')
        : '//   （无）';

    const content = `// AUTO-GENERATED by tools/gen_api_types.mjs — 不要手改
//
// 单一真源：${SOURCE_FILES.join('、')}
// 生成方式：zod 4 的 \`z.toJSONSchema({ target: 'draft-2020-12' })\` → 本脚本的 TS 映射
// 内容哈希（sha256 of 输入契约）：${hash}
//
// 重新生成：node tools/gen_api_types.mjs
// 漂移检查：node tools/gen_api_types.mjs --check   （不一致 exit 1，可用于门禁）
//
// ★ 本文件是**投影**，不是真相：改类型要先改 src/api/*.js 的 zod schema，再重新生成。
//   直接改这里会在下一次生成时被覆盖，且不会带来任何运行时校验 —— 那正是 WEB-01 的病根。
//
// 未覆盖的 JSON Schema 构造（这些位置已 emit 为 unknown，未做猜测）：
${uncoveredLines}

${blocks.join('\n\n')}
`;

    return { content, hash, uncovered, names };
}

/** 一句话描述（schema 的 title / description 优先，其次类型）。 */
function describe(json) {
    const t = Array.isArray(json.type) ? json.type.join('|') : (json.type ?? 'any');
    const extra = [];
    if (json.title) extra.push(json.title);
    if (json.description) extra.push(json.description);
    if (json.additionalProperties !== undefined) {
        extra.push(json.additionalProperties === false ? 'closed' : 'loose');
    }
    return `${t}${extra.length ? ` — ${extra.join(' / ')}` : ''}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────────────────────

/** 解析 `--out=` / `--check`。 */
function parseArgv(argv) {
    const out = { check: false, outPath: DEFAULT_OUT };
    for (const a of argv) {
        if (a === '--check') out.check = true;
        else if (a.startsWith('--out=')) out.outPath = resolve(process.cwd(), a.slice('--out='.length));
        else if (a === '--help' || a === '-h') {
            console.log('用法: node tools/gen_api_types.mjs [--check] [--out=path]');
            process.exit(0);
        } else {
            console.error(`未知参数: ${a}`);
            process.exit(2);
        }
    }
    return out;
}

async function main() {
    const { check, outPath } = parseArgv(process.argv.slice(2));
    // 动态 import：只有真正生成时才加载 zod 契约（失败时报错也更直观）
    // ★ Windows：动态 import 的绝对路径必须转成 file:// URL（裸 `E:\…` 会被当成 scheme `e:` 而报错）
    const api = await import(pathToFileURL(resolve(PKG_ROOT, 'src/api/index.js')).href);
    const { content, hash, uncovered, names } = render(api);

    const rel = relative(REPO_ROOT, outPath).replace(/\\/g, '/');
    if (check) {
        if (!existsSync(outPath)) {
            console.error(`✗ ${rel} 不存在：先跑 node tools/gen_api_types.mjs`);
            process.exit(1);
        }
        const disk = readFileSync(outPath, 'utf8');
        if (disk === content) {
            console.log(`✓ ${rel} 与契约一致（hash ${hash.slice(0, 12)}…，${names.length} 个类型）`);
            process.exit(0);
        }
        // 给出可判定的差异摘要（不打印整个文件）
        const diskHash = createHash('sha256').update(disk).digest('hex');
        console.error(`✗ ${rel} 与契约**不一致**：重新生成后再提交。`);
        console.error(`  磁盘内容哈希: ${diskHash.slice(0, 12)}…（${disk.length} 字节）`);
        console.error(`  契约生成哈希: ${hash.slice(0, 12)}…（${content.length} 字节）`);
        console.error('  修法：node tools/gen_api_types.mjs');
        process.exit(1);
    }

    mkdirSync(dirname(outPath), { recursive: true });
    const before = existsSync(outPath) ? readFileSync(outPath, 'utf8') : null;
    writeFileSync(outPath, content, 'utf8');
    const verb = before === content ? '未变化（幂等）' : (before === null ? '已新建' : '已更新');
    console.log(`✓ ${rel} ${verb}：${names.length} 个类型，hash ${hash.slice(0, 12)}…`);
    if (uncovered.length) {
        console.log(`  未覆盖构造 ${uncovered.length} 处（已 emit unknown）：`);
        for (const u of uncovered.slice(0, 10)) console.log(`   · ${u.path} — ${u.reason}`);
    }
    process.exit(0);
}

// 只有"直接执行"才跑 CLI（被 import 时只导出 render，供自测用）
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
    main().catch((e) => {
        console.error(`✗ gen_api_types 失败：${e?.stack ?? e}`);
        process.exit(1);
    });
}
