/**
 * eslint **棘轮**（T04 / 队长裁决 4；R10-W3 扩展到 `src/`）。
 *
 * 为什么用棘轮而不是"清零门禁"：
 *   `tools/` 下是 200 多个历史探针 / 基准 / 一次性诊断脚本，为它们开一次几百行清理
 *   不划算；但**放任它涨更糟**（下一个人会照着最脏的文件写）。
 *   `src/` 以前完全没门禁（盲区），R10 把这 197 条清干净后必须留住 ——
 *   否则下一轮又会静悄悄涨回去。
 *   所以用棘轮：**不高于记录上限**，每次改善后再把上限压下去。
 *
 * ★ R10-W3 的取舍：**参数化作用域，一套实现**（不是复制第二套判据）。
 *   理由：
 *     ① 判据（总数 + 按 ruleId 分类，只许降不许升）在 `tools/` 上已经跑过一轮，
 *        复制一份出来必然两边漂移 —— "同一个规则两处实现"就是下一轮要拆的重复所有者；
 *     ② 两个作用域的**基线必须分开存**：合并成一个数字会出现"修好一条 src、
 *        tools 的预算跟着涨"的串味（两边归属不同、验收标准也不同：src 是有主的真实代码，
 *        tools 是一次性脚本）；
 *     ③ 分开存之后仍然可以一条命令全查（默认扫描所有作用域），
 *        `npm run lint:tools` 的行为不变、只是多了 src 这一路。
 *
 * 与 `npm run lint` 的分工（别把两者混为一谈）：
 *   - `npm run lint`      = 硬门（eslint src main.js），目标 no-undef=0 / no-floating-promise=0。
 *   - `npm run lint:tools`= 棘轮（本文件），只要求不高于基线，**不要求清零**。
 *   - `npm run lint:all`  = 两条都跑。
 *
 * 用法：
 *   node tools/lint_ratchet.mjs                  # 检查所有作用域（tools/ + src/）
 *   node tools/lint_ratchet.mjs --scope=src      # 只查 src 作用域
 *   node tools/lint_ratchet.mjs --update         # 把所有作用域的真实计数写成新基线（只在确实改善后用）
 *   node tools/lint_ratchet.mjs --update --scope=src
 *
 * 口径：按 **ruleId 分类计数** + 总数。只看总数会被"修好一个问题、又新写两个"掩盖；
 * 分类计数能抓到"总数没变但某一类暴涨"。
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname, relative } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const ESLINT_BIN = join(REPO, 'node_modules', 'eslint', 'bin', 'eslint.js');

/**
 * 作用域表：一句"扫哪些路径" + 一份自己的基线。
 *
 * `src` 的扫描范围故意写成 `src` + `main.js` —— 和 `npm run lint`（硬门）**同一口径**，
 * 这样两边数出来的数字能直接对得上，不用心算差值。
 */
const SCOPES = {
    tools: {
        label: 'tools/',
        eslintArgs: ['tools'],
        baselinePath: join(HERE, 'lint_tools_baseline.json'),
    },
    src: {
        label: 'src/（含 main.js，与 npm run lint 同口径）',
        eslintArgs: ['src', 'main.js'],
        baselinePath: join(HERE, 'lint_src_baseline.json'),
    },
};

const argv = process.argv.slice(2);
const update = argv.includes('--update');
const scopeArg = argv.find((a) => a.startsWith('--scope='));
const scopeNames = scopeArg
    ? scopeArg.slice('--scope='.length).split(',').map((s) => s.trim()).filter(Boolean)
    : Object.keys(SCOPES);

if (!scopeNames.length) {
    console.error('[lint:ratchet] --scope 不能是空的');
    process.exit(1);
}
for (const name of scopeNames) {
    if (!SCOPES[name]) {
        console.error(`[lint:ratchet] 不认识的作用域 "${name}"（可选：${Object.keys(SCOPES).join(' / ')}）`);
        process.exit(1);
    }
}

if (!existsSync(ESLINT_BIN)) {
    console.error(`[lint:ratchet] 找不到 eslint：${ESLINT_BIN}`);
    console.error('  → 先 npm install（eslint 现在是 devDependency）');
    process.exit(1);
}

/** 跑一次 eslint，返回按 ruleId 分类的计数（拿不到可解析 JSON 就当场失败，不许当"没违规"）。 */
function countScope(cfg) {
    const r = spawnSync(process.execPath, [ESLINT_BIN, ...cfg.eslintArgs, '--format', 'json'], {
        cwd: REPO,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
    });

    // eslint 有 lint 错误时退出码为 1 —— 这是正常情况（本来就有历史欠账）。
    // 只有拿不到可解析的 JSON 才算"工具没跑起来"。
    let report = null;
    try {
        report = JSON.parse(r.stdout ?? '');
    } catch {
        console.error(`[lint:ratchet] ${cfg.label} eslint 没有输出可解析的 JSON —— 工具没跑起来`);
        console.error(`  status=${r.status}`);
        console.error(`  stderr=${(r.stderr ?? '').slice(0, 400)}`);
        process.exit(1);
    }
    if (!Array.isArray(report)) {
        console.error(`[lint:ratchet] ${cfg.label} eslint 输出不是数组`);
        process.exit(1);
    }

    const counts = {};
    let total = 0;
    for (const file of report) {
        for (const m of file.messages ?? []) {
            const key = m.ruleId ?? `parse:${String(m.message ?? '').slice(0, 40)}`;
            counts[key] = (counts[key] ?? 0) + 1;
            total += 1;
        }
    }

    // 扫到 0 个文件时 totals 也会是 0 —— 那是"扫描器坏了"，不是"干净了"。
    if (report.length === 0) {
        console.error(`[lint:ratchet] ${cfg.label} 一个文件都没扫到 —— 不许当成"没有违规"`);
        process.exit(1);
    }

    return {
        scope: cfg.label,
        note: '由 tools/lint_ratchet.mjs 维护：棘轮上限，只许降不许升。--update 收紧。',
        filesScanned: report.length,
        total,
        byRule: Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1])),
    };
}

let failed = 0;

for (const name of scopeNames) {
    const cfg = SCOPES[name];
    const current = countScope(cfg);

    if (update) {
        writeFileSync(cfg.baselinePath, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
        console.log(`[lint:ratchet] ${cfg.label} 基线已更新 → ${relative(REPO, cfg.baselinePath)}`);
        console.log(`  扫 ${current.filesScanned} 个文件，总问题 ${current.total}`);
        continue;
    }

    if (!existsSync(cfg.baselinePath)) {
        console.error(`[lint:ratchet] ${cfg.label} 没有基线文件：${relative(REPO, cfg.baselinePath)}`);
        console.error(`  首次建立基线请跑： node tools/lint_ratchet.mjs --update --scope=${name}`);
        failed = 1;
        continue;
    }

    const base = JSON.parse(readFileSync(cfg.baselinePath, 'utf8'));
    const violations = [];

    // ① 总数不许升
    if (current.total > base.total) {
        violations.push(`总数 ${base.total} → ${current.total}（+${current.total - base.total}）`);
    }

    // ② 分类不许升（抓"总数没变但某类暴涨"）
    for (const [rule, n] of Object.entries(current.byRule)) {
        const was = base.byRule[rule] ?? 0;
        if (n > was) violations.push(`${rule} ${was} → ${n}（+${n - was}）`);
    }

    if (violations.length) {
        console.error('');
        console.error(`  ✗ [lint:ratchet] ${cfg.label} 的 lint 问题超过基线（棘轮只许降不许升）`);
        for (const v of violations) console.error(`     · ${v}`);
        console.error('');
        console.error('  修掉新增的问题即可。若确认是"基线本身该收紧"，跑：');
        console.error(`     node tools/lint_ratchet.mjs --update --scope=${name}`);
        console.error('  （--update 会把当前**包含新增问题**的数字写成新上限 —— 只在确实改善后用）');
        console.error('');
        failed = 1;
        continue;
    }

    const improved = [];
    if (current.total < base.total) improved.push(`总数 ${base.total} → ${current.total}（改善 ${base.total - current.total}）`);
    for (const [rule, was] of Object.entries(base.byRule)) {
        const now = current.byRule[rule] ?? 0;
        if (now < was) improved.push(`${rule} ${was} → ${now}`);
    }

    console.log(`  ✓ [lint:ratchet] ${cfg.label} 未超过基线（${current.total} ≤ ${base.total}，扫 ${current.filesScanned} 个文件）`);
    if (improved.length) {
        console.log('  可以收紧基线了（跑 --update）：');
        for (const s of improved.slice(0, 8)) console.log(`     · ${s}`);
    }
}

process.exit(failed ? 1 : 0);
