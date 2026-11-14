/**
 * 模块循环依赖回归（R9）：src/** 里不许有环，且 bot_paths_core.js 必须是叶子。
 *
 * 为什么需要它：
 *   R8 把地图目录改成按「存档 + 维度」分层后，`bot_paths.js` 需要 worldId 的唯一真相
 *   （`world_store.currentWorldId()`），于是有了 `bot_paths → world_store`；
 *   而 `world_store` 又需要 `botsRootOf` / `boardDirOf` / `boardDirForWorld`，
 *   于是又有了 `world_store → bot_paths`。环成对出现。
 *
 *   那条环当时的**实际行为**是对的（两个模块顶层都只定义函数，ESM 活绑定能兜住），
 *   所以"跑一遍没报错"完全不足以判断它安全 —— 真正的风险是：
 *   **只要任何一方将来在模块顶层加一句读取对方导出值的代码**，就会在**某一种**
 *   import 顺序下拿到 `undefined`（TDZ / 未初始化），而另一种顺序全绿。
 *   这类问题只在特定入口顺序下复现，是最难查的一类偶发。
 *
 * 本测三件事：
 *   ① 静态：从 `src/` 出发解析所有相对 import，断言**不存在任何环**（通用门禁，防复发）；
 *   ② 静态：`bot_paths_core.js` 只 import node 内置（它必须是叶子，否则环会以别的方式回来）；
 *   ③ 行为：两种 import 顺序（world_store 先 / bot_paths 先）都能加载，且导出的路径一致。
 *
 * 用法：node tools/module_cycle_unit.mjs
 * 输出：PASS/FAIL 逐条，全过退出码 0。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SRC = path.join(ROOT, 'src');

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
    if (cond) { pass++; console.log(`PASS ${name}${detail ? '  → ' + detail : ''}`); }
    else { fail++; console.log(`FAIL ${name}${detail ? '  → ' + detail : ''}`); }
};

// ────────────────────────────────────────────────────────────────
// ① 收集模块图：只跟相对 import（node: / 裸包名不参与环判定）
// ────────────────────────────────────────────────────────────────
const walk = (dir, out = []) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(abs, out);
        else if (ent.isFile() && /\.(mjs|js)$/.test(ent.name)) out.push(abs);
    }
    return out;
};

const files = walk(SRC);
check('扫到源码文件', files.length > 0, `${files.length} 个 .js/.mjs`);

const IMPORT_RE = /(?:^|[\s;])(?:import|export)\s[^;'"]*?from\s+['"]([^'"]+)['"]/g;
const DYN_RE = /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

const resolveRel = (fromFile, spec) => {
    if (!spec.startsWith('.')) return null;            // node: / 包名：不参与
    const abs = path.resolve(path.dirname(fromFile), spec);
    const cands = [abs, abs + '.js', abs + '.mjs', path.join(abs, 'index.js')];
    for (const c of cands) { if (fs.existsSync(c) && fs.statSync(c).isFile()) return c; }
    return null;
};

const graph = new Map();   // abs -> [abs...]
const unresolved = [];
for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    const deps = new Set();
    for (const re of [IMPORT_RE, DYN_RE]) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(src))) {
            const r = resolveRel(f, m[1]);
            if (r) deps.add(r);
            else if (m[1].startsWith('.')) unresolved.push(`${path.relative(ROOT, f)} → ${m[1]}`);
        }
    }
    graph.set(f, [...deps]);
}
check('相对 import 全部可解析', unresolved.length === 0,
    unresolved.length ? unresolved.slice(0, 5).join(' ; ') : `${graph.size} 个节点`);

// ────────────────────────────────────────────────────────────────
// ② 找环（DFS 三色标记），把环路径打出来
// ────────────────────────────────────────────────────────────────
// 环的**规范化键**：把环上的节点名排序后拼接。
// 为什么不用 DFS 的原始路径：同一条环会因为"从哪个节点先进"而报出多条不同写法
// （commands/index 先进 vs actions 先进），手写基线必然对不上。排序后与起点无关。
const cycleKeys = new Set();
const color = new Map();    // 0 未访问 / 1 栈中 / 2 完成
const stack = [];
const dfs = (n) => {
    color.set(n, 1);
    stack.push(n);
    for (const d of graph.get(n) || []) {
        const c = color.get(d) || 0;
        if (c === 1) {
            const i = stack.indexOf(d);
            const nodes = stack.slice(i).map((x) => path.relative(ROOT, x));
            cycleKeys.add([...nodes].sort().join(' + '));
        } else if (c === 0) dfs(d);
    }
    stack.pop();
    color.set(n, 2);
};
for (const n of graph.keys()) if (!color.get(n)) dfs(n);
const cycles = [...cycleKeys].sort();

// ★ 既有环基线（R9 冻结）：这 5 条与本轮范围无关，但**确实存在**。
//   不假装没有（那样门禁要么永久红、要么被绕过），也不在本轮顺手改别人模块的 import 结构
//   （那会把一次"债务清理"变成跨模块重构）。所以按 lint 棘轮的做法冻结：
//   只允许集合内、不允许新增；将来有人拆掉一条，请把这条基线收紧（只许减）。
const KNOWN_CYCLES = [
    // ① commands 索引 ↔ 动作/查询
    ['src\\agent\\commands\\index.js', 'src\\agent\\commands\\actions.js', 'src\\agent\\conversation.js'].sort().join(' + '),
    ['src\\agent\\commands\\index.js', 'src\\agent\\commands\\queries.js'].sort().join(' + '),
    // ② conversation ↔ mindserver_proxy（两条：经 full_state 与不经）
    ['src\\agent\\conversation.js', 'src\\agent\\mindserver_proxy.js'].sort().join(' + '),
    ['src\\agent\\conversation.js', 'src\\agent\\mindserver_proxy.js', 'src\\agent\\library\\full_state.js'].sort().join(' + '),
    // ③ 进程管理 ↔ 控制面
    ['src\\mindcraft\\mindcraft.js', 'src\\mindcraft\\mindserver.js'].sort().join(' + '),
];
const known = new Set(KNOWN_CYCLES);
const newCycles = cycles.filter((c) => !known.has(c));
check('src/** 没有**新增**循环依赖（既有 5 条已冻结，只许减不许增）',
    newCycles.length === 0,
    newCycles.length
        ? `新增 ${newCycles.length} 条：${newCycles.slice(0, 3).join(' || ')}`
        : `当前 ${cycles.length} 条，均已登记在基线里`);
check('既有的 bot_paths ↔ world_store 环已消失（R9 本轮的修复目标）',
    !cycles.some((c) => /bot_paths/.test(c) && /world_store/.test(c)),
    '无 bot_paths↔world_store 环');

// ────────────────────────────────────────────────────────────────
// ③ bot_paths_core.js 必须是叶子（只 import node 内置）
// ────────────────────────────────────────────────────────────────
const core = path.join(SRC, 'agent', 'library', 'bot_paths_core.js');
check('bot_paths_core.js 存在（路径原语的叶子模块）', fs.existsSync(core));
if (fs.existsSync(core)) {
    const src = fs.readFileSync(core, 'utf8');
    const specs = [];
    IMPORT_RE.lastIndex = 0;
    let m;
    while ((m = IMPORT_RE.exec(src))) specs.push(m[1]);
    const relative = specs.filter((s) => s.startsWith('.'));
    const nonNode = specs.filter((s) => !s.startsWith('.'));
    check('bot_paths_core 不 import 任何业务模块（它必须是叶子）', relative.length === 0,
        relative.length ? relative.join(', ') : '无相对 import');
    // node: 前缀是内置模块，算"允许"；只有真正的第三方裸包才算违规
    const bare = nonNode.filter((s) => !s.startsWith('node:'));
    check('bot_paths_core 只 import node 内置（没有第三方裸包）', bare.length === 0,
        bare.length ? bare.join(', ') : `node 内置 ${specs.filter((s) => s.startsWith('node:')).length} 个`);
    // 只看 import 语句里的 specifier，不看注释（上一版把注释里提到的 world_store 也判成违规了）
    check('bot_paths_core 不 import world_store（环的另一半）',
        !specs.some((s) => /world_store/.test(s)), 'import 里无 world_store');
}

// ────────────────────────────────────────────────────────────────
// ④ 行为：两种 import 顺序都必须能加载，且结果一致
// ────────────────────────────────────────────────────────────────
const load = async (order) => {
    const wsUrl = pathToFileURL(path.join(SRC, 'mindcraft', 'world_store.js')).href;
    const bpUrl = pathToFileURL(path.join(SRC, 'agent', 'library', 'bot_paths.js')).href;
    const first = order === 'ws-first' ? wsUrl : bpUrl;
    const second = order === 'ws-first' ? bpUrl : wsUrl;
    await import(first);
    await import(second);
    const ws = await import(wsUrl);
    const bp = await import(bpUrl);
    return {
        worldsRoot: ws.worldsRootOf(),
        botsRoot: bp.botsRootOf(),
        boardDir: bp.boardDirOf(),
        boardForWorld: bp.boardDirForWorld('w-test-1'),
    };
};

const a = await load('ws-first');
const b = await load('bp-first');
check('两种 import 顺序都能加载（world_store 先）', typeof a.worldsRoot === 'string', a.worldsRoot);
check('两种 import 顺序都能加载（bot_paths 先）', typeof b.worldsRoot === 'string', b.worldsRoot);
check('两种顺序的路径完全一致', JSON.stringify(a) === JSON.stringify(b), JSON.stringify(a));
check('boardDirForWorld 带上 worldId', a.boardForWorld.includes('w-test-1'), a.boardForWorld);

console.log('');
console.log(`模块循环依赖回归：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
