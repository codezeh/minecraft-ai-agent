// eslint.config.js
import globals from "globals";
import pluginJs from "@eslint/js";
import noFloatingPromise from "eslint-plugin-no-floating-promise";

// ══════════════════════════════════════════════════════════════════════════════
// 分层依赖方向（ADR-0002：后端分层与 service 双形态）
//
// 为什么用 lint 而不是"靠自觉"：依赖方向是**唯一**能防止分层腐化的机制。
// 一旦 controller 里出现一次 `import { board_dao } from '../dao/board_dao.js'`，
// 分层就变成了装饰 —— 而代码评审不会每次都抓到，lint 会。
//
// 规则（只看本骨架的六个新目录；历史目录 src/agent、src/mindcraft 等**不在本轮治理范围**）：
//   api/**         → 只能用 model/
//   dao/**         → 只能用 model/
//   service/**     → 只能用 model/、api/（以及同层相对导入）
//   logic/**       → 可用 dao/、model/、service/（以及同层相对导入）
//   controller/**  → 只能用 api/、service/、model/
//   model/**       → 不许 import 任何其它层（纯数据/纯错误类型，是叶子）
//
// ★ 怎么验证这些规则**真的生效**（一定要实际做过一次，别只看配置）：
//   1. 临时新建 `src/controller/_violation_tmp.js`，内容一行：
//        import { findJobs } from '../dao/board_dao.js';
//   2. 跑 `npx eslint src/controller/_violation_tmp.js`
//      → 期望报 `no-restricted-imports`，消息里写清"controller 不许 import dao"；
//   3. 再试 `src/service/_violation_tmp.js` 里 `import { assemble } from '../logic/assemble.js';`
//      → 期望同样报错；
//   4. **验完删掉**这两个临时文件（它们只是探针，不是代码）。
//   2026-11-16 本轮实测：两条都按预期报错，删除后 `npx eslint src` 恢复 0 problems。
//
// ★ 历史目录为什么不加规则：src/agent（含 agent/library）与 src/mindcraft 是"待迁入"代码，
//   它们现在**本来就**跨层互相 import（例如 agent → mindcraft）。给它们套方向规则会让
//   lint 立刻全红，而正确做法是"迁一层、收一层"，不是为了让 lint 变绿去改业务代码。
//   这条边界写进了 ADR-0002「迁移边界」与各层 README。
// ══════════════════════════════════════════════════════════════════════════════

/** 历史目录：新分层一律不许直接依赖（它们是要被 service/dao 取代的东西）。 */
const LEGACY_DIRS = [
  '../agent/**',
  '../mindcraft/**',
  '../models/**',
  '../process/**',
  '../utils/**',
  '../sim/**',
  '../infra/**',
];

const LEGACY_MSG =
  '分层骨架不得直接依赖历史目录（src/agent、src/mindcraft 等是"待迁入"代码）：' +
  '取数据去 dao/（经 logic/），要能力去 service/。见 docs/adr/ADR-0002。';

/**
 * 把分层 glob（`../dao/**`）归一成目录名（`dao`），供动态 import 的 selector 用。
 * @param {string[]} globs
 * @returns {string[]}
 */
const dirNamesOf = (globs) => globs.map((g) => g.replace(/^\.\.\//, '').replace(/\/\*\*$/, ''));

/** 正则元字符转义（目录名里目前不会有，但别让将来加了 `+`/`(` 就静默失效）。 */
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 动态 `import()` 的分层门禁（F2，2026-11-16 复核结论 §6）。
 *
 * ★ 为什么需要这条：`no-restricted-imports` 只管 **static import**，不管 `ImportExpression`。
 *   复核实测：在 `src/controller/` 里写 `await import('../dao/board_dao.js')`，
 *   `npx eslint` **exit 0** —— 也就是"分层依赖方向"这条 ADR-0002 的唯一强制机制，
 *   可以被一个函数调用绕过。静态 import 同样的内容会报错。
 *
 * ★ 为什么用 `value=/…/` 属性正则而不是一刀切禁掉所有动态 import：
 *   `logic/` **允许** import `dao/`（那是它的正常依赖），`service/` 允许 import `api/`。
 *   一刀切会把合法用法也判红，然后人就会去 SKIP_GATE —— 那是把门焊死再拆掉。
 *   所以按层生成：只禁**该层本来就不许 import 的目录**（与静态规则同一份 banned 列表，
 *   不抄第二份判据 —— 两处判据必然漂移）。
 *
 * ★ 为什么还要一条 `:not(Literal)`（非字面量路径）：
 *   `import(someVar)` 的路径在 lint 期不可知，门禁**看不见**它 —— 那正是"绕过"的另一种写法。
 *   宁可在这里报"路径必须是字面量"，也不许留一个静默的口子。当前六个分层目录里
 *   动态 import 实测 **0 处**，所以这条不会造成既有代码变红。
 *
 * @param {string[]} banned 该层禁止的跨层相对路径 glob（与静态规则同一份）
 * @param {string} message 该层的"为什么"
 */
const dynamicImportRules = (banned, message) => {
  const dirs = [...dirNamesOf(banned), ...dirNamesOf(LEGACY_DIRS)];
  // 生成 `^\.\./(dao|logic|…)(/|$)`：命中 `../dao/x.js` 与 `../dao`，不误伤 `../dao_helpers.js`
  const re = `^\\.\\.\\/(${dirs.map(escapeRe).join('|')})(\\/|$)`;
  return [
    {
      selector: `ImportExpression > Literal[value=/${re}/]`,
      message: `${message}（动态 import 也算 import：分层门禁对 static 与 \`import()\` 一视同仁）`,
    },
    {
      selector: 'ImportExpression > :not(Literal)',
      message: `${message}（动态 import 的路径必须是字符串字面量 —— 变量/模板串的路径在 lint 期不可见，`
        + '等于给分层开了一个看不见的口子）',
    },
  ];
};

/**
 * 生成一层的依赖方向规则。
 * @param {string[]} files ESLint files 匹配
 * @param {string[]} banned 该层明确禁止的跨层相对路径 glob
 * @param {string} message 该层的"为什么"
 */
const layerRule = (files, banned, message) => ({
  files,
  rules: {
    'no-restricted-imports': [
      'error',
      {
        patterns: [
          ...banned.map((group) => ({ group: [group], message })),
          ...LEGACY_DIRS.map((group) => ({ group: [group], message: LEGACY_MSG })),
        ],
      },
    ],
    // F2：同上一条的判据，但管的是 `import()`（no-restricted-imports 不覆盖 ImportExpression）
    'no-restricted-syntax': ['error', ...dynamicImportRules(banned, message)],
  },
});

/** @type {import('eslint').Linter.Config[]} */
export default [
  // First, import the recommended configuration
  pluginJs.configs.recommended,

  // Then override or customize specific rules
  {
    plugins: {
      "no-floating-promise": noFloatingPromise,
    },
    languageOptions: {
      // ★ 2026-11-05（T03 / 报告第 11 条）：globals.browser → globals.node。
      //   这个仓库跑在 Node 里（mineflayer / fs / socket），浏览器全局一个都不用。
      //   用 browser 的后果是：no-undef 57 条里 51 条是误报（process / __dirname 之类被判未定义），
      //   真问题被埋在噪音里。
      //
      // ★ 2026-11-05（T04 / 队长裁决 5）：显式声明 SES 的 `Compartment`。
      //   `src/agent/library/lockdown.js:25` 用了 `Compartment`，它不是本项目代码里的符号，
      //   也不是 Node 内置全局 —— 是 **ses/lockdown 在运行时注入**的全局（SES 的 compartment 机制）。
      //   不声明的话它会一直挂在 no-undef 里，让「no-undef 剩余数 = 纯真问题」这个指标失真
      //   （T90 要用 `no-undef = 0` 判定，混进一条假阳性就永远归不了零）。
      globals: {
        ...globals.node,
        Compartment: "readonly",   // 由 ses lockdown 在运行时提供，只读
      },
      // ecmaVersion 2021 解析不了较新的语法（class field 等），直接造成 src/models/
      // 20 条 "Parsing error" —— 解析失败 = 那个文件根本没被 lint 过。
      // "latest" 让 eslint 用自带解析器的最新语法，不再手工追版本。
      ecmaVersion: "latest",
      sourceType: "module",
    },
    rules: {
      "no-undef": "error",              // Disallow the use of undeclared variables or functions.
      "semi": ["error", "always"],      // Require the use of semicolons at the end of statements.
      "curly": "off",                   // Do not enforce the use of curly braces around blocks of code.
      "no-unused-vars": "off",          // Disable warnings for unused variables.
      "no-unreachable": "off",          // Disable warnings for unreachable code.
      "require-await": "error",         // Disallow async functions which have no await expression
      "no-floating-promise/no-floating-promise": "error", // Disallow Promises without error handling or awaiting
    },
  },

  // ── 分层依赖方向（见本文件顶部大段注释 + ADR-0002）────────────────────────
  // ★ 允许的"同层相对导入"（`./board.js`、`./registry.js`）不会被这些 pattern 命中：
  //   它们只禁 `../<别的层>/**`。层内拆分文件是自由的，跨层才是要管的。
  layerRule(
    ['src/controller/**/*.js'],
    ['../dao/**', '../logic/**', '../controller/**'],
    'controller 只做协议适配：只能用 api/（契约）、service/（能力）、model/（数据结构）。'
    + '不许直接 import dao/（SQL 归 dao，经 logic 走）或 logic/（业务实现）。见 ADR-0002。'
  ),
  layerRule(
    ['src/service/**/*.js'],
    ['../dao/**', '../logic/**', '../controller/**'],
    'service 是接口层：只能用 model/、api/（同层拆分自由）。'
    + '不许 import dao/（否则 service 绑死存储）或 logic/（否则接口层反向依赖实现，双形态失效）。见 ADR-0002。'
  ),
  layerRule(
    ['src/logic/**/*.js'],
    ['../controller/**'],
    'logic 是业务实现：可用 dao/、model/、service/（用于注册）。'
    + '不许 import controller/（那是"协议"反向依赖"业务"，会让业务被某个通道绑死）。见 ADR-0002。'
  ),
  layerRule(
    ['src/dao/**/*.js'],
    ['../api/**', '../service/**', '../logic/**', '../controller/**'],
    'dao 是 SQL 唯一出口：只能用 model/（列名/行结构）。'
    + '不许 import service/logic/controller/api —— DAO 不知道"谁在问"，也不该知道业务规则。见 ADR-0002。'
  ),
  layerRule(
    ['src/api/**/*.js'],
    ['../service/**', '../logic/**', '../dao/**', '../controller/**'],
    'api 是契约层：只能用 model/。契约必须能被任何通道复用，'
    + '一旦 import 了 service/logic/dao，契约就绑死在某个实现上。见 ADR-0002。'
  ),
  layerRule(
    ['src/model/**/*.js'],
    ['../api/**', '../service/**', '../logic/**', '../dao/**', '../controller/**'],
    'model 是叶子层（表结构/传输结构/错误类型）：不许 import 任何其它层，也不许有副作用。'
    + '它被所有层依赖，一旦它反过来依赖谁，就会形成环。见 ADR-0002。'
  ),
];

