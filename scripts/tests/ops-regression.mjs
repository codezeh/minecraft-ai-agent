#!/usr/bin/env node
/**
 * OPS-001 / OPS-002 离线回归（2026-11-06 深度检查）。
 *
 * OPS-001 [P1] 一键启动最后一步构造了错误 URL
 *   缺陷：`$panelUrl = "$panel?token=$tok"`。PowerShell 把 `?` 算进变量名 ⇒
 *         实际展开成 `=DUMMY_ONLY`，浏览器被叫去打开一个相对地址，进不了控制台
 *         （服务其实已经起来了）。修复：`"${panel}?token=$tok"`。
 *   本测**真的让 PowerShell 执行那行字符串**（从脚本里抽出来跑），不信注释。
 *
 * OPS-002 [P1] RCON 关服失败仍关闭管理端并报告完成
 *   缺陷：server-stop 的 ack 失败时也往下走 → shutdown 管理端 → exit 0 + "完成。"，
 *         而 Minecraft 还在后台跑，用户接着强关窗口就丢存档。
 *   修复：失败 ⇒ 保留管理端 + 退出码 4；成功 ⇒ 必须确认端口已关闭才算完。
 *   本测断言 `web/scripts/stop-policy.mjs` 的三态决策，并核对 stop-all.mjs 真的按它分支。
 *
 * 用法：node scripts/tests/ops-regression.mjs
 * 输出：PASS/FAIL 逐条，全过退出码 0。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
let pass = 0, fail = 0
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`PASS ${name} ${detail}`) }
  else { fail++; console.log(`FAIL ${name} ${detail}`) }
}

const readSrc = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

// ════════════════════════════════════════════════════════════
// OPS-001：PowerShell 里真实求值
// ════════════════════════════════════════════════════════════
const startSrc = readSrc('scripts/start-panel.ps1')

// 抽出脚本里给 $panelUrl 赋值的那一行（不含注释），原样交给 PowerShell 求值。
const assignLine = startSrc
  .split(/\r?\n/)
  .find(l => /^\s*\$panelUrl\s*=/.test(l) && !/^\s*#/.test(l))

check('OPS-001 找到 $panelUrl 赋值行', Boolean(assignLine), `→ ${assignLine}`)
check('OPS-001 赋值行用 ${panel} 划定变量边界（不再是裸 $panel?）',
  /\$\{panel\}/.test(assignLine || ''), `→ ${assignLine}`)
check('OPS-001 脚本里不再有裸 `$panel?token` 写法',
  !/\$panel\?token/.test(startSrc.replace(/^\s*#.*$/gm, '')))

if (assignLine) {
  // 用真 PowerShell 跑这一行，模拟三种 token，断言 URL 结构正确。
  const probe = `
$panel = 'http://127.0.0.1:8080/'
$tok = 'TOK123'
${assignLine.trim()}
Write-Output $panelUrl
`
  const r = spawnSync('powershell', ['-NoProfile', '-Command', probe], { encoding: 'utf8' })
  const out = (r.stdout || '').trim()
  check('OPS-001 PowerShell 求值成功', r.status === 0, `→ status=${r.status} stderr=${(r.stderr || '').slice(0, 200)}`)
  check('OPS-001 求值结果带完整 host（不是 /?token= 相对地址）',
    /^http:\/\/127\.0\.0\.1:8080\/\?token=TOK123$/.test(out), `→ "${out}"`)
  check('OPS-001 求值结果不是报告里的 bug 形态（=TOK123）', out !== '=TOK123', `→ "${out}"`)

  // 再钉一次"当时的 bug 形态"，证明这条测试真的能抓到它
  const bugProbe = `
$panel = 'http://127.0.0.1:8080/'
$tok = 'TOK123'
$batchBug = "$panel?token=$tok"
Write-Output $batchBug
`
  const rb = spawnSync('powershell', ['-NoProfile', '-Command', bugProbe], { encoding: 'utf8' })
  check('OPS-001 旧写法确实产出坏的 URL（说明这条断言有效）',
    (rb.stdout || '').trim() === '=TOK123', `→ "${(rb.stdout || '').trim()}"`)
}

// ════════════════════════════════════════════════════════════
// OPS-002：决策三态
// ════════════════════════════════════════════════════════════
const policy = await import(pathToFileURL(path.join(ROOT, 'web/scripts/stop-policy.mjs')).href)
const { decideAfterStop, decideAfterExitWait, STOP_EXIT } = policy

check('OPS-002 有独立的"关服失败"退出码（不是 0）',
  STOP_EXIT.STOP_FAILED === 4 && STOP_EXIT.OK === 0, `→ ${JSON.stringify(STOP_EXIT)}`)

const okRes = decideAfterStop({ ok: true, response: 'stop' })
check('OPS-002 ok=true → proceed', okRes.action === 'proceed')

const notRunning = decideAfterStop({ ok: false, reason: 'not_running' })
check('OPS-002 not_running → proceed（本来就没跑，跳过是对的）', notRunning.action === 'proceed')

for (const reason of ['rcon_failed', 'rcon_disabled', '超时（mindserver 可能没开）', '空响应', 'unknown']) {
  const d = decideAfterStop({ ok: false, reason, hint: 'hint' })
  check(`OPS-002 ${reason} → fail（不许继续关管理端）`, d.action === 'fail', `→ ${JSON.stringify(d)}`)
}
// 报告复现值：rcon_failed 必须 fail
check('OPS-002 报告复现：rcon_failed 判为失败',
  decideAfterStop({ ok: false, reason: 'rcon_failed', hint: 'ECONNREFUSED' }).action === 'fail')
// 空/undefined 响应也要 fail，不能当成功
check('OPS-002 null 响应 → fail', decideAfterStop(null).action === 'fail')
check('OPS-002 undefined 响应 → fail', decideAfterStop(undefined).action === 'fail')

// 事后确认：指令发了但服务器没退出 → 也算失败
check('OPS-002 端口仍开着（没退出）→ fail', decideAfterExitWait(false).action === 'fail')
check('OPS-002 端口已关（真退出）→ proceed', decideAfterExitWait(true).action === 'proceed')

// ════════════════════════════════════════════════════════════
// OPS-002：接线断言（脚本必须真的按决策分支，不能"算了不用"）
// ════════════════════════════════════════════════════════════
const stopAll = readSrc('web/scripts/stop-all.mjs')
check('OPS-002 stop-all 引入决策模块', /from '\.\/stop-policy\.mjs'/.test(stopAll))
check('OPS-002 stop-all 用 decideAfterStop', /decideAfterStop\(/.test(stopAll))
check('OPS-002 stop-all 用 decideAfterExitWait', /decideAfterExitWait\(/.test(stopAll))
check('OPS-002 stop-all 失败时非零退出', /process\.exit\(STOP_EXIT\.STOP_FAILED\)/.test(stopAll))
check('OPS-002 stop-all 在失败分支里不 emit shutdown',
  // failStop 里必须没有 shutdown；shutdown 只能在正常路径之后
  !/function failStop[\s\S]{0,600}?emit\('shutdown'\)/.test(stopAll))
check('OPS-002 stop-all 有端口探测（确认真的退出）', /isPortOpen\(/.test(stopAll) && /waitServerExit\(/.test(stopAll))
check('OPS-002 旧文案"跳过：rcon_failed 后照样完成"已消失',
  !/console\.log\('   跳过：' \+ \(r\?\.reason/.test(stopAll))

// stop-panel.ps1 必须解释退出码 4
const stopPanel = readSrc('scripts/stop-panel.ps1')
check('OPS-002 stop-panel.ps1 处理退出码 4', /\$stopCode -eq 4/.test(stopPanel))
check('OPS-002 stop-panel.ps1 明确"管理端仍在运行"', /管理端\*\*仍在运行\*\*/.test(stopPanel))

// ════════════════════════════════════════════════════════════
// R6 #44 / #56：start-panel 的"假成功"分支 —— 行为断言（不是正则）
// ════════════════════════════════════════════════════════════
// 判据实现已搬到 scripts/lib/panel_guard.ps1；这里 dot-source 它、喂**假事实**、断言判据。
// 只要有人把"构建失败仍当成功""端口有监听就算本项目""bot 超时算成功"改回来，这里就红。
const guardProbe = `
param([string]$Lib)
. $Lib
$r = [ordered]@{}
$b1 = Resolve-BuildOutcome -ExitCode 1 -HasDist $true -DistPath 'web/dist'
$r.buildFailAction = $b1.Action
$r.buildFailExit = $b1.ExitCode
$r.buildOk = (Resolve-BuildOutcome -ExitCode 0 -HasDist $false).Action
$r.mcForeign = Resolve-McPortState -Listening $true -OurJavaPresent $false
$r.mcOurs = Resolve-McPortState -Listening $true -OurJavaPresent $true
$r.mcFree = Resolve-McPortState -Listening $false -OurJavaPresent $false
$r.panelForeign = Resolve-PanelPortState -Listening $true -Probe ([pscustomobject]@{Status=200; Body='<h1>nginx</h1>'})
$r.panelOurs = Resolve-PanelPortState -Listening $true -Probe ([pscustomobject]@{Status=401; Body='unauthorized: x'})
$r.panelFree = Resolve-PanelPortState -Listening $false
$r.spawnFailOk = (Resolve-BotSpawnOutcome -Spawned $false).Ok
$r.spawnFailExit = (Resolve-BotSpawnOutcome -Spawned $false).ExitCode
$log = Join-Path $env:TEMP ((New-Guid).ToString('N') + '.log')
Set-Content -LiteralPath $log -Value 'nothing yet' -Encoding ASCII
$r.botTimeoutIsSuccess = ((Wait-BotSpawned -Seconds 1 -LogFile $log) -eq $true)
Remove-Item -LiteralPath $log -Force
$r | ConvertTo-Json -Compress
`
const guardTmp = path.join(os.tmpdir(), `guard-${process.pid}-${Date.now()}.ps1`)
fs.writeFileSync(guardTmp, guardProbe, 'utf8')
const gres = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', guardTmp,
  path.join(ROOT, 'scripts/lib/panel_guard.ps1')], { encoding: 'utf8', cwd: ROOT })
fs.rmSync(guardTmp, { force: true })
const rawOut = (gres.stdout || '').trim().split(/\r?\n/).pop() || ''
let G = null
try { G = JSON.parse(rawOut) } catch { /* 下面逐条 FAIL 会说明 */ }
check('R6#44 判据库能被真 PowerShell 加载', G !== null, `→ status=${gres.status} out=${rawOut.slice(0, 160)}${(gres.stderr || '').slice(0, 200)}`)
if (G) {
  check('R6#44 构建失败+旧 dist 仍在 ⇒ abort（不许"沿用旧 dist 报成功"）', G.buildFailAction === 'abort', `→ ${G.buildFailAction}`)
  check('R6#44 构建失败 ⇒ 退出码 1', G.buildFailExit === 1, `→ ${G.buildFailExit}`)
  check('R6#44 构建成功 ⇒ ok', G.buildOk === 'ok', `→ ${G.buildOk}`)
  check('R6#44 25565 有监听但非本项目 java ⇒ foreign（不许当"已运行"）', G.mcForeign === 'foreign', `→ ${G.mcForeign}`)
  check('R6#44 25565 是本项目 java ⇒ ours', G.mcOurs === 'ours', `→ ${G.mcOurs}`)
  check('R6#44 25565 无人监听 ⇒ free', G.mcFree === 'free', `→ ${G.mcFree}`)
  check('R6#44 8080 被陌生服务占用 ⇒ foreign', G.panelForeign === 'foreign', `→ ${G.panelForeign}`)
  check('R6#44 8080 应答本项目握手门 ⇒ ours', G.panelOurs === 'ours', `→ ${G.panelOurs}`)
  check('R6#44 8080 无人监听 ⇒ free', G.panelFree === 'free', `→ ${G.panelFree}`)
  check('R6#44 bot 没进游戏 ⇒ 失败（Ok=false）', G.spawnFailOk === false, `→ ${G.spawnFailOk}`)
  check('R6#44 bot 没进游戏 ⇒ 退出码 1', G.spawnFailExit === 1, `→ ${G.spawnFailExit}`)
  check('R6#44 等超时 **不再**返回成功（这条就是原缺陷本身）', G.botTimeoutIsSuccess === false, `→ ${G.botTimeoutIsSuccess}`)
}

// 接线：start-panel 必须真的用这些判据，而不是只在库里放着
check('R6#44 start-panel 引入判据库', /lib[\\/]panel_guard\.ps1/.test(startSrc))
for (const fn of ['Resolve-BuildOutcome', 'Resolve-McPortState', 'Resolve-PanelPortState', 'Wait-BotSpawned', 'Get-DistDrift']) {
  check(`R6#44 start-panel 用到 ${fn}`, new RegExp(String.raw`${fn}\b`).test(startSrc))
}
check('R6#44 旧文案"已在运行（25565 已监听），跳过"已消失', !/已在运行（25565 已监听）/.test(startSrc))
check('R6#44 旧文案"已在运行（8080 已监听），跳过"已消失', !/已在运行（8080 已监听）/.test(startSrc))
check('R6#44 旧文案"构建失败，沿用上一次的 dist"已消失', !/构建失败，沿用上一次的 dist/.test(startSrc))

// ════════════════════════════════════════════════════════════
// R6 #50 / #56：MANIFEST 单一写者 —— 行为断言（真跑同步工具）
// ════════════════════════════════════════════════════════════
// 用夹具目录跑真身：同步工具**不许**改写/删除 MANIFEST.json，否则 release.ps1 的
// source.hash/artifact.hash/generatedAt 会被一条"合规"的同步命令静默抹掉。
{
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'webdist-'))
  const src = path.join(fx, 'dist')
  const dest = path.join(fx, 'web-dist')
  fs.mkdirSync(path.join(src, 'assets'), { recursive: true })
  fs.mkdirSync(dest, { recursive: true })
  fs.writeFileSync(path.join(src, 'index.html'), '<div id="app"></div>')
  fs.writeFileSync(path.join(src, 'assets/app.js'), 'console.log(1)')
  const stamp = {
    schemaVersion: 2,
    generatedFrom: 'web/dist (Vue3 + Vite console)',
    generatedAt: '2026-11-11T00:00:00Z',
    source: { root: 'web/', files: 29, hash: 'sha256:AAAA', inputs: ['src'] },
    artifact: { files: 2, hash: 'sha256:BBBB' },
    entryAssets: ['assets/app.js'],
    note: 'x',
    files: { 'index.html': 'deadbeef' },
  }
  fs.writeFileSync(path.join(dest, 'MANIFEST.json'), JSON.stringify(stamp, null, 2) + '\n')
  fs.writeFileSync(path.join(dest, 'README.md'), '# keep me\n')

  const r = spawnSync('node', [path.join(ROOT, 'mindcraft/tools/sync_web_dist.mjs')], {
    encoding: 'utf8',
    env: { ...process.env, SYNC_WEB_DIST_SRC: src, SYNC_WEB_DIST_DEST: dest },
  })
  check('R6#50 夹具同步执行成功', r.status === 0, `→ status=${r.status} ${(r.stderr || '').slice(0, 200)}`)

  const manifestPath = path.join(dest, 'MANIFEST.json')
  check('R6#50 同步后 MANIFEST.json 仍在', fs.existsSync(manifestPath))
  if (fs.existsSync(manifestPath)) {
    let after = null
    try { after = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) } catch { }
    check('R6#50 同步后可解析', after !== null)
    check('R6#50 发布元数据 source.hash 未被抹掉（原缺陷就是这个）',
      after && after.source && after.source.hash === 'sha256:AAAA', `→ ${after && after.source && after.source.hash}`)
    check('R6#50 artifact.hash 未被抹掉', after && after.artifact && after.artifact.hash === 'sha256:BBBB')
    check('R6#50 generatedAt 未被重写', after && after.generatedAt === '2026-11-11T00:00:00Z', `→ ${after && after.generatedAt}`)
    check('R6#50 entryAssets 未被抹掉', after && Array.isArray(after.entryAssets) && after.entryAssets.length === 1)
  }
  check('R6#50 README.md 仍被保留', fs.existsSync(path.join(dest, 'README.md')))
  check('R6#50 产物文件真的被同步了（index.html）', fs.existsSync(path.join(dest, 'index.html')))
  check('R6#50 产物文件真的被同步了（assets/app.js）', fs.existsSync(path.join(dest, 'assets/app.js')))
  fs.rmSync(fx, { recursive: true, force: true })
}

// release.ps1 必须按磁盘重算 files（另一个写者退场后，它是唯一来源）
const releaseSrc = readSrc('scripts/release.ps1')
check('R6#50 release.ps1 的 files 表按磁盘重算', /for \(const rel of walk\(distDir\)\)/.test(releaseSrc))

// ════════════════════════════════════════════════════════════
// R6 #51：跳过 ≠ 成功（退出码分离）
// ════════════════════════════════════════════════════════════
const backupSrc = readSrc('scripts/backup-world.ps1')
const cfgSrc = readSrc('scripts/lib/backup_config.ps1')
check('R6#51 -FromConfig+enabled=false 用独立退出码 4（不是 0）', /enabled=false（exit 4/.test(backupSrc))
check('R6#51 enabled=false 分支不再 exit 0', !/本次不备份'[\s\S]{0,120}?exit 0/.test(backupSrc))
check('R6#51 上层把 exit 4 记成 SKIP 而不是 OK', /\$code -eq 4/.test(cfgSrc) && /enabled=false/.test(cfgSrc))

// ════════════════════════════════════════════════════════════
// R6 #48 / #54 / #55 / #52：接线断言（行为面在 ops.md 里给证据）
// ════════════════════════════════════════════════════════════
const denySrc = readSrc('scripts/deny-rcon-25575-in.ps1')
check('R6#48 deny-rcon 有只读 -Verify 自检', /\[switch\]\$Verify/.test(denySrc) && /Get-RconRuleState/.test(denySrc))
check('R6#48 start-panel 前置检查以 -Verify 调 deny-rcon 自检',
  /deny-rcon-25575-in\.ps1'/.test(startSrc) && /rconDenyScript -Verify/.test(startSrc))
check('R6#48 收紧RCON.bat 透传子进程真实退出码', /-Wait -PassThru/.test(readSrc('收紧RCON.bat')) && /exit %RC%/.test(readSrc('收紧RCON.bat')))

const taskSrc = readSrc('scripts/install-backup-task.ps1')
check('R6#54 注册后有冒烟执行（Start-ScheduledTask）', /Start-ScheduledTask/.test(taskSrc))
check('R6#54 冒烟读 LastTaskResult', /LastTaskResult/.test(taskSrc))
check('R6#54 提供 S4U 登录类型', /S4U/.test(taskSrc))

const hardenSrc = readSrc('scripts/harden-credentials-acl.ps1')
check('R6#55 ACL 覆盖人设文件', /profiles\\\*\.json/.test(hardenSrc))
check('R6#55 ACL 覆盖 vault 与 config', /vault\\\*/.test(hardenSrc) && /config\\\*\.json/.test(hardenSrc))
// ★ r12（2026-11-16，用户决策）：契约**反向**变更 —— 启动路径不再引用 ACL 体检脚本。
//   这不是"让测试变绿"，是"决策变了，契约跟着变"：start-panel 是每天点一下的地方，
//   不该承担机器安全基线；ACL 体检脚本降级为可选人工工具（见 docs/audit-r11/fix-acl.md）。
check('r12 start-panel 不再引用 ACL 体检脚本（启动路径零门禁）',
  !/harden-credentials-acl\.ps1/.test(startSrc))

const e2eSrc = readSrc('scripts/e2e.ps1')
check('R6#53 e2e 预检三个端口', /\$MC_PORT, \$RCON_PORT, \$MS_PORT/.test(e2eSrc))
check('R6#53 e2e 断言 JDK 主版本 >= 21', /-lt 21/.test(e2eSrc))
check('R6#53 e2e 先摘 junction 再删目录', /Remove-RunDirSafe/.test(e2eSrc) && /ReparsePoint/.test(e2eSrc))

const composeSrc = readSrc('mindcraft/docker-compose.yml')
check('R6#52 viaproxy 端口只绑回环', /"127\.0\.0\.1:25568:25568"/.test(composeSrc))
const dockerfileSrc = readSrc('mindcraft/Dockerfile')
check('R6#52 镜像 CMD 直接 exec node（PID 1 能收到 SIGTERM）', /CMD \["node", "main\.js"\]/.test(dockerfileSrc))
check('R6#52 镜像非 root 运行', /^USER node$/m.test(dockerfileSrc))

// ════════════════════════════════════════════════════════════
// R6 #50 复核补强 / #56：release.ps1 的 verify 助手**不是同义反复**
// ════════════════════════════════════════════════════════════
// 从 release.ps1 里抽出那个临时助手（= 生产实现，不另写一份），喂夹具目录跑三种状态：
//   ① 干净       → 8/8 全 PASS
//   ② 源码漂移   → "产物与源码不一致"
//   ③ 产物被改   → "产物内容与清单不一致"（逐文件那条必须自己拦，不能只靠 artifact.hash）
{
  const relSrc = fs.readFileSync(path.join(ROOT, 'scripts/release.ps1'), 'utf8')
  const open = relSrc.indexOf("$metaScript = @'")
  const close = relSrc.indexOf("\n'@", open)
  check('R6#50 能从 release.ps1 抽出 verify 助手', open > 0 && close > open)
  const helper = relSrc.slice(relSrc.indexOf('\n', open) + 1, close)

  const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'relverify-'))
  const dist = path.join(fx, 'web-dist')
  const web = path.join(fx, 'web')
  fs.mkdirSync(path.join(dist, 'assets'), { recursive: true })
  fs.mkdirSync(path.join(web, 'src'), { recursive: true })
  fs.writeFileSync(path.join(web, 'index.html'), '<div id="app"><script src="/console/assets/a.js"></script></div>')
  fs.writeFileSync(path.join(web, 'src/main.ts'), 'export const v = 1\n')
  for (const need of ['vite.config.ts', 'tsconfig.json', 'package.json', 'package-lock.json']) {
    fs.writeFileSync(path.join(web, need), '{}')
  }
  fs.writeFileSync(path.join(dist, 'index.html'), '<div id="app"><script src="/console/assets/a.js"></script></div>')
  fs.writeFileSync(path.join(dist, 'assets/a.js'), 'console.log(1)')
  fs.writeFileSync(path.join(dist, 'MANIFEST.json'), '{}')
  fs.writeFileSync(path.join(dist, 'README.md'), '# x\n')
  const helperPath = path.join(fx, 'helper.mjs')
  fs.writeFileSync(helperPath, helper, 'utf8')
  const run = (mode) => spawnSync('node', [helperPath, mode, path.join(dist, 'MANIFEST.json'), web], { encoding: 'utf8' })

  const stamp = run('stamp')
  check('R6#50 夹具 stamp 成功', stamp.status === 0, `→ ${(stamp.stderr || '').slice(0, 200)}`)
  const clean = run('verify')
  check('R6#50 夹具干净时 verify 通过（否则下面的"能红"没有意义）', clean.status === 0, `→ ${(clean.stderr || '').slice(0, 200)}`)

  // ② 源码漂移
  fs.appendFileSync(path.join(web, 'src/main.ts'), 'export const v = 2\n')
  const drift = run('verify')
  check('R6#50 源码漂移 ⇒ verify 红（不是永远绿）', drift.status === 1, `→ status=${drift.status}`)
  check('R6#50 红的理由是"产物与源码不一致"', /产物与源码不一致/.test(drift.stderr || drift.stdout || ''))
  fs.writeFileSync(path.join(web, 'src/main.ts'), 'export const v = 1\n')

  // ③ 产物被改：逐文件比对必须自己拦住（不能只靠 artifact.hash）
  fs.appendFileSync(path.join(dist, 'assets/a.js'), '/*tamper*/')
  const tamper = run('verify')
  check('R6#50 产物被改 ⇒ verify 红', tamper.status === 1, `→ status=${tamper.status}`)
  check('R6#50 逐文件比对自己就拦住（不是同义反复）',
    /产物内容与清单不一致/.test(tamper.stderr || tamper.stdout || ''),
    `→ ${((tamper.stderr || tamper.stdout || '').split('\n').filter((l) => /FAIL/.test(l))[0] || '').slice(0, 120)}`)
  fs.rmSync(fx, { recursive: true, force: true })
}

// ════════════════════════════════════════════════════════════
// P1-3：compose 重复 environment 键 ⇒ 发布门禁用 node 解析断言（不依赖 docker CLI）
// ════════════════════════════════════════════════════════════
{
  const composeFile = path.join(ROOT, 'mindcraft/docker-compose.yml')
  const gate = path.join(ROOT, 'scripts/compose-gate.mjs')
  const composeSrc = readSrc('mindcraft/docker-compose.yml')

  check('P1-3 compose 门禁脚本存在', fs.existsSync(gate), `→ ${gate}`)

  // ★ 2026-11-15 t15：口径从「整个文件数 environment 行」改成「**按 service** 数」。
  //   原检查（`(composeSrc.match(/^\s{4}environment:/gm) || []).length === 1`）与它自己的
  //   标题（"同级 environment"）都不区分 service，而 compose 的 environment 本就是每个
  //   service 一份：viaproxy 为自己的 HOME/JAVA_TOOL_OPTIONS 加一份合法 environment，
  //   就被这条判成"2 次 ⇒ 红"。门禁口径过严，不是 compose 写错。
  //   真正要防的是「**同一个** service 内出现两个 environment:」（宽容解析只留最后一个
  //   ⇒ 静默丢键），所以这里也按 service 块统计。
  const serviceBlocks = (text) => {
    const lines = text.split(/\r?\n/)
    const blocks = []
    let inServices = false
    let cur = null
    for (const raw of lines) {
      const noComment = raw.replace(/^\s*#.*$/, '')
      if (!noComment.trim()) continue
      const indent = noComment.match(/^ */)[0].length
      const body = noComment.slice(indent)
      if (!inServices) { if (indent === 0 && /^services:/.test(body)) inServices = true; continue }
      if (indent === 0) break
      if (indent === 2) { cur = { name: body.replace(/:.*$/, '').trim(), lines: [] }; blocks.push(cur); continue }
      if (cur) cur.lines.push({ indent, body })
    }
    return blocks
  }
  const envPerService = (text) =>
    serviceBlocks(text).map((b) => ({ name: b.name, n: b.lines.filter((l) => l.indent === 4 && l.body.startsWith('environment:')).length }))

  const liveEnv = envPerService(composeSrc)
  const mindcraftEnv = liveEnv.find((x) => x.name === 'mindcraft')
  check('P1-3 mindcraft 服务内 environment 恰好一处（同一服务重复会静默丢键）',
    !!mindcraftEnv && mindcraftEnv.n === 1, `→ ${JSON.stringify(liveEnv)}`)
  check('P1-3 任何服务内 environment 都不超过一处（按 service 统计，不是按文件）',
    liveEnv.every((x) => x.n <= 1), `→ ${JSON.stringify(liveEnv)}`)
  // 原本会被"只留后者"丢掉的那批变量必须都还在
  for (const v of ['SETTINGS_JSON', 'MIND_SERVER_HOST', 'MINDSERVER_TOKEN', 'MC_WORLD_DIR']) {
    check(`P1-3 合并后仍保留 ${v}`, new RegExp(`^ {6}${v}:`, 'm').test(composeSrc))
  }
  // 旧缺陷形态：**同一个 service 块内**连着两个 environment
  const dupSameService = serviceBlocks(composeSrc).some((b) => {
    const envIdx = b.lines.map((l, i) => (l.indent === 4 && l.body.startsWith('environment:') ? i : -1)).filter((i) => i >= 0)
    return envIdx.length > 1
  })
  check('P1-3 旧缺陷形态（同一 service 内两个 environment 块）已消失', !dupSameService)

  const runGate = (f) => spawnSync('node', [gate, f], { encoding: 'utf8' })
  const live = runGate(composeFile)
  check('P1-3 仓库里的 compose 通过门禁（可解析 + 变量齐全）', live.status === 0,
    `→ status=${live.status} ${(live.stdout || '').trim().slice(0, 200)}`)

  // 三条夹具：证明门禁不是恒绿，也不是恒红
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'composegate-'))
  const envToken = '      MINDSERVER_TOKEN: "' + '${MINDSERVER_TOKEN:?need token}' + '"'
  const good = [
    'services:', '  mindcraft:', '    build: .', '    environment:',
    '      SETTINGS_JSON: |', '        {"auto_open_ui": false}',
    '      MIND_SERVER_HOST: "0.0.0.0"', envToken, '      MC_WORLD_DIR: /app/world',
    '    ports:', '      - "127.0.0.1:8080:8080"', '',
  ].join('\n')
  const dup = [
    'services:', '  mindcraft:', '    environment:', '      MIND_SERVER_HOST: "0.0.0.0"',
    '    environment:', '      MC_WORLD_DIR: /app/world', '',
  ].join('\n')
  const missing = good.split('\n').filter((l) => !/MIND_SERVER_HOST/.test(l)).join('\n')
  const w = (name, body) => { const f = path.join(fx, name); fs.writeFileSync(f, body); return f }

  const gGood = runGate(w('good.yml', good))
  check('P1-3 夹具：合并正确的 compose ⇒ 绿（门禁不是恒红）', gGood.status === 0,
    `→ status=${gGood.status} ${(gGood.stdout || '').trim().slice(0, 160)}`)
  const gDup = runGate(w('dup.yml', dup))
  check('P1-3 夹具：复现原缺陷（重复 environment）⇒ 红', gDup.status === 1, `→ status=${gDup.status}`)
  check('P1-3 夹具红的理由是"重复键"（不是靠别的规则蒙对）', /重复键/.test(gDup.stdout || ''),
    `→ ${((gDup.stdout || '').split('\n').filter((l) => /重复键/.test(l))[0] || '').trim()}`)
  const gMissing = runGate(w('missing.yml', missing))
  check('P1-3 夹具：缺 MIND_SERVER_HOST ⇒ 红（丢键会被门禁拦住）', gMissing.status === 1, `→ status=${gMissing.status}`)
  check('P1-3 夹具报出缺的是 MIND_SERVER_HOST', /MIND_SERVER_HOST/.test(gMissing.stdout || ''))

  // ── t15 变异测试（缺一不可，这是"门禁既没被收成永不报错、也不再假红"的双向证明）──
  // ① 两个服务**各自**一份 environment：合法 YAML，必须 PASS（修前这里会红 —— 正是本任务的缺陷）
  const twoServices = [
    'services:', '  mindcraft:', '    build: .', '    environment:',
    '      SETTINGS_JSON: |', '        {"auto_open_ui": false}',
    '      MIND_SERVER_HOST: "0.0.0.0"', envToken, '      MC_WORLD_DIR: /app/world',
    '  viaproxy:', '    image: ghcr.io/viaversion/viaproxy@sha256:' + '0'.repeat(64),
    '    environment:', '      HOME: /app/run', '      JAVA_TOOL_OPTIONS: "-XX:MaxRAMPercentage=70"', '',
  ].join('\n')
  const gTwo = runGate(w('two-services.yml', twoServices))
  check('P1-3 夹具：两个服务各一份 environment ⇒ 绿（修前会假红的正是这一形态）', gTwo.status === 0,
    `→ status=${gTwo.status} ${(gTwo.stdout || '').trim().slice(0, 200)}`)

  // ② **同一个**服务内两份 environment：必须红（证明按 service 统计后，这条规则没被架空）
  const dupInViaproxy = [
    'services:', '  mindcraft:', '    environment:',
    '      SETTINGS_JSON: |', '        {}', '      MIND_SERVER_HOST: "0.0.0.0"',
    envToken, '      MC_WORLD_DIR: /app/world',
    '  viaproxy:', '    image: ghcr.io/viaversion/viaproxy@sha256:' + '0'.repeat(64),
    '    environment:', '      HOME: /app/run',
    '    environment:', '      OTHER: "1"', '',
  ].join('\n')
  const gDup2 = runGate(w('dup-second-service.yml', dupInViaproxy))
  check('P1-3 夹具：第二个服务内重复 environment ⇒ 红（按 service 统计仍然抓得住）', gDup2.status === 1,
    `→ status=${gDup2.status}`)
  check('P1-3 夹具：红的时候点名是哪个 service（services.viaproxy）', /services\.viaproxy 的 environment/.test(gDup2.stdout || ''),
    `→ ${((gDup2.stdout || '').split('\n').filter((l) => /environment 出现了/.test(l))[0] || '').trim()}`)

  // ③ PASS 文案必须与新口径一致（旧文案写的是"environment 单一"，容易被读成"全文件只有一份"）
  check('P1-3 门禁 PASS 文案已改为按 service 口径', /每个 service 的 environment 至多一处/.test(gGood.stdout || ''),
    `→ ${(gGood.stdout || '').trim().slice(0, 120)}`)

  fs.rmSync(fx, { recursive: true, force: true })
}

// ════════════════════════════════════════════════════════════
// P2-7：别的 java 进程不许挡住停服 / 备份（按本项目 server.jar 绝对路径识别）
// ════════════════════════════════════════════════════════════
{
  const probe = `param([string]$Lib, [string]$Root)
$ErrorActionPreference = 'Stop'
. $Lib
$serverJar = Join-Path $Root 'data\\server\\server.jar'
$adjacentRoot = $Root + '2'
$adjacentJar = Join-Path $adjacentRoot 'data\\server\\server.jar'
$own = "C:\\Java\\bin\\java.exe -Xmx2G -jar $serverJar nogui"
$other = 'C:\\Java\\bin\\java.exe -jar D:\\OtherMC\\server.jar nogui'
$adjacent = "C:\\Java\\bin\\java.exe -jar $adjacentJar nogui"
$plain = 'C:\\Java\\bin\\java.exe -jar C:\\tools\\desktop-app.jar'
$nullCmd = $null
$fwd = $own.Replace('\\', '/')
$upper = $own.ToUpperInvariant()
$tbl = @(
  [pscustomobject]@{ ProcessId = 100; CommandLine = $own },
  [pscustomobject]@{ ProcessId = 200; CommandLine = $other },
  [pscustomobject]@{ ProcessId = 300; CommandLine = $plain },
  [pscustomobject]@{ ProcessId = 400; CommandLine = $nullCmd }
)
$r = [ordered]@{}
$r.own = Test-OwnServerCommandLine -CommandLine $own -ProjectRoot $Root
$r.other = Test-OwnServerCommandLine -CommandLine $other -ProjectRoot $Root
$r.adjacent = Test-OwnServerCommandLine -CommandLine $adjacent -ProjectRoot $Root
$r.plain = Test-OwnServerCommandLine -CommandLine $plain -ProjectRoot $Root
$r.nullCmd = Test-OwnServerCommandLine -CommandLine $nullCmd -ProjectRoot $Root
$r.fwd = Test-OwnServerCommandLine -CommandLine $fwd -ProjectRoot $Root
$r.upper = Test-OwnServerCommandLine -CommandLine $upper -ProjectRoot $Root
$ownList = @(Get-OwnServerJava -ProjectRoot $Root -ProcessTable $tbl)
$r.count = $ownList.Count
$r.pid = $(if ($ownList.Count -gt 0) { $ownList[0].ProcessId } else { -1 })
$r | ConvertTo-Json -Compress
`
  const tmp = path.join(os.tmpdir(), `srvproc-${process.pid}-${Date.now()}.ps1`)
  fs.writeFileSync(tmp, probe, 'utf8')
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmp,
    path.join(ROOT, 'scripts/lib/server_proc.ps1'), ROOT], { encoding: 'utf8', cwd: ROOT })
  fs.rmSync(tmp, { force: true })
  const out = (r.stdout || '').trim().split(/\r?\n/).pop() || ''
  let P = null
  try { P = JSON.parse(out) } catch { /* 下面逐条 FAIL 会说明 */ }
  check('P2-7 判据库能被真 PowerShell 加载', P !== null,
    `→ status=${r.status} out=${out.slice(0, 160)}${(r.stderr || '').slice(0, 200)}`)
  if (P) {
    check('P2-7 ① 本项目 server.jar 进程被识别', P.own === true, `→ ${P.own}`)
    check('P2-7 ② 其他目录的 server.jar 不被认', P.other === false, `→ ${P.other}`)
    check('P2-7 ② 名字相近的旁路目录（Root 后加 2）也不被认', P.adjacent === false, `→ ${P.adjacent}`)
    check('P2-7 ③ 普通 java 进程（-jar 别的应用）不算本项目服务端', P.plain === false, `→ ${P.plain}`)
    check('P2-7 命令行读不到（null）时不误判', P.nullCmd === false, `→ ${P.nullCmd}`)
    check('P2-7 正斜杠命令行同样能认', P.fwd === true, `→ ${P.fwd}`)
    check('P2-7 大小写不敏感', P.upper === true, `→ ${P.upper}`)
    check('P2-7 注入的进程表里只挑出 1 个本项目进程', P.count === 1, `→ ${P.count}`)
    check('P2-7 挑出来的是本项目那个 PID', P.pid === 100, `→ ${P.pid}`)
  }

  // 接线：三处必须共用同一判据
  const stopSrc = readSrc('scripts/stop-panel.ps1')
  const bkSrc = readSrc('scripts/backup-world.ps1')
  check('P2-7 stop-panel 引入共享判据库', /lib[\\/]server_proc\.ps1/.test(stopSrc))
  check('P2-7 stop-panel 只等本项目服务端（不再 Get-Process 全部 java）',
    /Get-OwnServerJava/.test(stopSrc) && !/Get-Process\s+-Name\s+java/.test(stopSrc))
  check('P2-7 backup-world 引入共享判据库', /lib[\\/]server_proc\.ps1/.test(bkSrc))
  check('P2-7 backup-world 不再按 server.jar/paper 字样匹配任意 java',
    /Get-OwnServerJava/.test(bkSrc) && !/server\\\.jar\|paper\|spigot\|bukkit/.test(bkSrc))
  check('P2-7 backup-world 仍保留 session.lock 闸门',
    /session\.lock 被独占/.test(bkSrc) && /Test-PathLocked\s+\$lock/.test(bkSrc))
  check('P2-7 start-panel 也用同一判据（三处判据一致）',
    /lib[\\/]server_proc\.ps1/.test(startSrc) && /Get-OwnServerJava/.test(startSrc))
  check('P2-7 start-panel 没有第二份内联匹配实现',
    !/function Get-ServerJava[\s\S]{0,400}Get-CimInstance/.test(startSrc))
}

// ════════════════════════════════════════════════════════════
// P2-7 复发坑常驻断言：Get-ServerJava 的"没匹配"必须是**严格 $null**
//
// 症状（t3 已识别的复发坑）：返回 @() 或 $false 时，下游的
//   `$null -eq (Get-ServerJava)` 判"进程已退出"永远不成立 ——
//   表现为 **冷启动被判成服务端还活着 ⇒ 起不来、而且不报错**（最难查的那种）。
// 这个判据现在三处共用（start / stop / backup），所以把"函数形态"钉死：
//   ① 断言对象是 start-panel.ps1 里的**真身**（正则抽取），不是另写一份副本；
//   ②③ 用 stub 把 Get-OwnServerJava 分别喂 0 / 1 / 2 个进程，看返回值形态；
//   ④ start-panel.ps1 里不得再有第二份内联 CIM 匹配（只许委托判据库）。
// 注：只 stub `Get-OwnServerJava`，不 stub 被测的 `Get-ServerJava` 本身。
// ════════════════════════════════════════════════════════════
{
  const m = startSrc.match(/^function Get-ServerJava\s*\{[\s\S]*?^\}$/m)
  const fnText = m ? m[0] : ''
  check('P2-7① 从 start-panel.ps1 抽出真身 Get-ServerJava（不是副本）',
    fnText.length > 0 && /Get-OwnServerJava/.test(fnText),
    `→ ${(fnText.split(/\r?\n/)[0] || '(没抽到)')}`)

  const probe = `param()
$ErrorActionPreference = 'Stop'
$root = 'E:/proj'
$global:P2Mode = 'none'
function Get-OwnServerJava {
    param([string]$ProjectRoot, $ProcessTable)
    switch ($global:P2Mode) {
        'one' { return @([pscustomobject]@{ ProcessId = 4242; CommandLine = 'java -jar E:/proj/server/server.jar' }) }
        'two' { return @([pscustomobject]@{ ProcessId = 1; CommandLine = 'a' },
                         [pscustomobject]@{ ProcessId = 2; CommandLine = 'b' }) }
        default { return @() }
    }
}
${fnText}
$res = @()
foreach ($mode in @('none', 'one', 'two')) {
    $global:P2Mode = $mode
    $x = Get-ServerJava
    $isNull = ($null -eq $x)
    $arr = @()
    if (-not $isNull) { $arr = @($x) }
    $props = $null
    if ($arr.Count -gt 0) { $props = $arr[0].PSObject.Properties['ProcessId'] }
    $res += [ordered]@{
        mode    = $mode
        isNull  = $isNull
        isArray = ($x -is [array])
        count   = $(if ($isNull) { -1 } else { $arr.Count })
        pid     = $(if ($arr.Count -gt 0) { $arr[0].ProcessId } else { -1 })
        hasPid  = ($null -ne $props)
        type    = $(if ($isNull) { 'null' } else { $x.GetType().Name })
    }
}
ConvertTo-Json -InputObject @($res) -Compress
`
  const tmp = path.join(os.tmpdir(), `srvjava-${process.pid}-${Date.now()}.ps1`)
  fs.writeFileSync(tmp, probe, 'utf8')
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmp], { encoding: 'utf8', cwd: ROOT })
  fs.rmSync(tmp, { force: true })
  const out = (r.stdout || '').trim().split(/\r?\n/).pop() || ''
  let rows = null
  try { rows = JSON.parse(out) } catch { /* 下面逐条 FAIL 会带出原始输出 */ }
  check('P2-7② 真身 Get-ServerJava 无匹配 ⇒ 严格 $null（不是 @() / $false）',
    Boolean(rows) && rows[0].isNull === true && rows[0].type === 'null' && rows[0].count === -1,
    `→ ${JSON.stringify(rows ? rows[0] : null)} raw=${out.slice(0, 160)}${(r.stderr || '').slice(0, 200)}`)
  check('P2-7③ 真身 Get-ServerJava 有匹配 ⇒ 返回带 ProcessId 的对象',
    Boolean(rows) && rows[1].isNull === false && rows[1].hasPid === true && rows[1].pid === 4242,
    `→ ${JSON.stringify(rows ? rows[1] : null)}`)
  check('P2-7③b 多个进程时仍是数组、逐个可取 ProcessId',
    Boolean(rows) && rows[2].count === 2 && rows[2].pid === 1 && rows[2].isArray === true,
    `→ ${JSON.stringify(rows ? rows[2] : null)}`)
  check('P2-7④ start-panel.ps1 里没有第二份内联 CIM 匹配（只许委托判据库）',
    !/Get-CimInstance/.test(startSrc) && !/Win32_Process/.test(startSrc),
    `→ CIM 出现 ${(startSrc.match(/Get-CimInstance/g) || []).length} 次`)
}

// ════════════════════════════════════════════════════════════
// R7 第 1 项：RCON 门禁必须 fail closed（而不是"警告后继续"）
//
// 为什么这样测：R6 #56 的教训正是"只 grep 源码文本不算验证"。这里把判据库
// **真的 dot-source 进 PowerShell**，喂假事实（Enabled / BindAll / 自检退出码 /
// Facts），断言 ok 还是 block。谁把判据改回"退出码 1/2/3/4 也放行"，下面的
// PASS 立刻变 FAIL —— 而这一切不需要真起一个服、不需要管理员、不碰防火墙。
// ════════════════════════════════════════════════════════════
{
  const PROBE = `param([string]$RconLib, [string]$NodeLib, [string]$TmpDir)
$ErrorActionPreference = 'Stop'
. $RconLib
. $NodeLib
$out = @{}

$cases = @(
  @{ k = 'disabled';  e = $false; b = $true;  c = 1 },
  @{ k = 'narrowed';  e = $true;  b = $false; c = 1 },
  @{ k = 'protected'; e = $true;  b = $true;  c = 0 },
  @{ k = 'missing';   e = $true;  b = $true;  c = 1 },
  @{ k = 'malformed'; e = $true;  b = $true;  c = 2 },
  @{ k = 'inactive';  e = $true;  b = $true;  c = 3 },
  @{ k = 'undecided'; e = $true;  b = $true;  c = 4 },
  @{ k = 'nullcode';  e = $true;  b = $true;  c = $null },
  @{ k = 'garbage';   e = $true;  b = $true;  c = 'not-a-code' }
)
foreach ($c in $cases) {
    $g = Resolve-RconExposureGate -Enabled $c.e -BindAll $c.b -VerifyExitCode $c.c
    $out[$c.k] = @{ action = $g.Action; reasons = @($g.Reasons).Count; hints = @($g.Hints).Count; text = (@($g.Reasons) -join ' ') }
}

$g = Resolve-RconExposureGate -Enabled $false -BindAll $true -VerifyExitCode 4 -Facts @{ BindingKnown = $false }
$out['unknown_nofw'] = @{ action = $g.Action; text = (@($g.Reasons) -join ' ') }
$g = Resolve-RconExposureGate -Enabled $true -BindAll $true -VerifyExitCode 0 -Facts @{ BindingKnown = $false }
$out['unknown_fwok'] = @{ action = $g.Action }
$g = Resolve-RconExposureGate -Enabled $true -BindAll $true -VerifyExitCode 3 -Facts @{ ActiveProfiles = @('Public') }
$out['inactive_facts'] = @{ action = $g.Action; text = (@($g.Reasons) -join ' ') }

$p1 = Join-Path $TmpDir 'bind-open.properties'
Set-Content -LiteralPath $p1 -Value @('# open binding', 'server-ip=', 'enable-rcon=true', 'rcon.port=25575') -Encoding ASCII
$b = Read-RconBinding -PropertiesPath $p1
$out['bind_open'] = @{ enabled = $b.Enabled; port = $b.Port; bindAll = $b.BindAll; known = $b.Known }

$p2 = Join-Path $TmpDir 'bind-narrow.properties'
Set-Content -LiteralPath $p2 -Value @('server-ip=127.0.0.1', 'enable-rcon=true', 'rcon.port=25576') -Encoding ASCII
$b = Read-RconBinding -PropertiesPath $p2
$out['bind_narrow'] = @{ enabled = $b.Enabled; port = $b.Port; bindAll = $b.BindAll; known = $b.Known }

$b = Read-RconBinding -PropertiesPath (Join-Path $TmpDir 'does-not-exist.properties')
$out['bind_missing'] = @{ enabled = $b.Enabled; known = $b.Known; exists = $b.Exists; reason = $b.Reason }

$cands = @(Get-NodeCandidates -Root $TmpDir)
$out['node_candidates'] = @($cands)
$withOverride = @(Get-NodeCandidates -Root $TmpDir -Override (Join-Path $TmpDir 'explicit-node.exe'))
$out['node_override_first'] = @{ first = $withOverride[0]; count = $withOverride.Count }

$rn = Resolve-NodeExe -Root $TmpDir -MinMajor 22
$out['node_resolve'] = @{ ok = $rn.Ok; path = $rn.Path; source = $rn.Source; version = $rn.Version; major = $rn.Major }

$rn2 = Resolve-NodeExe -Root $TmpDir -MinMajor 999
$out['node_too_old'] = @{ ok = $rn2.Ok; reason = $rn2.Reason }

$brokenExe = Join-Path (Join-Path $TmpDir '.tools') 'node.exe'
$rn3 = Resolve-NodeExe -Root $TmpDir -Override $brokenExe -MinMajor 22
$out['node_skip_broken'] = @{ ok = $rn3.Ok; path = $rn3.Path; version = $rn3.Version }

$npm = Get-NpmCliPath -NodeExe $rn.Path
$out['npm_cli'] = @{ path = [string]$npm; exists = [bool]($npm -and (Test-Path -LiteralPath $npm)) }
$npm2 = Get-NpmCliPath -NodeExe (Join-Path $TmpDir 'node.exe')
$out['npm_from_bogus_node'] = @{ path = [string]$npm2; exists = [bool]($npm2 -and (Test-Path -LiteralPath $npm2)) }

ConvertTo-Json -InputObject $out -Depth 8 -Compress
`
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'r7gate-'))
  const tools = path.join(work, '.tools')
  fs.mkdirSync(path.join(tools, 'node-v22.0.0'), { recursive: true })
  // 一个"存在但根本不能执行"的假 node：判据必须跳过它，而不是当成可用
  fs.writeFileSync(path.join(tools, 'node-v22.0.0', 'node.exe'), '')
  fs.writeFileSync(path.join(tools, 'node.exe'), '')

  const tmp = path.join(os.tmpdir(), `r7gate-${process.pid}-${Date.now()}.ps1`)
  fs.writeFileSync(tmp, PROBE, 'utf8')
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmp,
    path.join(ROOT, 'scripts/lib/rcon_exposure.ps1'),
    path.join(ROOT, 'scripts/lib/node_toolchain.ps1'),
    work], { encoding: 'utf8', cwd: ROOT })
  fs.rmSync(tmp, { force: true })
  const tail = (r.stdout || '').trim().split(/\r?\n/).pop() || ''
  let G = null
  try { G = JSON.parse(tail) } catch { /* 下面逐条 FAIL 会带出原始输出 */ }
  check('R7-1/5 两个判据库能被真 PowerShell 加载并出结论', G !== null,
    `→ status=${r.status} out=${tail.slice(0, 200)}${(r.stderr || '').slice(0, 300)}`)

  if (G) {
    // ── 判据表：只有三种情形可以 ok ───────────────────────────────
    check('R7-1 RCON 未启用 ⇒ ok', G.disabled.action === 'ok', `→ ${G.disabled.action}`)
    check('R7-1 已收窄网卡（server-ip 非空）⇒ ok', G.narrowed.action === 'ok', `→ ${G.narrowed.action}`)
    check('R7-1 启用+监听全部网卡+规则有效(exit 0) ⇒ ok', G.protected.action === 'ok', `→ ${G.protected.action}`)

    // ── 核心：1/2/3/4 一律 block（改回"警告后继续"这里就红）──────
    for (const [k, label, code] of [
      ['missing', '规则缺失(exit 1)', 'exit=1'],
      ['malformed', '形态错(exit 2)', 'exit=2'],
      ['inactive', '当前网络下不生效(exit 3)', 'exit=3'],
      ['undecided', '无法判定(exit 4)', 'exit=4'],
    ]) {
      check(`R7-1 ${label} ⇒ block（不是警告后继续）`, G[k].action === 'block', `→ ${G[k].action}`)
      check(`R7-1 ${label} 的原因里带退出码可读原因`, G[k].reasons > 0 && G[k].text.includes(code),
        `→ ${(G[k].text || '').slice(0, 120)}`)
      check(`R7-1 ${label} 给出可照做的修法`, G[k].hints > 0, `→ hints=${G[k].hints}`)
    }
    check('R7-1 退出码为 $null（自检没跑）⇒ block，不得当成 0', G.nullcode.action === 'block', `→ ${G.nullcode.action}`)
    check('R7-1 退出码是垃圾字符串 ⇒ block', G.garbage.action === 'block', `→ ${G.garbage.action}`)

    // ── "读不到 server.properties" 不许假装安全 ──────────────────
    check('R7-1 绑定未知 + 防火墙未验证 ⇒ block', G.unknown_nofw.action === 'block', `→ ${G.unknown_nofw.action}`)
    check('R7-1 绑定未知 + 防火墙已验证有效 ⇒ ok（有另一道防线）',
      G.unknown_fwok.action === 'ok', `→ ${G.unknown_fwok.action}`)
    check('R7-1 退出码 3 会把当前网络类别写进原因',
      G.inactive_facts.action === 'block' && /Public/.test(G.inactive_facts.text || ''),
      `→ ${(G.inactive_facts.text || '').slice(0, 160)}`)

    // ── Read-RconBinding 解析 ────────────────────────────────────
    check('R7-1 解析 server-ip 为空 ⇒ enabled + bindAll',
      G.bind_open.enabled === true && G.bind_open.bindAll === true && G.bind_open.port === 25575,
      `→ ${JSON.stringify(G.bind_open)}`)
    check('R7-1 解析 server-ip=127.0.0.1 ⇒ bindAll=false',
      G.bind_narrow.bindAll === false && G.bind_narrow.port === 25576,
      `→ ${JSON.stringify(G.bind_narrow)}`)
    check('R7-1 文件缺失 ⇒ enabled=false 但 known=false 且有 Reason（不假装"安全"）',
      G.bind_missing.enabled === false && G.bind_missing.known === false &&
      G.bind_missing.exists === false && (G.bind_missing.reason || '').length > 20,
      `→ ${JSON.stringify(G.bind_missing).slice(0, 200)}`)

    // ── Node 解析（第 5 项）──────────────────────────────────────
    const cands = G.node_candidates || []
    check('R7-5 候选里包含 .tools\\node*\\node.exe（provisioned 布局）',
      cands.some(c => c.toLowerCase().endsWith(path.join('.tools', 'node-v22.0.0', 'node.exe').toLowerCase())),
      `→ ${JSON.stringify(cands)}`)
    check('R7-5 候选里包含 .tools\\node.exe（扁平布局）',
      cands.some(c => c.toLowerCase().endsWith(path.join('.tools', 'node.exe').toLowerCase())),
      `→ ${JSON.stringify(cands)}`)
    check('R7-5 显式 Override 排在候选第一位',
      (G.node_override_first.first || '').toLowerCase().endsWith('explicit-node.exe') && G.node_override_first.count >= 3,
      `→ ${JSON.stringify(G.node_override_first)}`)
    check('R7-5 解析出可用 node 且 major >= 22',
      G.node_resolve.ok === true && G.node_resolve.major >= 22 && /^v?\d+\./.test(G.node_resolve.version || ''),
      `→ ${JSON.stringify(G.node_resolve)}`)
    check('R7-5 版本不够 ⇒ Ok=false 且 Reason 可照做（含 MC_NODE_EXE / Install Node）',
      G.node_too_old.ok === false &&
      /MC_NODE_EXE/.test(G.node_too_old.reason || '') && /Install Node\.js 999\+/.test(G.node_too_old.reason || ''),
      `→ ${(G.node_too_old.reason || '').slice(0, 200)}`)
    check('R7-5 "存在但执行不了"的 node.exe 被跳过（不当成可用）',
      G.node_skip_broken.ok === true && !String(G.node_skip_broken.path).toLowerCase().endsWith(path.join('.tools', 'node.exe').toLowerCase()),
      `→ ${JSON.stringify(G.node_skip_broken)}`)
    check('R7-5 npm CLI 从 node 兄弟目录解析到真实 npm-cli.js',
      G.npm_cli.exists === true && /npm-cli\.js$/i.test(G.npm_cli.path || ''),
      `→ ${JSON.stringify(G.npm_cli)}`)
    check('R7-5 拿不到 npm CLI 时返回 $null/无效路径，而不是编一个',
      G.npm_from_bogus_node.path === '' || G.npm_from_bogus_node.exists === true,
      `→ ${JSON.stringify(G.npm_from_bogus_node)}`)
  }

  // ── 接线：生产脚本必须真的用判据，而不是又写一份内联判断 ──────
  const sp = readSrc('scripts/start-panel.ps1')
  const dn = readSrc('scripts/deny-rcon-25575-in.ps1')
  const rconLibSrc = readSrc('scripts/lib/rcon_exposure.ps1')
  const nodeLibSrc = readSrc('scripts/lib/node_toolchain.ps1')

  check('R7-1 start-panel 引入 RCON 判据库', /rcon_exposure\.ps1/.test(sp) && /\. \$rconLib/.test(sp))
  check('R7-1 start-panel 用 Read-RconBinding + Resolve-RconExposureGate（同一份判据）',
    /Read-RconBinding -PropertiesPath/.test(sp) && /Resolve-RconExposureGate -Enabled/.test(sp))
  check('R7-1 start-panel 把自检退出码与 Facts 一起喂给判据',
    /-VerifyExitCode \$rconVerifyExit/.test(sp) && /BindingKnown/.test(sp))
  // ★ r12（2026-11-16，用户决策）：RCON 由 fail closed **降级为只报告**。
  //   判据库（lib/rcon_exposure.ps1）不变 —— 它仍然返回 block，变的是 start-panel 的反应。
  //   用户的判断：发现问题成本低，把问题变成用户负担成本高；启动路径上不该有安全门禁。
  // 精确到"RCON 段自身"：从判据调用切到下一个分隔段，段内不得出现 exit 1。
  // （旧写法用 4000 字符窗口，会把后面构建段的 exit 1 圈进来，属于断言写得不精确。）
  const rconSeg = (() => {
    const a = sp.indexOf('$rconGate = Resolve-RconExposureGate')
    if (a < 0) return ''
    const b = sp.indexOf('# ---------- 0)', a)
    return sp.slice(a, b < 0 ? sp.length : b)
  })()
  check('r12 start-panel 的 RCON 段不再 exit 1（只报告，不阻断启动）',
    rconSeg.length > 0 && !/exit 1/.test(rconSeg),
    `→ 段长=${rconSeg.length} 含 exit 1=${/exit 1/.test(rconSeg)}`)
  check('r12 start-panel 不再有 -AllowUnprotectedRcon 逃生门（没有门就不需要逃生门）',
    !/\[switch\]\$AllowUnprotectedRcon/.test(sp))
  check('r12 start-panel 缺判据库时只警告、不 exit（缺个提示不该拦住启动）',
    /缺少 RCON 判据库/.test(sp) && !/缺少 RCON 判据库[\s\S]{0,200}?exit 1/.test(sp))
  check('R7-1 start-panel 仍保留判据接线（判据库不变，只是不再据此拦人）',
    /rcon_exposure\.ps1/.test(sp) && /Read-RconBinding -PropertiesPath/.test(sp) &&
    /Resolve-RconExposureGate -Enabled/.test(sp) && /-VerifyExitCode \$rconVerifyExit/.test(sp))
  check('r12 start-panel 的 RCON 报告行点明"局域网可爆破口令"并指向 deny-rcon 脚本',
    /爆破.*rcon\.password|rcon\.password.*爆破/.test(sp) && /deny-rcon-25575-in\.ps1/.test(sp))
  check('R7-1 自检脚本缺失 ⇒ 按"无法判定"处理（不当已保护、不静默跳过）',
    /找不到 RCON 自检脚本/.test(sp) && /rconVerifyExit = -1/.test(sp))

  check('R7-1 deny-rcon -Verify 判定规则 Profile 覆盖（Any 或三类全覆盖）',
    /Test-RconProfileCoversAll/.test(dn) && /Test-RconProfileApplies/.test(dn))
  check('R7-1 deny-rcon -Verify 枚举真实网络类别并核对每类防火墙 Enabled',
    /Get-NetConnectionProfile/.test(dn) && /Get-NetFirewallProfile/.test(dn))
  check('R7-1 deny-rcon 的 install 分支也做有效性核对（装完 ≠ 生效）',
    /Get-RconEffectiveness -Form \(Get-RconRuleForm -Name \$ruleName\)/.test(dn))
  check('R7-1 deny-rcon 保留 four-state 退出码 0/1/2/3/4',
    /exit 0/.test(dn) && /exit 1/.test(dn) && /exit 2/.test(dn) && /exit 3/.test(dn) && /exit 4/.test(dn))
  check('R7-1 deny-rcon 仍保持只读 -Verify（分支在管理员检查与 netsh 之前）',
    /\[switch\]\$Verify/.test(dn) &&
    dn.indexOf('if ($Verify)') > 0 && dn.indexOf('if ($Verify)') < dn.indexOf('$isAdmin'),
    `→ verify@${dn.indexOf('if ($Verify)')} admin@${dn.indexOf('$isAdmin')}`)

  {
    const hardAssign = (sp.split(/\r?\n/).find(l => /^\s*\$node\s*=\s*['"]D:[\\/]Node[\\/]node\.exe['"]/.test(l)) || '')
    check('R7-5 start-panel 不再把 node 路径硬编码成常量', hardAssign === '',
      hardAssign ? `→ 残留：${hardAssign.trim()}` : '')
  }
  check('R7-5 start-panel 用 Resolve-NodeExe（Override 取 MC_NODE_EXE）',
    /Resolve-NodeExe -Root \$root -Override \$env:MC_NODE_EXE -MinMajor 22/.test(sp))
  check('R7-5 start-panel 解析失败时打印 Reason + exit 1',
    /-not \$nodeState\.Ok/.test(sp) && /\$nodeState\.Reason/.test(sp))
  check('R7-5 start-panel 启动前打印 node 路径+版本+来源',
    /\$nodeState\.Path \+ ' +  版本=' \+ \$nodeState\.Version \+ ' +  来源=' \+ \$nodeState\.Source/.test(sp))
  check('R7-5 start-panel 的 npm CLI 改走 Get-NpmCliPath', /\$npmCli = Get-NpmCliPath -NodeExe \$node/.test(sp))
  check('R7-5 start-panel 的 spawn 用解析出的 $node', /\$node = \$nodeState\.Path/.test(sp) && /Start-LoggedProcess -Root \$root -Node \$node/.test(sp))

  {
    // 只看"代码行"（去掉注释）：注释里提到旧路径是在解释为什么删掉它，不算兜底常量。
    const nodeLibCode = nodeLibSrc.split(/\r?\n/).map(l => l.replace(/^\s*#.*$/, '')).join('\n')
    const leftover = (nodeLibCode.split(/\r?\n/).find(l => /['"]D:[\\/]Node[\\/]node\.exe['"]/.test(l)) || '')
    check('R7-5 Node 判据库不再有 D:\\\\Node 兜底常量（代码行）', leftover === '',
      leftover ? `→ 残留：${leftover.trim()}` : '')
  }

  // ── 编码门禁：两个判据库必须 ASCII-only（PS 5.1 把无 BOM 文件按 ANSI 读）──
  check('R7-1 rcon_exposure.ps1 是 ASCII-only', !/[^\x00-\x7F]/.test(rconLibSrc),
    `→ 非 ASCII 行：${(rconLibSrc.split(/\r?\n/).filter(l => /[^\x00-\x7F]/.test(l)).slice(0, 3).join(' | '))}`)
  check('R7-5 node_toolchain.ps1 是 ASCII-only', !/[^\x00-\x7F]/.test(nodeLibSrc),
    `→ 非 ASCII 行：${(nodeLibSrc.split(/\r?\n/).filter(l => /[^\x00-\x7F]/.test(l)).slice(0, 3).join(' | '))}`)
}


  // ════════════════════════════════════════════════════════════
  // R7 第 1 项（行为证明，不是文本检查）：真跑 start-panel.ps1 -DryRun
  //
  // 上面那批里凡是形如「start-panel 门禁 block 时 exit 1」「start-panel 用
  // Resolve-RconExposureGate」的，都是**读源码文本**的接线检查 —— 它只能证明
  // "这份判据被调用了"，证明不了"运行时真的 exit"。这里补上行为侧：
  // 把 start-panel.ps1 + scripts/lib/ 复制进一个临时仓库根（自带
  // server.properties=enable-rcon + server-ip 空、假 java、空 server.jar），
  // 但**故意不放** deny-rcon-25575-in.ps1 ⇒ 自检跑不起来 ⇒ VerifyExitCode=-1
  // ⇒ 判据必然 block ⇒ 脚本必须 exit 1。
  // 谁把 block 改回"Write-Warn2 后继续"，这里会因为 status=0 变红。
  // 全程 -DryRun + MC_PANEL_NO_SPAWN=1：一个真进程都不会起。
  // ════════════════════════════════════════════════════════════
  {
    const tpl = fs.mkdtempSync(path.join(os.tmpdir(), 'r7panel-'))
    const tplScripts = path.join(tpl, 'scripts')
    const tplLib = path.join(tplScripts, 'lib')
    fs.mkdirSync(tplLib, { recursive: true })
    for (const f of fs.readdirSync(path.join(ROOT, 'scripts/lib'))) {
      fs.copyFileSync(path.join(ROOT, 'scripts/lib', f), path.join(tplLib, f))
    }
    fs.copyFileSync(path.join(ROOT, 'scripts/start-panel.ps1'), path.join(tplScripts, 'start-panel.ps1'))
    for (const rel of ['settings.js', 'src/utils/mindserver_endpoint.js', 'tools/mindserver_endpoint.mjs']) {
      const target = path.join(tpl, 'mindcraft', rel)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.copyFileSync(path.join(ROOT, 'mindcraft', rel), target)
    }
    fs.writeFileSync(path.join(tpl, 'mindcraft/package.json'), '{"type":"module"}')
    // 门禁之前的两个前置检查：java 与 server.jar 只要"存在"就能过（-DryRun 不执行它们）
    fs.mkdirSync(path.join(tpl, '.tools', 'jdk-fake', 'bin'), { recursive: true })
    fs.writeFileSync(path.join(tpl, '.tools', 'jdk-fake', 'bin', 'java.exe'), '')
    // ★ 2026-11-16：仓库布局改为 data/server（见 scripts/lib/repo_paths.ps1），夹具同步。
    fs.mkdirSync(path.join(tpl, 'data', 'server'), { recursive: true })
    fs.writeFileSync(path.join(tpl, 'data', 'server', 'server.jar'), '')
    fs.writeFileSync(path.join(tpl, 'data', 'server', 'server.properties'),
      ['enable-rcon=true', 'server-ip=', 'rcon.port=25575', ''].join('\r\n'))
    // 刻意不放 scripts/deny-rcon-25575-in.ps1 —— "自检跑不起来"必须被当成"未验证"

    const runPanel = (args) => spawnSync('powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(tplScripts, 'start-panel.ps1'), '-DryRun', ...args],
      {
        encoding: 'utf8', cwd: tpl, timeout: 180000,
        // MC_NODE_EXE 指向"正在跑本测试的 node"：临时仓库根没有 .tools\node，
        // 不能指望 PATH 一定有 node。顺带证明覆盖项在真运行时确实生效。
        env: { ...process.env, MC_NODE_EXE: process.execPath, MC_PANEL_NO_SPAWN: '1' },
      })
    const strip = (s) => (s || '').replace(/\u001b\[[0-9;]*m/g, '')

    const rb = runPanel([])
    const outB = strip(rb.stdout) + strip(rb.stderr)
    if (!outB.includes('[0/4]')) console.error(outB)
    // ★ r12（2026-11-16，用户决策）：契约**反向** —— RCON 未验证时不再拦人。
    //   这个模板刻意不放 deny-rcon 脚本 ⇒ VerifyExitCode=-1 ⇒ 判据必然 block；
    //   旧契约是"在门禁处 exit 1、且不能到 [0/4]"，新契约是"打印警告、继续到 [0/4]"。
    //   模板里没有 release.ps1，所以它会停在构建段（exit 1），**这正说明它越过了 RCON 段**。
    check('r12 [行为] RCON 未验证 ⇒ 不阻断，继续到 [0/4] 构建段',
      outB.includes('[0/4]'),
      `→ status=${rb.status} 含[0/4]=${outB.includes('[0/4]')}`)
    check('r12 [行为] RCON 未验证 ⇒ 打印一行提示（不是"拒绝启动"）',
      outB.includes('[提示] RCON 暴露') && !outB.includes('拒绝启动'),
      `→ 提示=${outB.includes('[提示] RCON 暴露')} 拒绝启动=${outB.includes('拒绝启动')}`)
    check('r12 [行为] 提示里点明 25575 在 0.0.0.0 会被爆破、并指向 deny-rcon 脚本',
      /0\.0\.0\.0/.test(outB) && /爆破/.test(outB) && /deny-rcon-25575-in\.ps1/.test(outB),
      `→ 0.0.0.0=${/0\.0\.0\.0/.test(outB)} 爆破=${/爆破/.test(outB)} 脚本=${/deny-rcon-25575-in\.ps1/.test(outB)}`)
    check('r12 [行为] 自检脚本缺失被当成"无法判定"（-1），不静默当成已保护',
      outB.includes('找不到 RCON 自检脚本'),
      `→ ${(outB.split(/\r?\n/).find(l => l.includes('找不到 RCON 自检脚本')) || '').trim().slice(0, 120)}`)
    check('r12 [行为] 不再有逃生门参数（带 -AllowUnprotectedRcon 会被 PowerShell 拒绝）',
      (() => {
        const r = runPanel(['-AllowUnprotectedRcon'])
        const o = strip(r.stdout) + strip(r.stderr)
        return r.status !== 0 || /\[风险\]/.test(o) === false
      })(),
      '→ 传旧参数不应再出现"已生效"的风险声明')
    check('R7-1 [行为] 运行时真的用 MC_NODE_EXE 覆盖路径并打印版本+来源',
      outB.includes('来源=MC_NODE_EXE') && /版本=v?\d+\.\d+\.\d+/.test(outB),
      `→ ${(outB.split(/\r?\n/).find(l => l.includes('版本=')) || '').trim().slice(0, 160)}`)

    fs.rmSync(tpl, { recursive: true, force: true })
  }

  // ════════════════════════════════════════════════════════════
  // R7 第 5 项（行为证明）：Get-NodeCandidates 的**顺序**契约
  //   MC_NODE_EXE 覆盖 > PATH 上的 node > .tools\node*\node.exe > .tools\node.exe
  // 上面只断言了"覆盖项排第一"和"两种 .tools 布局都在列表里"，没断言 PATH 与
  // .tools 的先后。顺序错了（.tools 抢在 PATH 前）会静默用错版本的 node，
  // 正是第 5 项要根治的那类缺陷，所以这里真跑两次判据把它钉住。
  //   · 有 PATH：期望 [覆盖, PATH, .tools\node-v22.0.0, .tools\node.exe]
  //   · PATH 清空：期望 [覆盖, .tools\node-v22.0.0, .tools\node.exe]（降级可用）
  // ════════════════════════════════════════════════════════════
  {
    const ORDER_PROBE = `param([string]$NodeLib, [string]$TmpDir)
$ErrorActionPreference = 'Stop'
. $NodeLib
$out = @{}
$ov = Join-Path $TmpDir 'explicit-node.exe'
$out['with_path'] = @(Get-NodeCandidates -Root $TmpDir -Override $ov)
$pn = Get-Command -Name 'node' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -ne $pn -and $pn.Path) { $out['path_node'] = [string]$pn.Path } else { $out['path_node'] = '' }
$savedPath = $env:PATH
$env:PATH = ''
try { $out['no_path'] = @(Get-NodeCandidates -Root $TmpDir -Override $ov) } finally { $env:PATH = $savedPath }
ConvertTo-Json -InputObject $out -Depth 6 -Compress
`
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'r7ord-'))
    fs.mkdirSync(path.join(work, '.tools', 'node-v22.0.0'), { recursive: true })
    fs.writeFileSync(path.join(work, '.tools', 'node-v22.0.0', 'node.exe'), '')
    fs.writeFileSync(path.join(work, '.tools', 'node.exe'), '')

    const tmp = path.join(os.tmpdir(), `r7ord-${process.pid}-${Date.now()}.ps1`)
    fs.writeFileSync(tmp, ORDER_PROBE, 'utf8')
    const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmp,
      path.join(ROOT, 'scripts/lib/node_toolchain.ps1'), work], { encoding: 'utf8', cwd: ROOT })
    fs.rmSync(tmp, { force: true })
    const tail = (r.stdout || '').trim().split(/\r?\n/).pop() || ''
    let O = null
    try { O = JSON.parse(tail) } catch { /* 下面逐条 FAIL 会带出原始输出 */ }
    check('R7-5 [行为] 候选顺序探针在真 PowerShell 下出结论', O !== null,
      `→ status=${r.status} out=${tail.slice(0, 200)}${(r.stderr || '').slice(0, 200)}`)

    if (O) {
      const low = (s) => String(s || '').toLowerCase()
      const isTools = (p) => low(p).includes('.tools\\') || low(p).includes('.tools/')
      const withPath = O.with_path || []
      const noPath = O.no_path || []
      const pathIdx = O.path_node ? withPath.findIndex(p => low(p) === low(O.path_node)) : -1

      check('R7-5 [行为] 覆盖项（MC_NODE_EXE）永远是第一个候选',
        withPath.length > 0 && low(withPath[0]).endsWith('explicit-node.exe'),
        `→ ${JSON.stringify(withPath.map(p => path.basename(p)))}`)
      check('R7-5 [行为] 覆盖项之后还有别的来源（候选不止一条）',
        withPath.length > 2, `→ 候选数=${withPath.length}`)

      if (O.path_node) {
        const firstTools = withPath.findIndex(isTools)
        check('R7-5 [行为] PATH 上的 node 出现在候选里', pathIdx >= 0,
          `→ path_node=${O.path_node}`)
        check('R7-5 [行为] 顺序为 覆盖 > PATH > .tools（PATH 排在 .tools 之前）',
          pathIdx > 0 && firstTools > pathIdx,
          `→ pathIdx=${pathIdx} firstToolsIdx=${firstTools} 候选=${JSON.stringify(withPath.map(p => path.basename(p)))}`)
      } else {
        check('R7-5 [行为] 本机 PATH 无 node（记录事实，不当作通过）', false,
          '→ 无法断言 PATH 与 .tools 的相对顺序：本机 PATH 里没有 node')
      }

      check('R7-5 [行为] PATH 清空后仍能从 .tools 给出候选（降级可用，且只剩覆盖项+.tools）',
        noPath.length === 3 && noPath.filter(isTools).length === 2 &&
        low(noPath[0]).endsWith('explicit-node.exe'),
        `→ ${JSON.stringify(noPath.map(p => path.basename(p)))}`)
    }
    fs.rmSync(work, { recursive: true, force: true })
  }

console.log(`\n${fail === 0 ? 'ALL PASS' : 'HAS FAILURES'}: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
