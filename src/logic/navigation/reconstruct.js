/** 从 came Map 重建路径；came 的 key 是局部整数 bbox key。 */
export function reconstructPath({ found, came, decode }) {
    const path = [];
    let ck = found?.key;
    while (ck !== null && ck !== undefined) {
        const q = decode(ck);
        const info = came.get(ck);
        path.push({ x: q.x, y: q.y, z: q.z, action: info?.action ?? 'walk' });
        ck = info?.parent ?? null;
    }
    path.reverse();
    return path;
}