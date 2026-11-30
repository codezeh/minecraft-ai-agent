/** config 的值域、组元信息与 settings.js 管理键。 */

export const GROUP_META = Object.freeze({
    network: {
        title: '服务器网络与准入',
        source: 'config/network.json',
        apply: 'restart-server',
        applyText: '需重启服务器',
        detail: '保存只改 config/network.json；要让改动进 server.properties，还要跑 '
            + '`node mindcraft/tools/server-net.mjs apply`（会自动备份 server.properties），然后重启服务器。',
        applyCommand: 'node mindcraft/tools/server-net.mjs apply',
    },
    identity: {
        title: '身份与权限',
        source: 'mindcraft/settings.js · identity_binding',
        apply: 'restart-agent',
        applyText: '需重启 agent',
        detail: 'agent 在**启动时**读 settings；改完要重启对应 agent（或 mindserver）才生效。',
    },
    backup: {
        title: '备份',
        source: 'config/backup.json',
        apply: 'immediate',
        applyText: '立即生效',
        detail: '备份逻辑每次触发都会重新读这个文件，改完不需要重启任何东西。',
    },
    runtime: {
        title: '运行时与安全',
        source: 'mindcraft/settings.js（顶层）',
        apply: 'new-agent',
        applyText: '对新启动的 bot 生效',
        detail: '这些键在 agent 启动时被读进内存；已经在跑的 bot 不受影响。',
    },
});

export const SCHEMA = Object.freeze({
    network: {
        bind: { kind: 'enum', values: ['localhost', 'all', 'custom'] },
        nic: { kind: 'string', maxLen: 64, pattern: /^[0-9A-Za-z.:_-]*$/ },
        whiteList: { kind: 'bool' },
        enforceWhiteList: { kind: 'bool' },
        onlineMode: { kind: 'bool' },
        players: { kind: 'stringArray', maxItems: 200, itemPattern: /^[A-Za-z0-9_]{1,16}$/ },
    },
    identity: {
        enabled: { kind: 'bool' },
        offline_owner_mode: { kind: 'enum', values: ['session', 'deny'] },
        offline_session_minutes: { kind: 'int', min: 15, max: 720, step: 15 },
        code_ttl_ms: { kind: 'int', min: 60_000, max: 3_600_000 },
        binding_ttl_ms: { kind: 'int', min: 86_400_000, max: 31_536_000_000 },
    },
    backup: {
        enabled: { kind: 'bool' },
        onServerStop: { kind: 'bool' },
        excludeSecrets: { kind: 'bool' },
        dailyAt: { kind: 'time' },
        keep: { kind: 'int', min: 1, max: 30 },
    },
    runtime: {
        allow_insecure_coding: { kind: 'bool' },
        allow_vision: { kind: 'bool' },
        code_timeout_mins: { kind: 'int', min: 1, max: 120 },
        max_messages: { kind: 'int', min: 10, max: 100 },
        num_examples: { kind: 'int', min: 0, max: 10 },
        spawn_timeout: { kind: 'int', min: 5, max: 300 },
        log_all_prompts: { kind: 'bool' },
        speak: { kind: 'bool' },
        chat_ingame: { kind: 'bool' },
        narrate_behavior: { kind: 'bool' },
        chat_bot_messages: { kind: 'bool' },
    },
});

export const SETTINGS_KEYS = Object.freeze({
    identity: ['enabled', 'offline_owner_mode', 'offline_session_minutes', 'code_ttl_ms', 'binding_ttl_ms'],
    runtime: [
        'allow_insecure_coding', 'allow_vision', 'code_timeout_mins', 'max_messages', 'num_examples',
        'spawn_timeout', 'log_all_prompts', 'speak', 'chat_ingame', 'narrate_behavior', 'chat_bot_messages',
    ],
});