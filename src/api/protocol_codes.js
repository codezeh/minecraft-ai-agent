/**
 * 协议层错误码（controller/service 对外返回的 code）。
 *
 * ★ 为什么要单独一个集合（r13 分层引入）：
 *   `agent/library/contract.js` 的 `CODES` 是**动作层**错误码 —— 描述"机器人做某个动作
 *   为什么失败"（NO_PATH / NO_TOOL / UNSAFE …），它的消费者是 agent 内部的执行链。
 *   而本文件是**协议层**：描述"这次请求为什么不合法"（BAD_REQUEST / INTERNAL_ERROR），
 *   消费者是面板前端。
 *
 *   这两套码混在一个命名空间会造成两个具体问题：
 *     ① 门禁 `tools/test_codes.mjs` 只认动作层 CODES，协议层码会被判成"未注册"而假红；
 *     ② 真正危险的是反向：有人为了过门禁，把协议码塞进 contract.CODES，
 *        于是动作层多了两个永远不会被执行链产生的码，判据被污染。
 *
 *   所以分开定义、各自校验，门禁按目录区分扫描范围。
 */

/** 请求形状/参数不合法（客户端可修正，不该重试同一请求） */
export const BAD_REQUEST = 'BAD_REQUEST';

/** 服务端内部错误（客户端无法修正，可重试或上报） */
export const INTERNAL_ERROR = 'INTERNAL_ERROR';

/** 全部协议码 —— 用于自检与文档生成，不参与动作层 contract.CODES */
export const PROTOCOL_CODES = Object.freeze([BAD_REQUEST, INTERNAL_ERROR]);

/** 是否为合法协议码 */
export function isProtocolCode(code) {
    return PROTOCOL_CODES.includes(code);
}
