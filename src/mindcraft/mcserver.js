import net from 'net';
import mc from 'minecraft-protocol';

/**
 * Scans the IP address for Minecraft LAN servers and collects their info.
 * @param {string} ip - The IP address to scan.
 * @param {number} port - The port to check.
 * @param {number} timeout - The connection timeout in ms.
 * @param {boolean} verbose - Whether to print output on connection errors.
 * @returns {Promise<Array>} - A Promise that resolves to an array of server info objects.
 */
export function serverInfo(ip, port, timeout = 1000, verbose = false) {
    // 本来就是 Promise：不需要再包 Promise.resolve（去掉 async 后直接 return 即可）
    return new Promise((resolve) => {

        let timeoutId = setTimeout(() => {
            if (verbose)
                console.error(`Timeout pinging server ${ip}:${port}`);
            resolve(null); // Resolve as null if no response within timeout
        }, timeout);

        mc.ping({
            host: ip,
            port
        }, (err, response) => {
            clearTimeout(timeoutId);

            if (err) {
                if (verbose)
                    console.error(`Error pinging server ${ip}:${port}`, err);
                return resolve(null);
            }

            // extract version number from modded servers like "Paper 1.21.4"
            const version = response?.version?.name || '';
            const match = String(version).match(/\d+\.\d+(?:\.\d+)?/);
            const numericVersion = match ? match[0] : null;
            if (numericVersion !== version) {
                console.log(`Modded server found (${version}), attempting to use ${numericVersion}...`);
            }

            // ★ R11 CORE-12（2026-11-15）：MOTD 解析必须**有守卫**。
            //   协议允许 `description` 是**字符串**（或缺失），原来直接
            //   `response.description.text` ⇒ 在 mc.ping 的**回调**里抛 TypeError，
            //   没有任何人接这条异常（这个 promise 会永远 pending，getServer 只能在
            //   1s 超时后拿到 null，日志里连"为什么没探到"都看不出来）。
            const serverInfo = {
                host: ip,
                port,
                name: motdTextOf(response?.description),
                ping: response?.latency,
                version: numericVersion
            };

            resolve(serverInfo);
        });
    });
}

/**
 * 取 MOTD 的可读文本（★ R11 CORE-12）。
 *
 * 三种合法形状都要认：`{text: '...'}`（最常见）、纯字符串（协议允许）、缺失/其它。
 * 任何形状都不许抛 —— 它跑在 `mc.ping` 的**回调**里，抛出去没人接。
 *
 * @param {unknown} description 服务器返回的 description
 * @returns {string}
 */
export function motdTextOf(description) {
    if (typeof description === 'string') return description.trim() || 'No description provided.';
    if (description && typeof description === 'object') {
        // 新版协议是复合结构（text + extra[]），这里只要"人看得懂的一句"
        const text = typeof description.text === 'string' ? description.text : '';
        const extra = Array.isArray(description.extra)
            ? description.extra.map((c) => (typeof c === 'string' ? c : c?.text ?? '')).join('')
            : '';
        const joined = (text + extra).trim();
        return joined || 'No description provided.';
    }
    return 'No description provided.';
}

/**
 * Scans the IP address for Minecraft LAN servers and collects their info.
 * @param {string} ip - The IP address to scan.
 * @param {boolean} earlyExit - Whether to exit early after finding a server.
 * @param {number} timeout - The connection timeout in ms.
 * @returns {Promise<Array>} - A Promise that resolves to an array of server info objects.
 */
export async function findServers(ip, earlyExit = false, timeout = 100, opts = {}) {
    const servers = [];
    const startPort = Number.isFinite(opts.startPort) ? opts.startPort : 49000;
    const endPort = Number.isFinite(opts.endPort) ? opts.endPort : 65000;
    // ★ R6 #32：**总预算 + 并发度**。原来是"49000→65000 逐端口串行"，每个端口最多 100ms
    //   ⇒ 最坏 ~27 分钟，期间全进程日志静默（见下），且没有任何上限能把它掐断。
    const totalBudgetMs = Number.isFinite(opts.totalBudgetMs) ? opts.totalBudgetMs : 20000;
    const concurrency = Math.max(1, Math.min(256, Number.isFinite(opts.concurrency) ? opts.concurrency : 64));
    const deadline = Date.now() + totalBudgetMs;

    const checkPort = (port) => {
        return new Promise((resolve) => {
            const socket = net.createConnection({ host: ip, port, timeout }, () => {
                socket.end();
                resolve(port); // Port is open
            });
            socket.on('error', () => resolve(null)); // Port is closed
            socket.on('timeout', () => {
                socket.destroy();
                resolve(null);
            });
        });
    };

    // ★ R6 #32：`try/finally` 必须还原 console.log —— 原来中途抛错会让它**永久**是空函数
    //   （直到重启），后续日志全静默（排查者只会以为"服务卡死了"）。
    const originalConsoleLog = console.log;
    const muted = () => { };
    console.log = muted;
    try {
        for (let port = startPort; port <= endPort; port += concurrency) {
            if (Date.now() >= deadline) {
                console.warn(`[mcserver] 端口扫描超过总预算 ${totalBudgetMs}ms（已扫到 ${port}），提前结束`
                    + `（已发现 ${servers.length} 个）；请直接在 settings 里显式写 port`);
                break;
            }
            const batch = [];
            for (let p = port; p < port + concurrency && p <= endPort; p += 1) batch.push(p);
            // 并发探测再加上每个"开着"的端口 ping 一次（保持原来的发现语义，只是不再串行）
            const found = await Promise.all(batch.map((p) => checkPort(p)));
            for (const openPort of found) {
                if (!openPort) continue;
                const server = await serverInfo(ip, openPort, 200, false);
                if (!server) continue;
                servers.push(server);
                if (earlyExit) return servers;
            }
        }
    } finally {
        // 只还原"还是我们那个空函数"的情况：别人若在这期间换了 console.log，别覆盖他
        if (console.log === muted) console.log = originalConsoleLog;
    }

    return servers;
}

/**
 * Gets the MC server info from the host and port.
 * @param {string} host - The host to search for.
 * @param {number} port - The port to search for.
 * @param {string} version - The version to search for.
 * @returns {Promise<Object>} - A Promise that resolves to the server info object.
 */
export async function getServer(host, port, version) {
    let server = null;
    let serverString = "";
    let serverVersion = "";
    
    // Search for server
    if (port == -1)
    {
        console.log(`No port provided. Searching for LAN server on host ${host}...`);
        
        await findServers(host, true).then((servers) => {
            if (servers.length > 0)
                server = servers[0];
        });

        if (server == null)
            throw serverError('SERVER_NOT_FOUND', `No server found on LAN.`);
    }
    else
        server = await serverInfo(host, port, 1000, true);

    // Server not found
    if (server == null) 
        throw serverError('SERVER_NOT_FOUND',
            `MC server not found. (Host: ${host}, Port: ${port}) Check the host and port in settings.js, and ensure the server is running and open to public or LAN.`);

    serverString = `(Host: ${server.host}, Port: ${server.port}, Version: ${server.version})`;

    if (version === "auto") 
        serverVersion = server.version;
    else
        serverVersion = version;

    // ★★★ R11 CORE-12（2026-11-15）：**没有数字版本号时不许再 `null.startsWith` 崩。**
    //
    //   缺陷原貌：`serverInfo()` 的版本号靠正则从 MOTD 里抽，抽不到就是 `null`
    //   （代理/velocity 前置层、自定义 motd 常见）；`auto` 分支把它当版本用，
    //   于是 `serverVersion.startsWith(v)` 抛
    //   `TypeError: Cannot read properties of null (reading 'startsWith')`。
    //   这个 TypeError 又被 `mindcraft.js` 的 catch 吞成一行 `Error getting server:`，
    //   然后**继续连**（`minecraft_version = null`）⇒ 真正的"版本判定没做成"
    //   被伪装成"连接警告"，后续 mineflayer 以更晦涩的方式失败或连错协议版本。
    //
    //   现在：显式抛**可读**错误，并带上 `code` 让调用方区分：
    //     · auto 且探测不到版本 ⇒ **必须拒绝**（不可能猜对协议版本）；
    //     · 用户显式写了版本、只是探测失败 ⇒ 可以继续（用户的版本号就是答案）。
    const sv = String(serverVersion ?? '').trim();
    if (!sv) {
        throw serverError('VERSION_UNKNOWN',
            `无法确定服务器版本：MOTD 里没有可识别的版本号${serverString}。`
            + '请在 settings 里显式写 minecraft_version（不要用 auto）。');
    }
    // Server version unsupported / mismatch
    const isSupported = mc.supportedVersions.some(v => 
        sv === v || (sv.startsWith(v) && sv.charAt(v.length) === '.')
    ); // Checks version or parent version (e.g. if 1.7 is supported then 1.7.2 will be allowed)
     if (!isSupported)
        throw serverError('VERSION_UNSUPPORTED',
            `MC server was found ${serverString}, but version is unsupported. Supported versions are: ${mc.supportedVersions.join(", ")}.`);
    else if (version !== "auto" && server.version !== version)
        throw serverError('VERSION_MISMATCH',
            `MC server was found ${serverString}, but version is incorrect. Expected ${version}, but found ${server.version}. Check the server version in settings.js.`);
    else
        console.log(`MC server found. ${serverString}`);

    return server;
}

/**
 * 带 machine-readable `code` 的服务器探测错误（★ R11 CORE-12）。
 *
 * 为什么要有 code：`createAgent`（`mindcraft.js`）必须能区分
 *   「**auto** 且探测失败 = 必须拒绝」与「用户显式指定了版本、只是探测失败 = 可以继续」。
 * 原来它只能拿到一个 message 字符串，于是**一律**选择"继续连"，
 * 把"版本判定没做成"伪装成一条警告。
 *
 * @param {'SERVER_NOT_FOUND'|'VERSION_UNKNOWN'|'VERSION_UNSUPPORTED'|'VERSION_MISMATCH'} code
 * @param {string} message
 * @returns {Error & {code: string}}
 */
export function serverError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
}
