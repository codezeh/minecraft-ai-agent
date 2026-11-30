/**
 * 离线单测的公共小工具：esbuild 打包"真实 TS 源码" + 变异体（回退到修复前）。
 *
 * ★ 为什么每个断言都要能"变红"：
 *   这些回归的价值不在于"跑过"，而在于**有人把修复改回旧行为时它必须红**。
 *   所以每个脚本都会打包两份：
 *     · real     —— 仓库里的真实源码（断言必须全绿）；
 *     · mutant-* —— 把源码里带标记的那一段换回旧行为（指定断言必须变红）。
 *   `stripBlock` 认的标记形如 `// R8-P2-8-COPY-BEGIN` … `// R8-P2-8-COPY-END`，
 *   变异时整段被替换成一行注释，源码其余部分（含调用点）保持真实。
 *
 * 说明：不引入任何新依赖 —— esbuild 是 vite 自带的（web/node_modules/esbuild）。
 */
import { build } from 'esbuild'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** web/ 目录（本文件在 web/scripts/lib/ 下）。 */
export const WEB_ROOT = path.resolve(import.meta.dirname, '../..')
/** 仓库根（mindserver.js 等在后端目录里，源码契约断言要用）。 */
export const REPO_ROOT = path.resolve(WEB_ROOT, '..')

/** 一次测试进程共用的临时目录。 */
export const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'r8-p2-'))

// 每个测试进程退出时清掉自己的系统临时目录（esbuild 产物与 stub）。
process.once('exit', () => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* Windows 上偶发占用时留给系统清理 */ }
})

/**
 * 删掉标记段（BEGIN…END 之间的行，含标记行本身）。
 * 找不到标记直接抛错 —— 否则"变异体没生效"会被误读成"断言确实绿"。
 */
export function stripBlock(src, label) {
  const lines = src.split(/\r?\n/)
  const out = []
  let skip = false
  let hits = 0
  for (const line of lines) {
    if (line.includes(`${label}-BEGIN`)) {
      skip = true
      hits += 1
      out.push(`  // [变异体] ${label} 已删除（回到修复前的行为）`)
      continue
    }
    if (line.includes(`${label}-END`)) { skip = false; continue }
    if (!skip) out.push(line)
  }
  if (!hits) throw new Error(`变异体标记没找到：${label}（源码标记被改名了？）`)
  return out.join('\n')
}

/** 去掉注释后的源码（反例断言必须用它：修复说明里常引用旧代码）。 */
export function stripComments(src) {
  return src
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/^\s*\*.*$/gm, '')
}

/**
 * 打包一份模块并 import 它。
 *
 * @param {object} opts
 * @param {string} opts.entry    源码路径（相对 web/）
 * @param {string} opts.tag      变体名（产物文件名）
 * @param {string[]} [opts.stripLabels] 要删掉的变异标记（空 = 真实源码）
 * @param {Record<string,string>} [opts.stubs] 正则 → 假模块源码（模块替换）
 * @param {(src:string, args:{path:string}) => string} [opts.transform] 额外的源码改写
 */
export async function loadVariant({ entry, tag, stripLabels = [], stubs = {}, transform }) {
  const entryPath = path.resolve(WEB_ROOT, entry)
  const stubFiles = new Map()
  for (const [filter, code] of Object.entries(stubs)) {
    const p = path.join(tmpRoot, `stub-${tag}-${stubFiles.size}.mjs`)
    fs.writeFileSync(p, code, 'utf8')
    stubFiles.set(filter, p)
  }
  const built = await build({
    entryPoints: [entryPath],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    logLevel: 'silent',
    define: {
      'process.env.NODE_ENV': '"development"',
      'import.meta.env.DEV': 'true',
      'import.meta.env.PROD': 'false',
    },
    plugins: [{
      name: 'r8-p2-fixture',
      setup(b) {
        for (const [filter, stubPath] of stubFiles) {
          b.onResolve({ filter: new RegExp(filter) }, () => ({ path: stubPath }))
        }
        b.onLoad({ filter: /\.[mc]?ts$/ }, (args) => {
          let src = fs.readFileSync(args.path, 'utf8')
          for (const label of stripLabels) src = stripBlock(src, label)
          if (transform) src = transform(src, args)
          return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
        })
        // 假模块文件放在系统临时目录里，默认无从解析 `vue` 等依赖 ——
        // 把它们的 resolveDir 指到 web/，让 esbuild 走 web/node_modules 正常打包。
        b.onLoad({ filter: /stub-[^\\/]+\.mjs$/ }, (args) => ({
          contents: fs.readFileSync(args.path, 'utf8'),
          loader: 'js',
          resolveDir: WEB_ROOT,
        }))
      },
    }],
  })
  const out = path.join(tmpRoot, `${tag}.mjs`)
  fs.writeFileSync(out, built.outputFiles[0].text, 'utf8')
  return import(pathToFileURL(out).href)
}

/** PASS/FAIL 记账器：结果按断言名收集，供"真实必须绿 / 变异体必须红"裁决。 */
export function createReporter() {
  const state = { pass: 0, fail: 0, results: new Map() }
  /** 只有"应该全绿"的变体（真实源码 / 源码契约）计入进程失败；变异体的红是证据，不是失败。 */
  const strictTags = new Set()
  const check = (tag, name, cond, detail = '') => {
    const ok = !!cond
    state.results.set(`${tag}::${name}`, ok)
    const strict = strictTags.has(tag)
    if (ok) {
      state.pass += 1
      console.log(`PASS [${tag}] ${name}${detail ? '  ' + detail : ''}`)
    } else if (strict) {
      state.fail += 1
      console.log(`FAIL [${tag}] ${name}${detail ? '  ' + detail : ''}`)
    } else {
      // 变异体变红是预期结果，只记录不定罪（裁决在 requireRed）
      console.log(`MUT  [${tag}] ${name}${detail ? '  ' + detail : ''}`)
    }
    return ok
  }
  /** 真实源码：所有断言必须为真（只汇总，逐条已由 check 打印）。 */
  const requireAll = (tag) => {
    let n = 0
    for (const [key, ok] of state.results) {
      if (!key.startsWith(`${tag}::`)) continue
      n += 1
      if (ok) state.pass += 1
      else { state.fail += 1; console.log(`FAIL [verdict] 真实源码断言未通过：${key.replace(`${tag}::`, '')}`) }
    }
    if (!n) { state.fail += 1; console.log(`FAIL [verdict] 变体 ${tag} 一条断言都没跑`) }
  }
  /** 变异体：指定断言必须为假（= 这条断言能抓住回退）。 */
  const requireRed = (tag, names) => {
    for (const name of names) {
      const key = `${tag}::${name}`
      if (state.results.get(key) === false) { state.pass += 1; console.log(`PASS [verdict] 变异体如预期变红：${name}`) }
      else if (!state.results.has(key)) { state.fail += 1; console.log(`FAIL [verdict] 变异体缺少断言：${key}`) }
      else { state.fail += 1; console.log(`FAIL [verdict] 变异体**没有**变红（断言抓不住回退）：${name}`) }
    }
  }
  /** 变异体：指定断言必须仍为真（证明断言是逐条有效的，不是一删全红）。 */
  const requireGreen = (tag, names) => {
    for (const name of names) {
      const key = `${tag}::${name}`
      if (state.results.get(key) === true) { state.pass += 1; console.log(`PASS [verdict] 变异体仍绿（逐条有效）：${name}`) }
      else { state.fail += 1; console.log(`FAIL [verdict] 变异体把无关断言也弄红了：${name}`) }
    }
  }
  const done = (title) => {
    console.log(`\n${title}: ${state.pass} passed, ${state.fail} failed`)
    process.exitCode = state.fail ? 1 : 0
    return state.fail === 0
  }
  /** 声明哪些变体是"必须全绿"的（其余按变异体处理）。 */
  const setStrict = (tags) => { for (const t of tags) strictTags.add(t) }
  return { check, requireAll, requireRed, requireGreen, done, setStrict, state }
}
