import net from 'node:net';

/** 一次认证与命令交换，凭据只通过连接发送。 */
export function requestRcon(command, { host = '127.0.0.1', port, password, timeout = 5000 } = {}) {
    return new Promise((resolve, reject) => {
        if (!password) { reject(new Error('没有 RCON 密码')); return; }
        if (!Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) {
            reject(new Error('RCON 端口不合法'));
            return;
        }
        const socket = net.connect(Number(port), host);
        let buffer = Buffer.alloc(0);
        let authenticated = false;
        let settled = false;
        const finish = (error, body) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            if (error) reject(error);
            else resolve(body);
        };
        const timer = setTimeout(() => finish(new Error('RCON 请求超时')), timeout > 0 ? timeout : 5000);
        const send = (id, type, body) => {
            const bytes = Buffer.from(body, 'utf8');
            const frame = Buffer.alloc(bytes.length + 14);
            frame.writeInt32LE(bytes.length + 10, 0);
            frame.writeInt32LE(id, 4);
            frame.writeInt32LE(type, 8);
            bytes.copy(frame, 12);
            socket.write(frame);
        };
        socket.once('connect', () => send(1, 3, password));
        socket.on('data', bytes => {
            buffer = Buffer.concat([buffer, bytes]);
            while (!settled && buffer.length >= 4) {
                const length = buffer.readInt32LE(0);
                if (length < 10 || length > 1024 * 1024) {
                    finish(new Error('RCON 响应长度不合法'));
                    return;
                }
                if (buffer.length < length + 4) return;
                const id = buffer.readInt32LE(4);
                const type = buffer.readInt32LE(8);
                if (buffer[length + 2] !== 0 || buffer[length + 3] !== 0) {
                    finish(new Error('RCON 响应结束标记不合法'));
                    return;
                }
                const body = buffer.subarray(12, length + 2).toString('utf8');
                buffer = buffer.subarray(length + 4);
                if (!authenticated) {
                    if (type !== 2) continue;
                    if (id === -1) { finish(new Error('RCON 认证失败')); return; }
                    if (id !== 1) continue;
                    authenticated = true;
                    send(2, 2, String(command));
                } else if (id === 2 && type === 0) {
                    finish(null, body);
                }
            }
        });
        socket.once('error', error => finish(error));
        socket.once('close', () => finish(new Error('RCON 连接在响应前关闭')));
    });
}
