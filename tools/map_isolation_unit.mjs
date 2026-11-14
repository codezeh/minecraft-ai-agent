/**
 * R8 P2-5 回归：**地图必须按「存档（worldId） + 维度（dimension）」隔离，且旧地图不能丢。**
 *
 * 修的是什么（旧行为）：
 *   `bot_paths.mapDirOf()` 只拼 `<bots>/<name>/map`，`terrain3d.surf` 主键只有 (x, z, y)：
 *     · 同名 bot 在 A 存档与 B 存档里共用同一份 `terrain3d.db`；
 *     · 主世界与下界共用同一份库 —— 主世界 (0,64,0) 的地面会被下界同坐标的扫描覆盖，
 *       规划器读到的是**另一个维度**的地形（"规划得很好、走起来全错"）。
 *
 * 现在：`<bots>/<name>/worlds/<worldId>/<dimension>/map`，一个 (存档,维度) 一个库。
 *   worldId 来自 `world_store.currentWorldId()`（唯一真相，本文件第 ① 条锁它）；
 *   dimension 来自 `bot.game.dimension`，**每次调用都重读**（第 ⑥ 条锁"换维度选对应库"）。
 *
 * ── 旧地图迁移策略（本文件第 ⑦~⑪ 条锁它）──
 *   策略：**首次取新路径时，把旧目录 `<bots>/<name>/map` 复制到新路径，并留
 *   `LEGACY-MAP-MIGRATED.json` 认领标记；旧目录一个字节都不删。**
 *   为什么复制不搬家：仓库里还有按旧路径硬编码的工具/基准（bench_real_map、
 *   test_path3d、verify_y_semantics 的默认 `bots/deepseek/map`），搬家会让它们读到空库；
 *   复制只增不减，最坏多占磁盘，不会制造"数据看着丢了"。
 *   为什么旧库只归**第一个**访问到的维度：旧库里主世界/下界数据混在同一坐标空间，
 *   无法事后分离；复制进所有维度 = 把主世界地形当下去给下界规划器用，
 *   比"下界暂时没有旧数据"危险得多。
 *
 * ── 哪条断言会在"改回旧行为"时变红 ────────────────────────────────
 *   把 `mapDirOf` 改回 `${botsRootOf()}/${name}/map`（其余不动）⇒
 *     ①②③④⑥（不同世界/维度得到不同路径）、⑦~⑪（迁移）全部红。
 *   反向验证命令（在仓库根执行，跑完记得还原）：
 *     cp mindcraft/src/agent/library/bot_paths.js /tmp/bp.js
 *     node mindcraft/tools/map_isolation_unit.mjs    # 先确认全绿
 *     # 手工把 mapDirOf 的 return 改成 legacyMapDirOf(agentOrBot)，再跑：
 *     node mindcraft/tools/map_isolation_unit.mjs    # 必须 exit 1
 *     cp /tmp/bp.js mindcraft/src/agent/library/bot_paths.js
 *
 * 全部离线：bots 根 / 世界目录都指到临时目录，不碰真实 bots/ 与 server/world。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'map-isolation-'));
const BOTS = path.join(TMP, 'bots');
const WORLD_DIR = path.join(TMP, 'world');
fs.mkdirSync(BOTS, { recursive: true });
fs.mkdirSync(WORLD_DIR, { recursive: true });
// 权威 world_id 的 sidecar（world_store 的形状：{schema, id, createdAt}）
const SIDECAR_ID = 'w-unit-aaaaaaaa';
fs.writeFileSync(path.join(WORLD_DIR, 'world-id.json'),
    `${JSON.stringify({ schema: 1, id: SIDECAR_ID, createdAt: new Date().toISOString() })}\n`, 'utf8');

// ★ 必须在设置环境变量之后 import：bot_paths / world_store 都按环境变量取根目录。
process.env.MC_BOTS_ROOT = BOTS;
process.env.MC_WORLD_DIR = WORLD_DIR;

const {
    mapDirOf, legacyMapDirOf, dimensionOf, worldIdOfMap,
} = await import('../src/agent/library/bot_paths.js');
const { currentWorldId } = await import('../src/mindcraft/world_store.js');
const t3d = await import('../src/agent/library/terrain3d.js');

let pass = 0, fail = 0;
const okCase = (n, e = '') => { pass++; console.log(`PASS ${n} ${e}`); };
const badCase = (n, actual) => { fail++; console.log(`FAIL ${n} ${actual}`); };
const check = (n, cond, actual, evidence = '') => (cond ? okCase(n, evidence) : badCase(n, actual));
const norm = (p) => String(p ?? '').replace(/\\/g, '/');

const botOver = { username: 'unit_bot', game: { dimension: 'overworld' } };
const botNether = { username: 'unit_bot', game: { dimension: 'the_nether' } };

try {
    // ── ① worldId 必须来自 world_store 的唯一入口，不是自己造的 ─────────────
    {
        const a = worldIdOfMap();
        const b = currentWorldId({ quiet: true });
        check('worldId 来自 world_store.currentWorldId()',
            a === SIDECAR_ID && b === SIDECAR_ID, `map=${a} store=${b}`);
    }

    // ── ② 主世界 / 下界 ⇒ 不同路径（旧行为：同一条路径 ⇒ 变红）───────────────
    const pOver = mapDirOf(botOver);
    const pNether = mapDirOf(botNether);
    {
        const okShape = norm(pOver) === `${norm(BOTS)}/unit_bot/worlds/${SIDECAR_ID}/overworld/map`
            && norm(pNether) === `${norm(BOTS)}/unit_bot/worlds/${SIDECAR_ID}/the_nether/map`;
        check('主世界与下界得到不同路径（形状也符合契约）',
            pOver !== pNether && okShape, `${pOver} | ${pNether}`);
    }

    // ── ③ 不同存档 ⇒ 不同路径 ────────────────────────────────────────────
    {
        const other = mapDirOf(botOver, { worldId: 'w-unit-bbbbbbbb' });
        check('不同存档得到不同路径',
            other !== pOver && norm(other).includes('/worlds/w-unit-bbbbbbbb/'), other);
    }

    // ── ④ 同 (存档,维度) 幂等 ────────────────────────────────────────────
    check('同一 (存档,维度) 路径稳定', mapDirOf(botOver) === pOver, mapDirOf(botOver));

    // ── ⑤ 维度解析不出 ⇒ 独立命名空间 unknown，不与 overworld 混 ──────────────
    {
        const pNoDim = mapDirOf({ username: 'unit_bot' });
        check('解析不出维度时落到 unknown 且不与 overworld 合并',
            norm(pNoDim).endsWith('/unknown/map') && pNoDim !== pOver, pNoDim);
        check('dimensionOf 去 minecraft: 前缀',
            dimensionOf({ game: { dimension: 'minecraft:the_end' } }) === 'the_end',
            dimensionOf({ game: { dimension: 'minecraft:the_end' } }));
    }

    // ── ⑥ 数据真的分库：主世界写进去的东西，下界库读不到 ────────────────────
    {
        t3d.saveSurfaces(pOver, [{ x: 0, z: 0, y: 64, t: t3d.T.SOLID }]);
        const overCells = t3d.stats3d(pOver).cells;
        const netherCells = t3d.stats3d(pNether).cells;
        check('主世界的地形在下界库里读不到（真分库）',
            overCells === 1 && netherCells === 0, `over=${overCells} nether=${netherCells}`);
        t3d.closeDb3d(pNether); t3d.closeDb3d(pOver);
    }

    // ── ⑦ 换维度 ⇒ 选对应库（每次调用重读 bot.game.dimension）───────────────
    {
        const b = { username: 'unit_bot', game: { dimension: 'overworld' } };
        const first = mapDirOf(b);
        b.game.dimension = 'the_nether';
        const after = mapDirOf(b);
        check('切换维度后 mapDirOf 选到对应库',
            first === pOver && after === pNether, `${first} → ${after}`);
    }

    // ── ⑧ 旧地图迁移：新路径能读到旧数据（复制，不是搬走）───────────────────
    const legacyBot = { username: 'legacy_bot', game: { dimension: 'overworld' } };
    const legacyDir = legacyMapDirOf(legacyBot);
    {
        fs.mkdirSync(legacyDir, { recursive: true });
        t3d.saveSurfaces(legacyDir, [
            { x: 0, z: 0, y: 63, t: t3d.T.SOLID },
            { x: 0, z: 0, y: 20, t: t3d.T.SOLID },
        ]);
        t3d.closeDb3d(legacyDir);

        const newDir = mapDirOf(legacyBot);
        const newCol = t3d.columnSurfaces(newDir, 0, 0);
        check('迁移后新路径能读到旧地图数据（2 个面）',
            newCol.length === 2 && JSON.stringify(newCol.map((r) => r.y).sort((a, b) => b - a))
                === JSON.stringify([63, 20]), `${newDir} → ${JSON.stringify(newCol)}`);
        check('迁移是"复制"不是"搬家"：旧目录与旧库都还在',
            fs.existsSync(legacyDir) && fs.existsSync(path.join(legacyDir, 'terrain3d.db')),
            legacyDir);
        check('旧库内容一个面都没少',
            t3d.columnSurfaces(legacyDir, 0, 0).length === 2, 'legacy intact');
    }

    // ── ⑨ 认领标记：写明来自哪、落到哪个维度（不静默）───────────────────────
    {
        const claim = path.join(BOTS, 'legacy_bot', 'worlds', SIDECAR_ID, 'LEGACY-MAP-MIGRATED.json');
        let body = null;
        try { body = JSON.parse(fs.readFileSync(claim, 'utf8')); } catch { body = null; }
        check('迁移留了认领标记，且记下 dimension',
            !!body && body.dimension === 'overworld' && norm(body.source) === norm(legacyDir)
            && Array.isArray(body.copied) && body.copied.length > 0,
            body ? JSON.stringify({ dim: body.dimension, copied: body.copied }) : `missing ${claim}`);
    }

    // ── ⑩ 旧库不会被复制进**别的**维度（主世界地形不许当下去给下界）──────────
    {
        const netherNew = mapDirOf({ username: 'legacy_bot', game: { dimension: 'the_nether' } });
        const hasDbFile = fs.existsSync(path.join(netherNew, 'terrain3d.db'));
        const cells = t3d.stats3d(netherNew).cells;
        check('旧库不会被复制进下界命名空间（宁缺勿错）',
            !hasDbFile && cells === 0 && norm(netherNew).includes('/the_nether/'),
            `${netherNew} hasDb=${hasDbFile} cells=${cells}`);
        t3d.closeDb3d(netherNew);
    }

    // ── ⑪ 迁移后写新库不污染旧库（两边彻底分开）─────────────────────────────
    {
        const newDir = mapDirOf(legacyBot);
        t3d.saveSurfaces(newDir, [{ x: 1, z: 0, y: 64, t: t3d.T.SOLID }]);
        const legacyHas = t3d.columnSurfaces(legacyDir, 1, 0).length;
        check('写新库不会污染旧库', legacyHas === 0, `legacy(1,0)=${legacyHas}`);
        t3d.closeDb3d(newDir);
    }

    // ── ⑫ sidecar 坏掉取不到 worldId ⇒ 显式退回旧路径（不编 id、不合并存档）──
    {
        const badWorld = path.join(TMP, 'world-bad');
        fs.mkdirSync(badWorld, { recursive: true });
        fs.writeFileSync(path.join(badWorld, 'world-id.json'), '{ not json', 'utf8');
        process.env.MC_WORLD_DIR = badWorld;      // 换环境 ⇒ worldId 缓存键变，重新解析

        const p = mapDirOf(botOver);
        check('取不到 worldId 时退回旧路径（并已告警）',
            norm(p) === norm(legacyMapDirOf(botOver)) && !norm(p).includes('/worlds/'), p);
    }
} finally {
    // 连接缓存里有临时库句柄，先关掉再删目录（Windows 上不关会删不掉）
    for (const d of [BOTS]) {
        try { t3d.closeDb3d(path.join(d, 'unit_bot', 'worlds', SIDECAR_ID, 'overworld', 'map')); } catch { /* ignore */ }
        try { t3d.closeDb3d(path.join(d, 'unit_bot', 'worlds', SIDECAR_ID, 'the_nether', 'map')); } catch { /* ignore */ }
        try { t3d.closeDb3d(path.join(d, 'legacy_bot', 'map')); } catch { /* ignore */ }
        try { t3d.closeDb3d(path.join(d, 'legacy_bot', 'worlds', SIDECAR_ID, 'overworld', 'map')); } catch { /* ignore */ }
        try { t3d.closeDb3d(path.join(d, 'legacy_bot', 'worlds', SIDECAR_ID, 'the_nether', 'map')); } catch { /* ignore */ }
    }
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ }
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}：${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
