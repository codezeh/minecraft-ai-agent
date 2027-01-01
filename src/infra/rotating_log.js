import { Writable } from 'node:stream';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

export const DEFAULT_LOG_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_LOG_KEEP = 3;

function setting(value, fallback, maximum) {
    const number = Number(value);
    return Number.isInteger(number) && number > 0 && number <= maximum ? number : fallback;
}

export function createRotatingLog(file, options = {}) {
    const maxBytes = setting(options.maxBytes ?? process.env.MC_LOG_MAX_BYTES, DEFAULT_LOG_MAX_BYTES, 1024 * 1024 * 1024);
    const keep = setting(options.keep ?? process.env.MC_LOG_KEEP, DEFAULT_LOG_KEEP, 20);
    let handle = null;
    let size = 0;
    const close = async () => {
        const current = handle;
        handle = null;
        await current?.close();
    };
    const trimOversized = async () => {
        if (size <= maxBytes) return;
        await close();
        handle = await open(file, 'r+');
        const tail = Buffer.alloc(maxBytes);
        const { bytesRead } = await handle.read(tail, 0, maxBytes, size - maxBytes);
        await handle.truncate(0);
        let offset = 0;
        while (offset < bytesRead) {
            const result = await handle.write(tail, offset, bytesRead - offset, offset);
            if (!result.bytesWritten) throw new Error('Log truncation made no progress');
            offset += result.bytesWritten;
        }
        await close();
        handle = await open(file, 'a');
        size = bytesRead;
    };
    const rotate = async () => {
        await close();
        await rm(`${file}.${keep}`, { force: true });
        for (let index = keep; index >= 1; index--) {
            try { await rename(index === 1 ? file : `${file}.${index - 1}`, `${file}.${index}`); }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        handle = await open(file, 'a');
        size = 0;
    };
    const append = async bytes => {
        let offset = 0;
        while (offset < bytes.length) {
            if (size >= maxBytes) await rotate();
            const length = Math.min(bytes.length - offset, maxBytes - size);
            const result = await handle.write(bytes, offset, length, null);
            if (!result.bytesWritten) throw new Error('Log write made no progress');
            size += result.bytesWritten;
            offset += result.bytesWritten;
        }
    };
    const stream = new Writable({
        construct(callback) {
            mkdir(dirname(file), { recursive: true })
                .then(() => open(file, 'a'))
                .then(async result => {
                    handle = result;
                    size = (await handle.stat()).size;
                    await trimOversized();
                    if (options.rotateOnOpen && size > 0) await rotate();
                    callback();
                    stream.emit('ready');
                })
                .catch(callback);
        },
        write(bytes, _encoding, callback) { append(bytes).then(() => callback(), callback); },
        final(callback) { close().then(() => callback(), callback); },
        destroy(error, callback) { close().then(() => callback(error), callback); },
    });
    return stream;
}
