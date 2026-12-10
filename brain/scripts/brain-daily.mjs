#!/usr/bin/env node
// 本机跑 Brain Daily：launchd 定时调起本脚本，等上游团队 brain 当天整理完、跑完开跑前准备，
// 再用本机的 Agent CLI（如 agy -p）执行 system/templates/daily-prompt.md 拼出的启动说明。
// 个人 Brain 由本机整理，读到的私聊与会议原文只留在本机。
// 本机的路径、命令与授权写在仓库外的 ~/.brain/config.json 的 daily 段（BRAIN_CONFIG 可改路径）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { brainConfigPath, root } from './brain-recall.mjs'

const stateDir = () => process.env.BRAIN_DAILY_DIR || path.join(os.homedir(), '.brain', 'daily')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 日期按 Asia/Singapore 计，和 Brain 其它日期一致
export function sgDate(now = new Date()) {
  return new Date(now.getTime() + 8 * 3_600_000).toISOString().slice(0, 10)
}

export function loadDailyConfig(file = brainConfigPath(), { requireAgent = true } = {}) {
  const config = JSON.parse(fs.readFileSync(file, 'utf8'))
  const daily = config?.daily
  if (requireAgent && !daily?.agent?.command) throw new Error(`${file} 缺少 daily.agent.command`)
  return {
    label: 'com.brain.daily',
    schedule: { hour: 10, minute: 0, weekdays: [1, 2, 3, 4, 5] },
    before: [],
    ...(daily ?? {}),
  }
}

// 上游：团队 brain 当天的整理（Multica autopilot）。跑完了直接开始；还在跑就等，等到上限仍没跑完照常开始并写明
export async function waitForUpstream(upstream, { date = sgDate(), pollMs = 300_000, run = execFileSync } = {}) {
  if (!upstream) return '未配置上游'
  const { cli, profile, workspaceId, autopilotId, name = '上游整理', maxMinutes = 40 } = upstream
  const deadline = Date.now() + maxMinutes * 60_000
  for (;;) {
    let todays
    try {
      const out = run(cli, ['--profile', profile, '--workspace-id', workspaceId, 'autopilot', 'runs', autopilotId, '--output', 'json'], { encoding: 'utf8' })
      const parsed = JSON.parse(out)
      const runs = Array.isArray(parsed) ? parsed : parsed.runs ?? []
      todays = runs.filter((r) => r.triggered_at && sgDate(new Date(r.triggered_at)) === date)
    } catch (error) {
      return `${name}状态读取失败（${String(error.message ?? error).split('\n')[0]}），照常开始；核对团队 brain 时以线上为准`
    }
    if (todays.length === 0) return `${name}今天没有运行记录，照常开始`
    const done = todays.find((r) => r.status === 'completed')
    if (done) {
      if (!done.issue_id) return `${name}今天已完成（${done.completed_at ?? '时间不明'}）`
      try {
        const issueOut = run(cli, ['--profile', profile, '--workspace-id', workspaceId, 'issue', 'get', done.issue_id, '--output', 'json'], { encoding: 'utf8' })
        const issue = JSON.parse(issueOut)
        const issueStatus = issue?.status ?? issue?.issue?.status
        if (issueStatus === 'done') return `${name}今天已完成（${done.completed_at ?? '时间不明'}，关联任务已完成）`
        if (issueStatus === 'cancelled') return `${name}今天的关联任务已取消，照常开始；核对团队 brain 时注意它今天未完成`
      } catch (error) {
        return `${name}关联任务状态读取失败（${String(error.message ?? error).split('\n')[0]}），照常开始；核对团队 brain 时以线上为准`
      }
      if (Date.now() >= deadline) return `${name}等了 ${maxMinutes} 分钟关联任务仍未完成，照常开始；核对团队 brain 时注意它可能还在写`
      await sleep(pollMs)
      continue
    }
    if (todays.some((r) => r.status === 'failed')) return `${name}今天运行失败，照常开始；核对团队 brain 时注意它今天没整理`
    if (Date.now() >= deadline) return `${name}等了 ${maxMinutes} 分钟仍未完成，照常开始；核对团队 brain 时注意它可能还在写`
    await sleep(pollMs)
  }
}

export function renderPrompt({ template, date, report, upstream, before, platform }) {
  return template
    .replaceAll('{{date}}', date)
    .replaceAll('{{report}}', report)
    .replaceAll('{{upstream}}', upstream)
    .replaceAll('{{before}}', before)
    .replaceAll('{{platform}}', platform)
}

function acquireLock(dir, runId = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`) {
  const lock = path.join(dir, 'lock')
  const ownerFile = path.join(lock, 'owner.json')
  try {
    fs.mkdirSync(lock)
  } catch {
    const age = Date.now() - fs.statSync(lock).mtimeMs
    if (age < 4 * 3_600_000) return null
    fs.rmSync(lock, { recursive: true, force: true })
    fs.mkdirSync(lock)
  }
  fs.writeFileSync(ownerFile, `${JSON.stringify({ runId, acquiredAt: new Date().toISOString() })}\n`)
  const release = () => {
    try {
      const current = fs.existsSync(ownerFile) ? JSON.parse(fs.readFileSync(ownerFile, 'utf8')) : null
      if (current?.runId && current.runId !== runId) return false
    } catch {}
    fs.rmSync(lock, { recursive: true, force: true })
    return true
  }
  release.runId = runId
  return release
}

function runBefore(commands = [], run = execFileSync) {
  const results = commands.map((command) => {
    try {
      run(command[0], command.slice(1), { encoding: 'utf8', stdio: 'pipe' })
      return `\`${path.basename(command.at(-1))}\` 完成`
    } catch (error) {
      return `\`${path.basename(command.at(-1))}\` 失败：${String(error.stderr || error.message).trim().split('\n').at(-1)}`
    }
  })
  return results.length ? results.join('；') : '无'
}

// 供外部调度器（如 T3 Code 定时任务）在开始前调用：加锁、等上游团队整理完成、跑开跑前准备，
// 并先写下不含 finishedAt 的 last-run.json，供看门狗识别运行中/中断状态。
export async function prepareDaily({
  now = false,
  runner = 'external',
  config = loadDailyConfig(brainConfigPath(), { requireAgent: false }),
  dir = stateDir(),
  date = sgDate(),
  startedAt = new Date().toISOString(),
  wait = waitForUpstream,
  run = execFileSync,
} = {}) {
  for (const sub of ['logs', 'reports', 'work']) fs.mkdirSync(path.join(dir, sub), { recursive: true })
  const release = acquireLock(dir)
  if (!release) return { status: 'skipped', reason: '上一次 Daily 还在跑，本次跳过', date }
  try {
    const upstream = now ? '手动立即运行，未等上游' : await wait(config.upstream, { date })
    const before = runBefore(config.before, run)
    const report = path.join(dir, 'reports', `${date}.md`)
    const status = { runId: release.runId, date, startedAt, report, upstream, before, runner }
    fs.writeFileSync(path.join(dir, 'last-run.json'), `${JSON.stringify(status, null, 2)}\n`)
    return { status: 'ready', ...status }
  } catch (error) {
    release()
    throw error
  }
}

// 供外部调度器在结束时调用：补齐 finishedAt / exitCode / reportWritten 并仅在锁归属同一次运行时写入与释放锁。
export function finishDaily({ exitCode = 0, runId = null, dir = stateDir(), date = sgDate(), finishedAt = new Date().toISOString() } = {}) {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'last-run.json')
  const lock = path.join(dir, 'lock')
  const ownerFile = path.join(lock, 'owner.json')
  let lockOwnerId = null
  if (fs.existsSync(ownerFile)) {
    try {
      lockOwnerId = JSON.parse(fs.readFileSync(ownerFile, 'utf8'))?.runId || null
    } catch {}
  }
  if (runId && lockOwnerId && lockOwnerId !== runId) {
    return { runId, skipped: true, reason: 'LOCK_OWNED_BY_ANOTHER_RUN', activeRunId: lockOwnerId }
  }
  let prev = {}
  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (parsed && (!runId ? (!parsed.finishedAt || parsed.date === date) : parsed.runId === runId)) prev = parsed
    } catch {}
  }
  if (runId && !prev.runId && fs.existsSync(file)) {
    try {
      const latest = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (latest?.runId && latest.runId !== runId) {
        return { runId, skipped: true, reason: 'SUPERSEDED_BY_NEWER_RUN', activeRunId: latest.runId }
      }
    } catch {}
  }
  const effectiveRunId = runId || prev.runId || null
  const effectiveDate = prev.date || date
  const report = prev.report || path.join(dir, 'reports', `${effectiveDate}.md`)
  const status = { ...prev, ...(effectiveRunId ? { runId: effectiveRunId } : {}), date: effectiveDate, report, finishedAt, exitCode, reportWritten: fs.existsSync(report) }
  fs.writeFileSync(file, `${JSON.stringify(status, null, 2)}\n`)
  if (!lockOwnerId || !effectiveRunId || lockOwnerId === effectiveRunId) {
    fs.rmSync(lock, { recursive: true, force: true })
  }
  return status
}

async function runDaily({ now = false } = {}) {
  const config = loadDailyConfig()
  const dir = stateDir()
  for (const sub of ['logs', 'reports', 'work']) fs.mkdirSync(path.join(dir, sub), { recursive: true })
  const release = acquireLock(dir)
  if (!release) {
    console.error('上一次 Daily 还在跑，本次跳过')
    return 0
  }
  const date = sgDate()
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const log = path.join(dir, 'logs', `${date}-${stamp}.log`)
  const report = path.join(dir, 'reports', `${date}.md`)
  const write = (line) => fs.appendFileSync(log, `[${new Date().toISOString()}] ${line}\n`)
  const status = { date, startedAt: new Date().toISOString(), log, report }
  try {
    const upstream = now ? '手动立即运行，未等上游' : await waitForUpstream(config.upstream, { date })
    write(`上游：${upstream}`)
    const beforeText = runBefore(config.before)
    write(`开跑前准备：${beforeText}`)
    const platform = config.platformFile ? fs.readFileSync(config.platformFile, 'utf8').trim() : '（未配置平台事项：对外一律只读）'
    const template = fs.readFileSync(path.join(root, 'system/templates/daily-prompt.md'), 'utf8')
    const prompt = renderPrompt({ template, date, report, upstream, before: beforeText, platform })
    fs.writeFileSync(path.join(dir, 'logs', `${date}-${stamp}.prompt.md`), prompt)
    write(`启动：${config.agent.command} ${(config.agent.args ?? []).join(' ')}`)
    const code = await new Promise((resolve) => {
      const out = fs.openSync(log, 'a')
      const child = spawn(config.agent.command, [...(config.agent.args ?? []), prompt], {
        cwd: path.join(dir, 'work'),
        stdio: ['ignore', out, out],
        env: process.env,
      })
      child.on('error', (error) => {
        write(`启动失败：${error.message}`)
        resolve(127)
      })
      child.on('close', (exitCode) => resolve(exitCode ?? 1))
    })
    write(`结束：exit ${code}${fs.existsSync(report) ? '' : '（没有写出报告）'}`)
    Object.assign(status, { finishedAt: new Date().toISOString(), exitCode: code, reportWritten: fs.existsSync(report), upstream })
    return code
  } finally {
    fs.writeFileSync(path.join(dir, 'last-run.json'), `${JSON.stringify(status, null, 2)}\n`)
    release()
  }
}

const escapeXml = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
export function renderPlist({ label, schedule, script, node = process.execPath, logDir, pathEnv }) {
  const intervals = schedule.weekdays
    .map((weekday) => `      <dict><key>Weekday</key><integer>${weekday}</integer><key>Hour</key><integer>${schedule.hour}</integer><key>Minute</key><integer>${schedule.minute}</integer></dict>`)
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key><string>${escapeXml(label)}</string>
    <key>ProgramArguments</key>
    <array>
      <string>${escapeXml(node)}</string>
      <string>${escapeXml(script)}</string>
      <string>run</string>
    </array>
    <key>StartCalendarInterval</key>
    <array>
${intervals}
    </array>
    <key>EnvironmentVariables</key>
    <dict>
      <key>PATH</key><string>${escapeXml(pathEnv)}</string>
      <key>HOME</key><string>${escapeXml(os.homedir())}</string>
    </dict>
    <key>StandardOutPath</key><string>${escapeXml(path.join(logDir, 'launchd.log'))}</string>
    <key>StandardErrorPath</key><string>${escapeXml(path.join(logDir, 'launchd.log'))}</string>
  </dict>
</plist>
`
}

function install() {
  const config = loadDailyConfig()
  const dir = stateDir()
  fs.mkdirSync(dir, { recursive: true })
  const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${config.label}.plist`)
  fs.mkdirSync(path.dirname(plist), { recursive: true })
  const pathEnv = [path.dirname(process.execPath), path.dirname(config.agent.command), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].filter((v, i, a) => a.indexOf(v) === i).join(':')
  fs.writeFileSync(plist, renderPlist({ label: config.label, schedule: config.schedule, script: fileURLToPath(import.meta.url), logDir: dir, pathEnv }))
  const domain = `gui/${process.getuid()}`
  try {
    execFileSync('launchctl', ['bootout', `${domain}/${config.label}`], { stdio: 'ignore' })
  } catch {}
  execFileSync('launchctl', ['bootstrap', domain, plist])
  console.log(`已安装 ${plist}：工作日 ${config.schedule.hour}:${String(config.schedule.minute).padStart(2, '0')}（本机时区）`)
}

function uninstall() {
  const config = loadDailyConfig(brainConfigPath(), { requireAgent: false })
  const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${config.label}.plist`)
  try {
    execFileSync('launchctl', ['bootout', `gui/${process.getuid()}/${config.label}`], { stdio: 'ignore' })
  } catch {}
  fs.rmSync(plist, { force: true })
  console.log(`已卸载 ${config.label}`)
}

function flagValue(args, name) {
  const idx = args.indexOf(name)
  return idx >= 0 ? args[idx + 1] : undefined
}

async function main(argv) {
  const [command, ...rest] = argv
  if (command === 'run') process.exitCode = await runDaily({ now: rest.includes('--now') })
  else if (command === 'prepare') {
    const result = await prepareDaily({ now: rest.includes('--now'), runner: flagValue(rest, '--runner') || 'external' })
    console.log(JSON.stringify(result, null, 2))
  } else if (command === 'finish') {
    const rawCode = flagValue(rest, '--exit-code')
    const exitCode = rawCode === undefined ? 0 : Number.parseInt(rawCode, 10)
    if (Number.isNaN(exitCode)) throw new Error(`无效的 --exit-code：${rawCode}`)
    const result = finishDaily({ exitCode, runId: flagValue(rest, '--run-id') || null })
    console.log(JSON.stringify(result, null, 2))
  } else if (command === 'install') install()
  else if (command === 'uninstall') uninstall()
  else if (command === 'status') {
    const file = path.join(stateDir(), 'last-run.json')
    console.log(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '还没有运行记录')
  } else {
    console.error('用法：node scripts/brain-daily.mjs run [--now] | prepare [--now] [--runner <name>] | finish [--exit-code <n>] [--run-id <id>] | install | uninstall | status')
    process.exitCode = 2
  }
}

const isMain = process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]))
if (isMain) await main(process.argv.slice(2))
