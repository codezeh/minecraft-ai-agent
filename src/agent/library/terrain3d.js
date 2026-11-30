/**
 * terrain3d 兼容入口。
 *
 * 真实持久化/扫描/查询/失败记忆已迁到：
 *   - src/dao/terrain.js
 *   - src/logic/terrain/scan.js
 *   - src/logic/terrain/read.js
 *   - src/logic/terrain/fail.js
 *
 * 独立库文件名仍是 terrain3d.db；这里只保留旧 import 路径的 re-export，
 * 避免 agent/library、executor、tools 和 live 探针断链。
 */

import { CODES } from './contract.js';
import { TERRAIN_SCAN_FAILED } from '../../logic/terrain/scan.js';
import { closeTerrain } from '../../logic/terrain/lifecycle.js';

if (!CODES.includes(TERRAIN_SCAN_FAILED)) CODES.push(TERRAIN_SCAN_FAILED);

export {
    Y_MIN, Y_MAX, colKey, decodeColKey,
    openDb3d, dbFor,
} from '../../dao/terrain.js';

export function closeDb3d(baseDir) {
    closeTerrain(baseDir);
}

export { closeTerrain };

export {
    T, SCAN_MAX_RADIUS, SCAN_BATCH_COLUMNS, SCAN_REFRESH_ROUNDS,
    TERRAIN_SCAN_FAILED, classifyBlock, scanOutcome,
    scanSphere, discColumnBoxes, scanSphereIncremental,
} from '../../logic/terrain/scan.js';

export {
    SURF_GRID_MAX_ROWS, COLUMN_CACHE_MS, COLUMN_CACHE_MAX,
    columnSurfaces, columnSurfacesCached, clearColumnCache,
    boxSurfaces, surfExtent, surfGrid, hasSurface, stats3d,
    saveSurfaces, clearChunk, forgetSurface, noteDugSurface,
} from '../../logic/terrain/read.js';

export {
    FAIL_BOX_LIMIT, FAIL_MAX_ROWS, FAIL_READ_CACHE_MS,
    recordFail, readFails, invalidateFailCache, readFailsInBox,
    pruneFails, startFailPruner, clearFail,
} from '../../logic/terrain/fail.js';