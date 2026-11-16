# P0 前端任务书：接入生成类型

> 执行者：web-owner ｜ 前置：p0-contract 完成 ｜ 必读：`docs/arch/00-分层设计.md`

## 现状

- `web/src/api/types.gen.ts` 已存在（由 `mindcraft/tools/gen_api_types.mjs` 生成，勿手改，头部有 `AUTO-GENERATED` 与内容哈希）。
- `web/src/api/types.ts` 仍是**手写 223 行**，与生成类型存在重复定义。
- 上一轮 `WEB-01`「一条脏行整页白屏」的根因就是这套手写类型与服务端实际 payload 漂移。

## 要做的事

1. **收敛 `types.ts` 为薄扩展层**：与服务端契约重复的类型定义删掉，改为
   `export type { ... } from './types.gen'`。
2. **只保留生成器表达不了的东西**（前端内部视图模型、UI 专用派生类型、生成器标 `unknown` 需人工收敛的字段）。每保留一处，写一行注释说明「为什么不是生成的」。
3. **不许用 `as` / `any` 蒙过编译**。若生成类型比手写更严而报错，只有两种正确处置：
   - 服务端 schema 写窄了 ⇒ 报告给 contract-owner（不要自己改后端）；
   - 前端用法错了 ⇒ 改前端用法。
   两种情况都要在台账里列出来，说明是哪一种。
4. **证明类型检查非空转**：在用到生成类型的文件里故意写一个类型错误，确认 `npm run typecheck` exit≠0，然后删掉探针。把两次退出码都贴出来。

## 验收

- `cd web && npm run typecheck` ⇒ exit 0。
- 探针法证据（故意错 ⇒ 非 0；删掉 ⇒ 0）。
- `npm run build` 能过（**不要**提交 `dist` 变更；构建产物由单独的产物重建流程处理）。
- `types.ts` 行数应显著下降（原 223 行），台账里给出前后行数与保留清单。

## 产出

追加到 `docs/arch/p0-web.md`：删了哪些定义、保留哪些与原因、`as`/`any` 冲突清单（若有）、typecheck 两次退出码、前后行数对比。
