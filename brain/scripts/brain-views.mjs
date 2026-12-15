#!/usr/bin/env node
// 生成全局视图 views/active.md：按大现场分组、按 parent 逐层缩进的未结束现场，状态、证据日期、过期标记与需要 owner 关注的事项；新过期、持续过期与休眠现场各自单列在末尾，最后列出最久没复查的经验。
// 视图是派生物，不入库；需要掌握全局时按需运行。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { daysSince, defaults, isStale, lastEvidence, loadGraph, loadInstance, readRecallLog, recallLogPath, root, today } from './brain-recall.mjs'

const notesDue = 3 // 视图里列出的最久没复查的经验条数；Daily 每次从中核对（见 maintain.md）
const recallWindowDays = 30 // 统计经验页被想起频次的滚动窗口
const neverReviewedAgeDays = 90 // 从未复查过的经验页按 90 天计，保证默认优先于近期已复查页

// 统计近 N 天 recall 日志里各记忆页进入前 5 的次数；用于把高频经验页排到复查前列
export function recentRecallHits(days = recallWindowDays, logFile = recallLogPath(), now = today()) {
  const hits = new Map()
  const since = new Date(now.getTime() - days * 86_400_000).toISOString()
  for (const entry of readRecallLog({ since, file: logFile })) {
    if (entry.action === 'index' || !Array.isArray(entry.top)) continue
    for (const id of entry.top.slice(0, 5)) hits.set(id, (hits.get(id) ?? 0) + 1)
  }
  return hits
}

const parentId = (node) => String(node.meta.parent ?? '').match(/\[\[([^\]|#]+)/)?.[1]?.trim() ?? ''

// 上次 Daily 成功运行的日期：用来判断"新过期"（本窗内首次越过过期线，漏跑的日子也算进来）
function lastRunDate(baseRoot) {
  const file = path.join(baseRoot, 'state/automations/daily-maintenance.json')
  if (!fs.existsSync(file)) return null
  const value = JSON.parse(fs.readFileSync(file, 'utf8')).lastSuccessfulRunAt
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? new Date(`${value.slice(0, 10)}T00:00:00Z`) : null
}

export function buildActiveView(baseRoot = root, { logFile } = {}) {
  const graph = loadGraph(baseRoot)
  const instance = loadInstance(baseRoot)
  const ownerLabel = `需要 ${instance.owner.name}`
  const lastRun = lastRunDate(baseRoot)
  const scenes = [...graph.nodes.values()].filter((node) => node.kind === 'scenes')
  const children = new Map()
  for (const scene of scenes) {
    const parent = parentId(scene)
    if (!children.has(parent)) children.set(parent, [])
    children.get(parent).push(scene)
  }
  const isOpen = (scene) => scene.meta.status !== 'ended' && scene.meta.status !== 'dormant'
  // 子树里有未结束的现场才渲染：已结束或休眠的中间层保留成一行，否则它下面仍在进行的现场会断开
  const openBelow = new Map()
  const hasOpen = (scene) => {
    if (!openBelow.has(scene.id)) openBelow.set(scene.id, isOpen(scene) || (children.get(scene.id) ?? []).some(hasOpen))
    return openBelow.get(scene.id)
  }

  const lines = ['# 活跃现场（生成，勿手改）', '', `生成于 ${today().toISOString().slice(0, 10)}；证据超过 ${defaults.staleDays} 天标为过期；子现场按层级缩进，只有带标记（过期、${ownerLabel}、截止）的才附 summary；休眠现场列在末尾，不标过期、不附 summary。`, '']
  let active = 0
  let stale = 0
  const newlyStale = []
  const stillStale = []
  const needsOwner = []
  const shown = new Set()
  // depth 0 是大现场（标题行，附 summary）；更深的子现场按层级缩进成一行，带标记的才附 summary，控制视图体积
  const render = (scene, depth) => {
    const evidence = lastEvidence(scene, graph)
    const open = isOpen(scene)
    const isStaleScene = isStale(scene, graph)
    const fresh = isStaleScene && lastRun !== null && evidence !== '' && daysSince(evidence, lastRun) <= defaults.staleDays
    const needs = open && scene.meta.attention === instance.owner.attention
    const due = open && scene.meta.due_at ? `截止 ${scene.meta.due_at}` : ''
    const marks = [scene.meta.status, evidence ? `证据 ${evidence}` : '证据未知', fresh ? '新过期' : isStaleScene ? '过期' : '', needs ? ownerLabel : '', due].filter(Boolean)
    const summary = depth === 0 || isStaleScene || needs || due ? String(scene.meta.summary ?? '') : ''
    const text = `[[${scene.id}]]（${marks.join(' · ')}）${summary}`
    if (depth === 0) lines.push(`## ${text}`, '')
    else lines.push(`${'  '.repeat(depth - 1)}- ${text}`)
    shown.add(scene.id)
    if (open) active += 1
    if (isStaleScene) stale += 1
    if (fresh) newlyStale.push(scene.id)
    else if (isStaleScene) stillStale.push({ id: scene.id, evidence, age: daysSince(evidence) })
    if (needs) needsOwner.push(scene.id)
    const below = (children.get(scene.id) ?? []).filter(hasOpen)
    for (const child of below.sort((a, b) => lastEvidence(b, graph).localeCompare(lastEvidence(a, graph)) || a.id.localeCompare(b.id))) render(child, depth + 1)
  }
  const roots = scenes.filter((scene) => !parentId(scene) || !graph.nodes.has(parentId(scene)))
  for (const top of roots.filter(hasOpen).sort((a, b) => a.id.localeCompare(b.id))) {
    render(top, 0)
    if (lines.at(-1) !== '') lines.push('')
  }
  if (newlyStale.length > 0) lines.push('## 新过期', '', ...newlyStale.map((id) => `- [[${id}]]`), '')
  // 持续过期：首次过期时核对过却没有出路的现场，按证据从旧到新排，Daily 从最旧的开始轮流复查
  if (stillStale.length > 0) {
    stillStale.sort((a, b) => a.evidence.localeCompare(b.evidence) || a.id.localeCompare(b.id))
    lines.push('## 持续过期', '', ...stillStale.map((s) => `- [[${s.id}]]（证据 ${s.evidence} · 已 ${s.age} 天）`), '')
  }
  if (needsOwner.length > 0) lines.push(`## ${ownerLabel}`, '', ...needsOwner.map((id) => `- [[${id}]]`), '')
  // 休眠：没结束，但已核对过、当前没人需要盯；只列一行不附 summary，按证据从旧到新排，最旧的最先复查
  const dormant = scenes
    .filter((scene) => scene.meta.status === 'dormant' && !shown.has(scene.id))
    .sort((a, b) => lastEvidence(a, graph).localeCompare(lastEvidence(b, graph)) || a.id.localeCompare(b.id))
  if (dormant.length > 0) {
    const item = (scene) => `- [[${scene.id}]]（证据 ${lastEvidence(scene, graph) || '未知'}）`
    lines.push('## 休眠', '', ...dormant.map(item), '')
  }
  // 经验复查：结合近 30 天 recall 频次与距上次复查天数加权，高频且久未复查的经验优先；无日志时退化为未复查优先 + 日期最旧
  const reviewed = (note) => (/^\d{4}-\d{2}-\d{2}/.test(String(note.meta.reviewed_at ?? '')) ? String(note.meta.reviewed_at).slice(0, 10) : '')
  const notes = [...graph.nodes.values()].filter((node) => node.kind === 'notes')
  const effectiveLogFile = logFile ?? (path.resolve(baseRoot) === path.resolve(root) || process.env.BRAIN_RECALL_LOG ? recallLogPath() : null)
  const recallHits = effectiveLogFile ? recentRecallHits(recallWindowDays, effectiveLogFile) : new Map()
  const reviewPriority = (note) => {
    const rev = reviewed(note)
    const age = rev ? Math.max(0, daysSince(rev) ?? 0) : neverReviewedAgeDays
    const hits = recallHits.get(note.id) ?? 0
    return age * (1 + Math.log2(1 + hits))
  }
  const due = [...notes]
    .sort((a, b) => reviewPriority(b) - reviewPriority(a) || reviewed(a).localeCompare(reviewed(b)) || a.id.localeCompare(b.id))
    .slice(0, notesDue)
  if (due.length > 0) {
    const formatDue = (note) => {
      const status = reviewed(note) ? `上次复查 ${reviewed(note)}` : '未复查过'
      const hits = recallHits.get(note.id) ?? 0
      return `- [[${note.id}]]（${hits > 0 ? `${status} · 近 ${recallWindowDays} 天想起 ${hits} 次` : status}）`
    }
    lines.push('## 经验复查', '', ...due.map(formatDue), '')
  }
  const neverReviewed = notes.filter((note) => !reviewed(note)).length
  return { text: `${lines.join('\n').trimEnd()}\n`, active, stale, newlyStale: newlyStale.length, needsOwner: needsOwner.length, ownerName: instance.owner.name, dormant: dormant.length, notes: notes.length, neverReviewed }
}

const isMain = process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]))
if (isMain) {
  const view = buildActiveView()
  const file = path.join(root, 'views/active.md')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, view.text)
  console.log(
    `views/active.md：未结束现场 ${view.active} 个，其中过期 ${view.stale} 个（新过期 ${view.newlyStale} 个），需要 ${view.ownerName} ${view.needsOwner} 个；休眠 ${view.dormant} 个；经验 ${view.notes} 条（未复查过 ${view.neverReviewed} 条）；${(Buffer.byteLength(view.text) / 1024).toFixed(1)} KB`,
  )
}
