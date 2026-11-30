/**
 * agent 侧地形视图组装（无 socket、无 base64）。
 *
 * 依赖由 mindserver_proxy 注入：bot.blockAt 只能来自 agent 进程，store 查询仍走
 * terrain3d 兼容端口。这样夹取、bbox、fails 降级和字段形状可以离线测试。
 */

export async function buildTerrainView({ bot, opts } = {}, ports = {}) {
    const start = typeof ports.now === 'function' ? ports.now() : Date.now();
    if (!bot?.entity) return { ok: false, reason: 'bot_not_spawned' };

    const {
        mapDirOf, mkdirSync, surfGrid, readFailsInBox,
        failPanelTtlMs = 30 * 60 * 1000,
    } = ports;
    if (typeof mapDirOf !== 'function' || typeof surfGrid !== 'function') {
        throw new Error('buildTerrainView 缺少 mapDirOf/surfGrid port');
    }

    const mapDir = mapDirOf(bot);
    try { mkdirSync?.(mapDir, { recursive: true }); } catch { /* 建不了就让查询按读不到处理 */ }

    const p = bot.entity.position;
    const mode = opts?.mode === 'full' ? 'full' : 'around';
    const lod = Math.min(Math.max(Number(opts?.lod) || 1, 1), 8);
    const radius = Math.min(Math.max(Number(opts?.radius) || 48, 8), 256);

    let box;
    if (mode === 'full') {
        box = { x0: -30000, z0: -30000, x1: 30000, z1: 30000 };
    } else {
        const cx = Math.floor(p.x), cz = Math.floor(p.z);
        box = { x0: cx - radius, x1: cx + radius, z0: cz - radius, z1: cz + radius };
    }

    const grid = await surfGrid(mapDir, { ...box, lod });
    if (!grid.ok) return { ok: false, reason: grid.reason };

    let fails = [];
    try {
        fails = readFailsInBox?.(mapDir, {
            x0: grid.bbox.x0, x1: grid.bbox.x1, z0: grid.bbox.z0, z1: grid.bbox.z1,
            ttlMs: failPanelTtlMs, limit: 3000,
        }) || [];
    } catch { fails = []; }

    return {
        ok: true,
        mode,
        lod: grid.lod,
        lodEscalated: grid.lodEscalated,
        bbox: grid.bbox,
        origin: grid.origin,
        dtype: grid.dtype,
        count: grid.count,
        pos: grid.pos,
        types: grid.types,
        fails,
        ms: Math.max(0, (typeof ports.now === 'function' ? ports.now() : Date.now()) - start),
    };
}

export default buildTerrainView;