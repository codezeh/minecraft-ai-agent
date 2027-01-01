import { mindserverUrl, resolveMindserverPort } from '../src/utils/mindserver_endpoint.js';

try {
    const mode = process.argv[2] || '--port';
    if (mode === '--port') {
        console.log(resolveMindserverPort());
    } else if (mode === '--health') {
        const response = await fetch(`${mindserverUrl()}/console`, { signal: AbortSignal.timeout(2500) });
        await response.body?.cancel();
        if (response.status !== 200 && response.status !== 401) throw new Error(`mindserver HTTP ${response.status}`);
    } else {
        throw new Error(`未知参数 ${mode}`);
    }
} catch (error) {
    console.error(error?.message ?? error);
    process.exitCode = 1;
}
