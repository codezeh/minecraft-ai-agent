/** bbox 内局部整数坐标键；键 0 是合法值，非法坐标返回 -1。 */
export function makeVoxelKeyCodec({ x0, z0, yLo, x1, z1, yHi }) {
    const WZ = z1 - z0 + 1;
    const WY = yHi - yLo + 1;
    const key = (x, y, z) => (
        x < x0 || x > x1 || z < z0 || z > z1 || y < yLo || y > yHi
            ? -1
            : ((x - x0) * WZ + (z - z0)) * WY + (y - yLo)
    );
    const decode = (k) => {
        const dy = k % WY;
        const rest = (k - dy) / WY;
        const dz = rest % WZ;
        const dx = (rest - dz) / WZ;
        return { x: x0 + dx, y: yLo + dy, z: z0 + dz };
    };
    return { key, decode, WZ, WY };
}