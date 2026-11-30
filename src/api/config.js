/**
 * config 域 HTTP wire 契约。
 *
 * 配置接口是 HTTP，不是 socket 事件，因此不登记到 EVENT_SCHEMAS。
 * 运行时 PUT 的键级校验仍由 config logic 执行，以保留现有错误码、
 * 错误消息和校验顺序；这里描述的是稳定的外发形状。
 */

import { z } from 'zod';

export const CONFIG_GROUPS = Object.freeze(['network', 'identity', 'backup', 'runtime']);
export const ConfigGroup = z.enum(CONFIG_GROUPS);

export const ConfigGroupMeta = z.looseObject({
    title: z.string(),
    source: z.string(),
    apply: z.string(),
    applyText: z.string(),
    detail: z.string(),
    applyCommand: z.string().optional(),
});

export const IdentityPolicyView = z.looseObject({
    effective: z.string(),
    uuidTrusted: z.boolean(),
    sessionMinutes: z.number(),
    reason: z.string(),
    desiredOnlineMode: z.boolean().optional(),
    actualOnlineMode: z.boolean().nullable().optional(),
    onlineModeSource: z.string().optional(),
    propsPath: z.string().nullable().optional(),
});

export const PendingApplyView = z.looseObject({
    network: z.boolean(),
});

export const BackupLogTailView = z.looseObject({
    exists: z.boolean(),
    lines: z.array(z.string()),
    error: z.string().optional(),
});

export const AgentModelInfo = z.looseObject({
    name: z.string(),
    model: z.string().nullable(),
    profile: z.string().nullable(),
    api: z.string().nullable(),
});

export const ProfileInfo = z.looseObject({
    file: z.string(),
    name: z.string().nullable(),
    api: z.string().nullable(),
    model: z.string().nullable(),
    ok: z.boolean().optional(),
    error: z.string().optional(),
});

export const NetworkConfig = z.looseObject({
    bind: z.string(),
    nic: z.string(),
    whiteList: z.boolean(),
    enforceWhiteList: z.boolean(),
    onlineMode: z.boolean(),
    players: z.array(z.string()),
});

export const IdentityConfig = z.looseObject({
    enabled: z.boolean().optional(),
    offline_owner_mode: z.string().optional(),
    offline_session_minutes: z.number().optional(),
    code_ttl_ms: z.number().optional(),
    binding_ttl_ms: z.number().optional(),
});

export const BackupConfig = z.looseObject({
    enabled: z.boolean(),
    onServerStop: z.boolean(),
    excludeSecrets: z.boolean(),
    dailyAt: z.string(),
    keep: z.number(),
});

export const RuntimeConfig = z.looseObject({
    allow_insecure_coding: z.boolean().optional(),
    allow_vision: z.boolean().optional(),
    code_timeout_mins: z.number().optional(),
    max_messages: z.number().optional(),
    num_examples: z.number().optional(),
    spawn_timeout: z.number().optional(),
    log_all_prompts: z.boolean().optional(),
    speak: z.boolean().optional(),
    chat_ingame: z.boolean().optional(),
    narrate_behavior: z.boolean().optional(),
    chat_bot_messages: z.boolean().optional(),
});

export const ConfigMeta = z.looseObject({
    groups: z.record(z.string(), ConfigGroupMeta),
    policy: IdentityPolicyView,
    pendingApply: PendingApplyView,
    backupLogTail: BackupLogTailView,
    agents: z.array(AgentModelInfo),
    profiles: z.array(ProfileInfo),
});

export const ConfigResponse = z.looseObject({
    network: NetworkConfig,
    identity: IdentityConfig,
    backup: BackupConfig,
    runtime: RuntimeConfig,
    meta: ConfigMeta,
});

/** PUT body 的传输标记；具体组的键仍由 logic 的 SCHEMA 校验。 */
export const ConfigUpdateBody = z.looseObject({
    confirm: z.boolean().optional(),
});

export const ConfigSuccessResponse = z.looseObject({
    ok: z.literal(true),
    group: ConfigGroup,
    applied: z.record(z.string(), z.unknown()),
    backup: z.string().nullable(),
    values: z.record(z.string(), z.unknown()),
});

export const ConfigErrorResponse = z.looseObject({
    error: z.string().min(1),
    message: z.string().optional(),
});

export const ConfigUpdateResponse = z.union([ConfigSuccessResponse, ConfigErrorResponse]);

export default {
    CONFIG_GROUPS,
    ConfigGroup,
    ConfigResponse,
    ConfigUpdateBody,
    ConfigSuccessResponse,
    ConfigErrorResponse,
    ConfigUpdateResponse,
};