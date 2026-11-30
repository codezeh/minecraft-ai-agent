/**
 * teammate wait policy 兼容入口。
 *
 * 可注入时钟/睡眠的轮询等待已迁到 src/logic/tasks/wait_policy.js；本文件只保留旧导入路径。
 */

export * from '../../logic/tasks/wait_policy.js';