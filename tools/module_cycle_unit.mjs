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

// 三种写法都要认（R10 补第 ③ 种）：
//   ① `import x from 'spec'` / `export { x } from 'spec'`  —— 常规
//   ② `import('spec')`                                     —— 动态（**也是依赖**，别想绕）
//   ③ `import 'spec'`                                      —— 纯副作用 import
// ③ 是 R10 做变异验证时发现的**盲区**：`import './mindserver_proxy.js';` 这种写法
//   在旧正则下完全扫不到（它要求出现 from），于是"把边加回去"能静默过关。
//   src 里也确实有这种写法（`import 'ses'`）。
//   注意这里**只认行首**的 ③：真正的副作用 import 永远写在行首，而注释里提到的
//   （`// 不再 import './x.js'`、JSDoc 的 ` * import ...`）都不在行首 ⇒ 不会误报。
//   本门禁是**纯文本扫**，不解析 AST，所以"注释里别写带引号的 import 形式"这条约定依然有效。
const IMPORT_RE = /(?:^|[\s;])(?:import|export)\s[^;'"]*?from\s+['"]([^'"]+)['"]/g;
const DYN_RE = /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const SIDE_EFFECT_RE = /^[ \t]*import\s+['"]([^'"]+)['"]/gm;
const SPEC_RES = [IMPORT_RE, DYN_RE, SIDE_EFFECT_RE];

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
    for (const re of SPEC_RES) {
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

// ★ 既有环基线（R9 冻结 → R10 清零）。
//
//   R9 时这里冻结了 5 条既有环（只许减不许增）。R10 把 5 条**全部真拆掉**了，
//   所以基线现在是**空的**：`src/**` 一条环都不许有。
//
//   曾经有哪 5 条、怎么拆的（细节见 docs/audit-r10/环依赖清零.md）：
//     ① commands/index + actions + conversation
//        —— conversation 只想复用 containsCommand 这个**纯正则判定**，下沉成叶子
//           `commands/command_core.js`，两边都只 import 叶子。
//     ② commands/index + queries
//        —— 环源是 '!help'（要枚举全部命令）住在 queries 里。它本来就属于"汇总层"，
//           搬回 commands/index.js；queries 里那句 `!checkTask` 的动态 import 改成查本地表。
//     ③ conversation + mindserver_proxy
//     ④ conversation + mindserver_proxy + library/full_state
//        —— 收发两个方向都是**真实需求**（收要 convoManager，发要这条 socket），下沉不出东西；
//           于是依赖倒置：socket 引用下沉到接线叶子 `mindserver_wire.js`，
//           conversation 只认识叶子，proxy 连上后 bind 一次。
//     ⑤ mindcraft + mindserver
//        —— 同样是真实需求（控制面要指挥进程表），用**依赖注入**：
//           mindcraft.js（唯一组装点）把 agent 控制面当第 3 个参数传给 createMindServer。
//
//   为什么不会复发（只看基线清空是不够的，所以下面还有反向断言）：
//     · 每条被拆掉的边都有对应的"禁止方向"断言（见 ⑤ 段）：谁再 import 回去就会红，
//       而不是等"新增环"这条通用门禁在组合爆炸里给出一个难读的环名。
//     · 三个叶子模块（command_core / mindserver_wire / bot_paths_core）都有"必须是叶子"的断言。
//
//   收紧规则不变：只许减不许增 —— 现在减无可减，所以是 0。
const KNOWN_CYCLES = [];
const known = new Set(KNOWN_CYCLES);
const newCycles = cycles.filter((c) => !known.has(c));
check('src/** 一条循环依赖都没有（R10 起基线为 0，只许 0）',
    newCycles.length === 0,
    newCycles.length
        ? `发现 ${newCycles.length} 条：${newCycles.slice(0, 3).join(' || ')}`
        : `当前 ${cycles.length} 条`);
check('既有的 bot_paths ↔ world_store 环已消失（R9 的修复目标）',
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
// ③b R10：三个叶子模块 + 四条"禁止方向"（把每条被拆掉的边钉死）
// ────────────────────────────────────────────────────────────────
// 只靠 ② 的"不许有环"是不够的：环是组合出来的，红了以后给的是环名，
// 排查时不容易看出"是谁把哪条边加回来了"。所以把 R10 拆掉的**每条边**单独断言，
// 并在注释里写清"它一旦回来会重新长出哪条环"。这就是变异验证的机器化版本：
// 把任何一处改回旧写法，这里会立刻红，且错误信息直接点名那条边。
const normPath = (p) => p.split(path.sep).join('/');
const edgesFrom = (fileRel) => (graph.get(path.join(ROOT, ...fileRel.split('/'))) || [])
    .map((a) => normPath(path.relative(ROOT, a)));
const hasEdge = (fromRel, toRel) => edgesFrom(fromRel).includes(toRel);

check('conversation 不再 import commands/index（否则 ① index↔actions↔conversation 回来）',
    !hasEdge('src/agent/conversation.js', 'src/agent/commands/index.js'),
    hasEdge('src/agent/conversation.js', 'src/agent/commands/index.js')
        ? '又 import 回去了'
        : '已下沉到 commands/command_core.js');
check('queries 不再 import commands/index（否则 ② index↔queries 回来）',
    !hasEdge('src/agent/commands/queries.js', 'src/agent/commands/index.js'),
    hasEdge('src/agent/commands/queries.js', 'src/agent/commands/index.js')
        ? '又 import 回去了（注意：动态 import 也算）'
        : '!help 已搬回汇总层，!checkTask 改查本地表');
check('conversation 不再 import mindserver_proxy（否则 ③④ 两条环回来）',
    !hasEdge('src/agent/conversation.js', 'src/agent/mindserver_proxy.js'),
    hasEdge('src/agent/conversation.js', 'src/agent/mindserver_proxy.js')
        ? '又 import 回去了'
        : '发消息已走 mindserver_wire.js');
check('mindserver 不再 import mindcraft（否则 ⑤ 进程管理↔控制面 回来）',
    !hasEdge('src/mindcraft/mindserver.js', 'src/mindcraft/mindcraft.js'),
    hasEdge('src/mindcraft/mindserver.js', 'src/mindcraft/mindcraft.js')
        ? '又 import 回去了（应该用 createMindServer 的第 3 个参数注入）'
        : '改为 createMindServer(host, port, agent控制面) 注入');

/** 取一个文件 import 的所有 specifier（含动态 import），用于"必须是叶子"的断言。 */
const importSpecsOf = (absFile) => {
    if (!fs.existsSync(absFile)) return null;
    const src = fs.readFileSync(absFile, 'utf8');
    const specs = [];
    for (const re of SPEC_RES) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(src))) specs.push(m[1]);
    }
    return specs;
};

for (const leafRel of ['src/agent/commands/command_core.js', 'src/agent/mindserver_wire.js']) {
    const abs = path.join(ROOT, ...leafRel.split('/'));
    const specs = importSpecsOf(abs);
    check(`${leafRel} 存在（R10 下沉出来的叶子）`, specs !== null);
    if (specs === null) continue;
    const relativeImports = specs.filter((s) => s.startsWith('.'));
    check(`${leafRel} 是叶子：不 import 任何业务模块`,
        relativeImports.length === 0,
        relativeImports.length ? relativeImports.join(', ') : '无相对 import');
    const bare = specs.filter((s) => !s.startsWith('.') && !s.startsWith('node:'));
    check(`${leafRel} 没有第三方裸包依赖`, bare.length === 0, bare.length ? bare.join(', ') : '干净');
}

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

// ────────────────────────────────────────────────────────────────
// ④b 行为：R10 下沉出来的两个叶子真的能用（不是只"结构好看"）
// ────────────────────────────────────────────────────────────────
// 为什么要测：拆环最怕的是"图变干净了、行为悄悄变了"。这两个叶子都是**被搬走的**代码，
// 所以至少要证明搬完之后判据没漂（命令识别）与接线没断（socket 发送）。
{
    const core = await import(pathToFileURL(path.join(SRC, 'agent', 'commands', 'command_core.js')).href);
    check('containsCommand：命令在开头 ⇒ 认出', core.containsCommand('!stats') === '!stats');
    check('containsCommand：句中提到命令 ⇒ 不认（玩家聊天不算命令）',
        core.containsCommand('帮我看下 !stats') === null);
    check('containsCommand：模型输出允许"先说一句话再给命令"',
        core.containsCommand('好的\n!stats', { fromModel: true }) === '!stats');
    check('containsCommand：没有命令 ⇒ null', core.containsCommand('今天天气不错') === null);
}
{
    const wire = await import(pathToFileURL(path.join(SRC, 'agent', 'mindserver_wire.js')).href);
    let threw = false;
    try { wire.sendBotChat('someone', { message: 'hi', start: false, end: false }); }
    catch { threw = true; }
    check('wire：还没 bindSocket 时发送要大声报错（不静默丢消息）', threw);
    const sent = [];
    wire.bindSocket({ connected: true, emit: (...args) => sent.push(args) });
    wire.sendBotChat('zed', { message: 'hi', start: true, end: false });
    check('wire：bind 之后走 chat-message（事件名是唯一真相，不许各写一份）',
        sent.length === 1 && sent[0][0] === 'chat-message' && sent[0][1] === 'zed'
        && sent[0][2]?.message === 'hi');
    check('wire：hasSocket 反映绑定状态', wire.hasSocket() === true);
    wire.bindSocket(null);
    check('wire：解绑后 hasSocket=false 且发送再次报错',
        wire.hasSocket() === false && (() => { try { wire.sendBotChat('x', {}); return false; } catch { return true; } })());
}

console.log('');
console.log(`模块循环依赖回归：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
