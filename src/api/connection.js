/**
 * connection 域的入参/出参契约（zod）。
 *
 * 这一域是 **service 接口层现在就要存在的理由**（ADR-0002）：联机有
 * 「局域网/本机直连」与「远程联机」两种形态，同一份契约、两套实现。
 * 所以契约必须与形态无关 —— 一旦这里出现 `mode` 之外的形态相关字段
 * （例如 `relayToken`），就说明契约被某一种实现绑住了。
 */

import { z } from 'zod';

/** @typedef {import('zod').infer<typeof DeploymentModeSchema>} DeploymentModeSchema */

/** 部署形态（与 model/dto/connection_dto.js 的 DeploymentMode 同义）。 */
export const DeploymentModeSchema = z.enum(['local', 'remote']);

/** 连接目标：host 与 port **分开**（`host:port` 的拆分是 controller 的事，不是契约的事）。 */
export const ConnectionTarget = z.object({
    host: z.string().min(1).max(253),
    port: z.number().int().min(1).max(65535),
    label: z.string().max(120).optional(),
}).strict();

/** 描述请求（无参数，但保留对象形状，避免将来加字段改签名）。 */
export const DescribeDeploymentQuery = z.object({}).strict();

/** 部署自描述出参。 */
export const DeploymentInfo = z.object({
    mode: DeploymentModeSchema,
    /** 结论来源：env / config / default / explicit —— 排查"配置没生效"时看这个 */
    source: z.string().min(1),
    reason: z.string().min(1),
    warnings: z.array(z.string()),
    impl: z.string().min(1),
});

/** 连接结果出参。 */
export const ConnectionResult = z.object({
    ok: z.boolean(),
    mode: DeploymentModeSchema,
    detail: z.string().optional(),
});

export default {
    DeploymentModeSchema,
    ConnectionTarget,
    DescribeDeploymentQuery,
    DeploymentInfo,
    ConnectionResult,
};
