#!/usr/bin/env node
// Brain recall：按线索与意图想起相关的现场、经验、自我模型与出处。
// 直接命中三条通道（别名、摘要 / 检索描述、正文全文 IDF 并按页面长度折减），沿显式链接扩散一跳（按出度稀释、按平方和汇入），
// 再按意图加权，并按前几名实际命中的线索给出"直接记忆 / 部分记忆 / 仅关联"三档置信度。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const defaultInstance = {
  owner: { name: 'Owner', attention: 'owner' },
  scopes: ['personal', 'work'],
  liveSourceTypes: ['slack', 'jira', 'linear', 'feishu', 'notion', 'posthog'],
}

// 实例配置（根目录 brain.yaml）：换人或换团队只需改该文件，scripts/ 保持通用。
// 文件不存在时回退到通用默认值，用于空模板或最小测试夹具。
export function loadInstance(baseRoot = root) {
  const file = path.join(baseRoot, 'brain.yaml')
  if (!fs.existsSync(file)) {
    return {
      owner: { ...defaultInstance.owner },
      scopes: [...defaultInstance.scopes],
      liveSourceTypes: [...defaultInstance.liveSourceTypes],
    }
  }
  const raw = YAML.parse(fs.readFileSync(file, 'utf8')) ?? {}
  const owner = {
    name: typeof raw?.owner?.name === 'string' && raw.owner.name.trim() ? raw.owner.name.trim() : defaultInstance.owner.name,
    attention: typeof raw?.owner?.attention === 'string' && raw.owner.attention.trim() ? raw.owner.attention.trim() : defaultInstance.owner.attention,
  }
  const scopes = Array.isArray(raw?.scopes) && raw.scopes.length ? raw.scopes.map((s) => String(s).trim()).filter(Boolean) : [...defaultInstance.scopes]
  const liveSourceTypes = Array.isArray(raw?.live_source_types)
    ? raw.live_source_types.map((s) => String(s).trim()).filter(Boolean)
    : [...defaultInstance.liveSourceTypes]
  return { owner, scopes, liveSourceTypes }
}

export const defaults = {
  hops: 1,
  decay: 0.5,
  cutoff: 0.15, // 低于首位分数该比例的结果不输出
  sourceFactor: 0.5, // 出处是细节，默认弱于现场与经验
  endedFactor: 0.6, // 接续意图下对已结束现场降权
  textHit: 1.5, // 线索出现在摘要 / 检索描述 / 路径里
  bodyHit: 3, // 正文命中的满分（乘以 IDF 归一化值）
  minIdf: 0.35, // 过于常见的线索不走正文通道
  bodyLengthNorm: 0.3, // 正文命中按页面相对长度折减的力度（0 = 不折减，1 = 完全按长度比例）；0.2–0.5 在回归集上效果相近
  staleDays: 10, // 未结束现场的证据超过该天数视为过期
  minSpecificity: 0.2, // 别名 / 摘要命中按线索稀有度加权的下限
  // 置信度：看前 confidenceTop 名里单条记忆直接命中的线索。覆盖度 = 命中线索的信息量 / 全部线索的信息量；
  // 证据 = 命中线索的信息量之和（每条线索 0..1）。线索给得多会稀释覆盖度，所以证据够也算数
  confidenceTop: 3,
  directCoverage: 0.5,
  partialCoverage: 0.3,
  directEvidence: 1.2, // 至少两条线索命中且证据达到该值 → 直接记忆
  partialEvidence: 0.6, // 证据达到该值 → 至少是部分记忆
}

const kindBase = { scenes: 3, notes: 2.5, self: 2.5, sources: 2 }
const intentFactors = {
  continue: { scenes: 1.3, notes: 1, self: 1, sources: 1 },
  knowledge: { scenes: 0.7, notes: 1.5, self: 1.5, sources: 0.6 },
  history: { scenes: 1, notes: 0.8, self: 0.6, sources: 2 },
}
export const intents = Object.keys(intentFactors)

export function splitFrontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/)
  if (!match) return { meta: {}, body: text }
  try {
    const meta = YAML.parse(match[1])
    return { meta: meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {}, body: match[2] }
  } catch {
    return { meta: {}, body: match[2] }
  }
}

export function walk(relativeDir, baseRoot = root) {
  const absolute = path.join(baseRoot, relativeDir)
  if (!fs.existsSync(absolute)) return []
  return fs.readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const relative = path.posix.join(relativeDir, entry.name)
    return entry.isDirectory() ? walk(relative, baseRoot) : [relative]
  })
}

const isAscii = (value) => /^[\x00-\x7f]+$/.test(value)
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// ASCII 线索按词边界匹配，避免 "OB" 命中 "job"；中文直接子串匹配
export function mentions(lowerText, term) {
  const t = String(term).toLowerCase()
  if (t.length < 2) return false
  if (isAscii(t)) return new RegExp(`(^|[^a-z0-9_])${escapeRegExp(t)}([^a-z0-9_]|$)`).test(lowerText)
  return lowerText.includes(t)
}

// [[path|显示文字]] 只保留显示文字；纯路径链接是结构，由图承载，不参与全文匹配
const stripLinks = (text) => text.replace(/\[\[[^\]|]+(?:\|([^\]]*))?\]\]/g, (_, label) => label ?? '')

const metaText = (value) => {
  if (Array.isArray(value)) return value.map(metaText).join('\n')
  if (value && typeof value === 'object') return Object.values(value).map(metaText).join('\n')
  return value === null || value === undefined ? '' : String(value)
}

const graphs = new Map()
export function loadGraph(baseRoot = root) {
  if (graphs.has(baseRoot)) return graphs.get(baseRoot)
  const nodes = new Map()
  for (const kind of ['self', 'scenes', 'notes']) {
    for (const file of walk(kind, baseRoot)) {
      if (!file.endsWith('.md')) continue
      const { meta, body } = splitFrontmatter(fs.readFileSync(path.join(baseRoot, file), 'utf8'))
      nodes.set(file.slice(0, -3), { id: file.slice(0, -3), kind, meta, body })
    }
  }
  for (const file of walk('sources', baseRoot)) {
    if (!/\/records\/[^/]+\.md$/.test(file)) continue
    const { meta, body } = splitFrontmatter(fs.readFileSync(path.join(baseRoot, file), 'utf8'))
    nodes.set(file.slice(0, -3), { id: file.slice(0, -3), kind: 'sources', meta: { ...meta, summary: meta.title }, body })
  }

  const adjacency = new Map([...nodes.keys()].map((id) => [id, new Set()]))
  for (const node of nodes.values()) {
    const text = `${metaText(node.meta)}\n${node.body}`
    for (const [, target] of text.matchAll(/\[\[([^\]|#]+)/g)) {
      const id = target.trim().replace(/\.md$/, '')
      if (id === node.id || !nodes.has(id)) continue
      adjacency.get(node.id).add(id)
      adjacency.get(id).add(node.id)
    }
  }

  let aliasGroups = []
  const aliasFile = path.join(baseRoot, 'aliases.yaml')
  if (fs.existsSync(aliasFile)) {
    const parsed = YAML.parse(fs.readFileSync(aliasFile, 'utf8')) ?? []
    aliasGroups = (Array.isArray(parsed) ? parsed : []).filter(Array.isArray).map((group) => group.map(String))
  }
  const graph = { nodes, adjacency, aliasGroups }
  graphs.set(baseRoot, graph)
  return graph
}

const evidenceDate = (value) => {
  const text = String(value ?? '')
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : ''
}
// 证据日期：现场自己写的 last_evidence_at 与其链接的 record occurred_at 取较新者
export function lastEvidence(node, graph) {
  if (node.kind === 'sources') return evidenceDate(node.meta.occurred_at)
  const dates = [evidenceDate(node.meta.last_evidence_at)]
  for (const id of graph.adjacency.get(node.id) ?? []) {
    const neighbor = graph.nodes.get(id)
    if (neighbor?.kind === 'sources') dates.push(evidenceDate(neighbor.meta.occurred_at))
  }
  return dates.filter(Boolean).sort().at(-1) ?? ''
}

// "今天"按 Asia/Singapore（UTC+8）计：Brain 的日期都按 SG 记录（ingest.md）
export function today() {
  const fixed = process.env.BRAIN_TODAY
  if (fixed) return new Date(`${fixed}T00:00:00Z`)
  const sg = new Date(Date.now() + 8 * 3_600_000)
  return new Date(Date.UTC(sg.getUTCFullYear(), sg.getUTCMonth(), sg.getUTCDate()))
}
export const daysSince = (date, now = today()) =>
  date ? Math.floor((now - new Date(`${date}T00:00:00Z`)) / 86_400_000) : null

// 已结束与休眠的现场不标过期：前者不再接续，后者已核对过、等的是别人
export function isStale(node, graph, opts = defaults) {
  if (node.kind !== 'scenes' || node.meta.status === 'ended' || node.meta.status === 'dormant') return false
  const age = daysSince(lastEvidence(node, graph))
  return age !== null && age > opts.staleDays
}

// 具体编号：#123、PROJ-101、TICKET-202、repo#123
const isIdentifier = (cue) => /^(?:[\w.-]+)?#\d+$|^[A-Z][A-Z0-9]+-\d+$/.test(cue)

// 同义词表展开：线索与某组任一说法相同时，组内其它说法一并参与匹配；
// repo#123 这种写法同时按 #123 匹配（记忆里常写成"BFF #123"）
function expandCue(cue, aliasGroups) {
  const lower = cue.toLowerCase()
  const terms = new Set([cue])
  for (const group of aliasGroups) {
    if (group.some((term) => term.toLowerCase() === lower)) for (const term of group) terms.add(term)
  }
  const bare = cue.match(/^[\w.-]+(#\d+)$/)
  if (bare) terms.add(bare[1])
  return [...terms]
}

// 同一个概念的多种说法（中英文、同义词组、repo#123 与 #123）只算一条线索，避免重复计分并稀释覆盖度
function distinctCues(cues, aliasGroups) {
  const seen = new Set()
  const list = []
  for (const raw of cues) {
    const cue = String(raw).trim()
    if (cue.length < 2) continue
    const terms = expandCue(cue, aliasGroups)
    const keys = terms.map((term) => term.toLowerCase())
    if (keys.some((key) => seen.has(key))) continue
    for (const key of keys) seen.add(key)
    list.push({ cue, terms })
  }
  return list
}

export function recall({ cues, intent = 'continue', limit = 8, baseRoot = root, graph: givenGraph, ...overrides }) {
  const opts = { ...defaults, ...overrides }
  if (!intentFactors[intent]) throw new Error(`unknown intent ${intent}; use ${intents.join(' | ')}`)
  const graph = givenGraph ?? loadGraph(baseRoot)
  const { nodes, adjacency, aliasGroups } = graph
  const scores = new Map()
  const why = new Map()
  const add = (id, value, reason) => {
    scores.set(id, (scores.get(id) ?? 0) + value)
    if (!why.has(id) || value > why.get(id).value) why.set(id, { value, reason })
  }

  const all = [...nodes.values()]
  const lowerBody = (node) =>
    (node._lower ??= `${node.meta.summary ?? ''}\n${node.meta.when ?? ''}\n${stripLinks(node.body)}`.toLowerCase())
  // 正文越长越容易顺带提到线索：按相对长度折减正文命中（BM25 的长度修正，b = bodyLengthNorm；只罚长页，不奖短页）
  const bodyLength = (node) => (node._length ??= Array.from(lowerBody(node)).length)
  const averageLength = (graph._averageLength ??= all.reduce((sum, node) => sum + bodyLength(node), 0) / (all.length || 1))
  const lengthFactor = (node) => {
    const ratio = bodyLength(node) / (averageLength || 1)
    return Math.min(1, 1 / (1 - opts.bodyLengthNorm + opts.bodyLengthNorm * ratio))
  }
  const lowerHead = (node) => (node._head ??= `${node.meta.summary ?? ''} ${node.meta.when ?? ''} ${node.id}`.toLowerCase())
  const directCues = new Map()
  const ruleHits = new Set() // 经别名或摘要 / 检索描述命中的节点；正文顺带提到不算适用规则
  const cueInfo = new Map()
  const markDirect = (id, cue) => {
    if (!directCues.has(id)) directCues.set(id, new Set())
    directCues.get(id).add(cue)
  }

  const unknownIdentifiers = []
  const taskCues = new Set() // 命中自我模型别名的任务类型线索（bugfix、review…）
  const unmatchedCues = [] // 没有任何记忆提到的线索（不含编号，编号单独报告）
  const cueList = distinctCues(cues, aliasGroups)
  for (const { cue, terms } of cueList) {
    const bodyMatches = all.filter((node) => terms.some((term) => mentions(lowerBody(node), term)))
    // IDF 归一化到 0..1：线索越稀有越有指向性
    const idf = Math.log((all.length + 1) / (bodyMatches.length + 1)) / Math.log(all.length + 1)
    cueInfo.set(cue, idf)
    // 别名与摘要命中同样按稀有度加权：repo 名这类到处出现的线索不应把大现场顶到最前
    const specificity = Math.max(idf, opts.minSpecificity)
    let hit = bodyMatches.length > 0
    for (const node of all) {
      const aliases = (Array.isArray(node.meta.aliases) ? node.meta.aliases : []).map(String)
      if (aliases.some((alias) => terms.some((term) => alias.toLowerCase() === term.toLowerCase()))) {
        add(node.id, kindBase[node.kind] * specificity, `线索「${cue}」命中别名`)
        markDirect(node.id, cue)
        ruleHits.add(node.id)
        if (node.kind === 'self') taskCues.add(cue)
        hit = true
      } else if (terms.some((term) => mentions(lowerHead(node), term))) {
        add(node.id, opts.textHit * specificity, `线索「${cue}」见于摘要`)
        markDirect(node.id, cue)
        ruleHits.add(node.id)
        hit = true
      }
    }
    if (!hit) {
      if (isIdentifier(cue)) unknownIdentifiers.push(cue)
      else unmatchedCues.push(cue)
    }
    if (idf >= opts.minIdf) {
      for (const node of bodyMatches) {
        add(node.id, opts.bodyHit * idf * lengthFactor(node), `线索「${cue}」见于正文`)
        markDirect(node.id, cue)
      }
    }
  }

  // 沿显式链接扩散；连接越多的节点传给每个邻居的激活越弱（ACT-R 扇出效应）。
  // 多个邻居汇入同一节点时按平方和合并：出处很多的大现场不会只因链接多就压过真正命中的小现场
  let frontier = new Map(scores)
  for (let hop = 1; hop <= opts.hops; hop += 1) {
    const next = new Map()
    for (const [id, value] of frontier) {
      const neighbors = adjacency.get(id)
      const spread = (value * opts.decay) / Math.sqrt(neighbors.size || 1)
      for (const neighbor of neighbors) {
        next.set(neighbor, Math.hypot(next.get(neighbor) ?? 0, spread))
        if (!why.has(neighbor) || spread > why.get(neighbor).value) why.set(neighbor, { value: spread, reason: `经 ${id}` })
      }
    }
    for (const [id, value] of next) scores.set(id, (scores.get(id) ?? 0) + value)
    frontier = next
  }

  const factors = intentFactors[intent]
  // 任务类型线索（bugfix、review…）命中的规则页在"适用规则"里单独列出；
  // 只有 knowledge 意图是在找规则本身，其余意图下它们不占排序名额，也不参与置信度
  const listedApart = (id) => intent !== 'knowledge' && nodes.get(id).kind === 'self' && ruleHits.has(id)
  const ranked = [...scores.entries()]
    .filter(([id]) => !listedApart(id))
    .map(([id, value]) => {
      const node = nodes.get(id)
      let v = value * (factors[node.kind] ?? 1)
      if (node.kind === 'sources') v *= opts.sourceFactor
      if (intent === 'continue' && node.kind === 'scenes' && node.meta.status === 'ended') v *= opts.endedFactor
      if (node.meta.pinned === true) v *= 1.5
      return { node, value: v }
    })
    .sort((a, b) => b.value - a.value || a.node.id.localeCompare(b.node.id))
  const top = ranked[0]?.value ?? 0
  const matchedCues = (id) => [...(directCues.get(id) ?? [])].sort((a, b) => cueInfo.get(b) - cueInfo.get(a))
  const results = ranked
    .filter((r) => r.value >= top * opts.cutoff)
    .slice(0, limit)
    .map(({ node, value }) => ({
      id: node.id,
      kind: node.kind,
      value,
      summary: String(node.meta.summary ?? ''),
      status: node.meta.status ? String(node.meta.status) : '',
      evidence: node.kind === 'scenes' ? lastEvidence(node, graph) : '',
      stale: isStale(node, graph, opts),
      why: why.get(node.id)?.reason ?? '',
      matched: matchedCues(node.id),
    }))

  // 任务类型线索是用来选规则页的，不能证明 Brain 记得这件具体的事；只有 knowledge 意图下它才算证据
  const counts = (cue) => intent === 'knowledge' || !taskCues.has(cue)
  const evidenceCues = (r) => r.matched.filter(counts)
  const totalInfo = [...cueInfo.keys()].filter(counts).reduce((a, cue) => a + cueInfo.get(cue), 0) || 1
  const evidence = (r) => evidenceCues(r).reduce((a, cue) => a + cueInfo.get(cue), 0)
  const leading = results.slice(0, opts.confidenceTop)
  const best = leading.length ? Math.max(...leading.map((r) => evidence(r) / totalInfo)) : 0
  const isDirect = (r) =>
    evidence(r) / totalInfo >= opts.directCoverage || (evidenceCues(r).length >= 2 && evidence(r) >= opts.directEvidence)
  const isPartial = (r) => evidence(r) / totalInfo >= opts.partialCoverage || evidence(r) >= opts.partialEvidence
  // 问题点名了具体编号（PR、Jira、CS），而这些编号 Brain 里一个都没有：想起的只是相关内容，不是这件事本身
  const identifierCues = cueList.filter(({ cue }) => isIdentifier(cue))
  const namedButUnknown = identifierCues.length > 0 && unknownIdentifiers.length === identifierCues.length
  // 直接命中的自我模型规则页单独列出，不受排序截断影响：任务类型线索（bugfix、review…）应总能想起对应规则
  const rules = [...ruleHits]
    .filter((id) => nodes.get(id).kind === 'self' && nodes.get(id).meta.always !== true)
    .sort()
    .map((id) => ({ id, summary: String(nodes.get(id).meta.summary ?? '') }))
  return {
    results,
    rules,
    coverage: best,
    level: namedButUnknown ? 'associative' : leading.some(isDirect) ? 'direct' : leading.some(isPartial) ? 'partial' : 'associative',
    unknownIdentifiers,
    unmatchedCues,
  }
}

// 团队 brain（如 BD 团队 brain）的只读快照：团队的事实只记在那里，个人 Brain 不重复记，所以 recall 要一并搜。
// 配置放在仓库外的 ~/.brain/config.json（BRAIN_CONFIG 可改路径）：{"teamBrains": [{"name": "Team brain", "snapshot": "<快照 JSON>"}]}。
// 快照是 Multica `skill get --with-content` 的输出，另加 snapshot_fetched_at；只取 scenes / notes / teammates，归档与规则页不参与
export function brainConfigPath() {
  return process.env.BRAIN_CONFIG || path.join(os.homedir(), '.brain', 'config.json')
}

export function teamBrains(file = brainConfigPath()) {
  try {
    const config = JSON.parse(fs.readFileSync(file, 'utf8'))
    return (Array.isArray(config?.teamBrains) ? config.teamBrains : []).filter((t) => t && t.name && t.snapshot)
  } catch {
    return []
  }
}

const teamKinds = { scenes: 'scenes', notes: 'notes', teammates: 'notes' }
export function loadSnapshotGraph(file) {
  const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'))
  const nodes = new Map()
  for (const entry of Array.isArray(snapshot.files) ? snapshot.files : []) {
    const relative = String(entry?.path ?? '')
    const kind = teamKinds[relative.split('/')[0]]
    if (!kind || !relative.endsWith('.md') || typeof entry.content !== 'string') continue
    const { meta, body } = splitFrontmatter(entry.content)
    nodes.set(relative.slice(0, -3), { id: relative.slice(0, -3), kind, meta, body })
  }
  const adjacency = new Map([...nodes.keys()].map((id) => [id, new Set()]))
  for (const node of nodes.values()) {
    for (const [, target] of `${metaText(node.meta)}\n${node.body}`.matchAll(/\[\[([^\]|#]+)/g)) {
      const id = target.trim().replace(/\.md$/, '')
      if (id === node.id || !nodes.has(id)) continue
      adjacency.get(node.id).add(id)
      adjacency.get(id).add(node.id)
    }
  }
  return { graph: { nodes, adjacency, aliasGroups: [] }, fetchedAt: String(snapshot.snapshot_fetched_at ?? '') }
}

// 只列直接命中线索的团队页，经链接扩散来的关联不列，免得把个人结果淹没；快照读不到时照实报告，不影响个人 Brain 的结果
export function recallTeams({ cues, intent = 'continue', limit = 5, file = brainConfigPath() }) {
  return teamBrains(file).map(({ name, snapshot }) => {
    try {
      const { graph, fetchedAt } = loadSnapshotGraph(snapshot)
      const { results } = recall({ cues, intent, limit: limit * 3, graph })
      return { name, fetchedAt, results: results.filter((r) => r.matched.length > 0).slice(0, limit) }
    } catch (error) {
      return { name, fetchedAt: '', results: [], error: error.code === 'ENOENT' ? `快照不存在：${snapshot}` : String(error.message ?? error) }
    }
  })
}

// 全部现场、经验与自我模型的一行摘要：线索想不起来时，由 Agent 通读后按语义自行判断
export function index(baseRoot = root) {
  const order = ['scenes', 'notes', 'self']
  return [...loadGraph(baseRoot).nodes.values()]
    .filter((node) => order.includes(node.kind))
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.id.localeCompare(b.id))
    .map((node) => ({ id: node.id, kind: node.kind, status: node.meta.status ? String(node.meta.status) : '', summary: String(node.meta.summary ?? '') }))
}

// 真实查询日志：只在命令行入口记，函数调用（health、测试）不记，用来看 recall 的实际效果并给回归用例提供真实请求。
// 放在仓库外：多个 checkout 共用一份，也不给共用的主 checkout 留下未提交改动。BRAIN_RECALL_LOG 可改路径，设为 off 关闭
export function recallLogPath() {
  const configured = process.env.BRAIN_RECALL_LOG
  if (configured === 'off') return null
  return configured || path.join(os.homedir(), '.brain', 'recall-log.jsonl')
}

// 调用方：Agent 常常先 cd 到 Brain 再查，cwd 说明不了是谁、在哪件事里查的。按环境变量认出工具（可同时有多个，如 Multica 里跑的 Claude Code），
// 并记下会话与 cd 之前的目录，汇总时据此还原来源
const callerSigns = [
  ['multica', /^MULTICA_/],
  ['t3', /^T3CODE_/],
  ['claude-code', /^CLAUDECODE$/],
  ['codex', /^CODEX_/],
  ['antigravity', /^ANTIGRAVITY_/],
  ['cursor', /^CURSOR_(AGENT|TRACE_ID)$/],
]
export function describeCaller(env = process.env, cwd = process.cwd()) {
  const keys = Object.keys(env)
  const via = callerSigns.filter(([, sign]) => keys.some((key) => sign.test(key))).map(([name]) => name)
  const caller = { cwd, via }
  if (env.OLDPWD && env.OLDPWD !== cwd) caller.oldpwd = env.OLDPWD
  const session = env.CLAUDE_CODE_SESSION_ID || env.CODEX_THREAD_ID
  if (session) caller.session = session
  if (env.BRAIN_RECALL_FROM) caller.from = env.BRAIN_RECALL_FROM
  return caller
}

const inside = (dir, parent) => dir === parent || dir.startsWith(`${parent}${path.sep}`)
// 这次查询是从哪里发起的：显式的 from 优先；在 Brain 里查而 cd 之前在别的目录（不是 home，也不是 Brain 自己）时取那个目录；否则就是 cwd
export function originOf(entry, { brainRoot = root, home = os.homedir() } = {}) {
  if (entry.from) return entry.from
  const { cwd, oldpwd } = entry
  if (cwd && oldpwd && inside(cwd, brainRoot) && !inside(oldpwd, brainRoot) && oldpwd !== home && oldpwd !== path.parse(oldpwd).root) return oldpwd
  return cwd ?? '未知'
}

function logRecall(entry) {
  const file = recallLogPath()
  if (!file) return
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...describeCaller(), ...entry })}\n`)
  } catch {
    // 日志只是观测手段，写不进去（只读沙盒、磁盘满）不能让检索失败
  }
}

export function readRecallLog({ since, session, file = recallLogPath() } = {}) {
  if (!file || !fs.existsSync(file)) return []
  const entries = []
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      entries.push(JSON.parse(line))
    } catch {
      // 并发追加偶尔会留下半行，跳过
    }
  }
  return entries
    .filter((e) => !since || new Date(e.ts) > new Date(since))
    .filter((e) => !session || String(e.session ?? '').startsWith(session))
}

// 给纠正归类用：列出某个会话里每次查询想起了什么（前 5 名与单独列出的规则页），据此判断被违反的规则当时有没有被列出来
function renderSession(entries, session) {
  const queries = entries.filter((e) => !e.index)
  if (queries.length === 0) return `会话 ${session}：日志里没有查询记录（没查过 recall，或这次查询早于日志记录会话）`
  const lines = [`会话 ${session}：${queries.length} 次查询`]
  for (const e of queries) {
    lines.push(`- ${e.ts} [${e.level} · ${e.intent}] ${(e.cues ?? []).join(', ')}`)
    lines.push(`  前 5：${(e.top ?? []).join(' | ') || '无结果'}`)
    lines.push(`  规则页：${e.rules === undefined ? '未记录（早期日志）' : e.rules.join(' | ') || '无'}`)
  }
  return lines.join('\n')
}

const retryWindowMs = 10 * 60 * 1000

// 没有标准答案，只能给出"疑似没想起"的信号：没判为直接记忆，或同一会话（不知道会话时按同一目录）10 分钟内带着同一条线索又查了一次（结果不对、换线索重查）。
// 重查要求线索有重叠：同一会话接连查不同的事很常见，不算
export function summarizeRecallLog(entries, baseRoot = root) {
  const queries = entries.filter((e) => !e.index)
  const levels = { direct: 0, partial: 0, associative: 0 }
  const byCwd = {}
  const byOrigin = {}
  const byTool = {}
  const recalled = new Set()
  const suspects = []
  const sameCaller = (a, b) => (a.session || b.session ? a.session === b.session : a.cwd === b.cwd)
  queries.forEach((entry, at) => {
    levels[entry.level] = (levels[entry.level] ?? 0) + 1
    byCwd[entry.cwd] = (byCwd[entry.cwd] ?? 0) + 1
    const origin = originOf(entry, { brainRoot: baseRoot })
    byOrigin[origin] = (byOrigin[origin] ?? 0) + 1
    // 早期的日志没有记调用工具，单列为"未记录"，不和"没认出来"混在一起
    const tool = entry.via === undefined ? '未记录' : entry.via.join('+') || '未识别'
    byTool[tool] = (byTool[tool] ?? 0) + 1
    for (const id of entry.top ?? []) recalled.add(id)
    const cues = new Set((entry.cues ?? []).map((cue) => cue.toLowerCase()))
    const retried = queries
      .slice(at + 1)
      .some((e) => sameCaller(e, entry) && new Date(e.ts) - new Date(entry.ts) <= retryWindowMs && (e.cues ?? []).some((cue) => cues.has(cue.toLowerCase())))
    if (entry.level !== 'direct' || retried) suspects.push({ ...entry, origin, retried })
  })
  const neverRecalled = [...loadGraph(baseRoot).nodes.values()]
    .filter((n) => (n.kind === 'scenes' && n.meta.status !== 'ended') || n.kind === 'notes')
    .map((n) => n.id)
    .filter((id) => !recalled.has(id))
  return {
    queries: queries.length,
    indexLookups: entries.length - queries.length,
    from: entries[0]?.ts ?? null,
    to: entries.at(-1)?.ts ?? null,
    levels,
    byCwd,
    byOrigin,
    byTool,
    suspects,
    neverRecalled,
  }
}

const tally = (counts) => Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([name, n]) => `${name} ${n}`).join('；')

function renderRecallLog(summary) {
  if (summary.queries === 0) return 'recall 日志：窗口内没有查询记录'
  const pct = (n) => `${Math.round((n / summary.queries) * 100)}%`
  const { levels } = summary
  const lines = [
    `recall 日志：${summary.queries} 次查询（${summary.from} 至 ${summary.to}），直接记忆 ${pct(levels.direct)}、部分记忆 ${pct(levels.partial)}、仅关联 ${pct(levels.associative)}；--index 通览 ${summary.indexLookups} 次`,
    `按来源目录（cd 到 Brain 之前所在的目录）：${tally(summary.byOrigin)}`,
    `按调用工具：${tally(summary.byTool)}`,
    `疑似没想起 ${summary.suspects.length} 条（没判为直接记忆，或同一会话 10 分钟内带同一线索重查）；逐条判断 Brain 是否本该有：`,
  ]
  for (const s of summary.suspects) {
    const tags = [s.level, s.retried ? '重查' : ''].filter(Boolean).join(' · ')
    const missing = s.unmatched?.length ? `；未命中：${s.unmatched.join('、')}` : ''
    lines.push(`- ${s.ts} [${tags} · ${s.intent}] ${s.cues.join(', ')} → ${(s.top ?? []).slice(0, 3).join(' | ') || '无结果'}${missing}（${s.origin}）`)
  }
  lines.push(`窗口内没进过前 5 的未结束现场与经验：${summary.neverRecalled.length} 个（--json 看清单；窗口短时不说明问题）`)
  return lines.join('\n')
}

const levelText = {
  direct: '直接记忆',
  partial: '部分记忆：只有部分线索直接命中，展开前先核对是否同一件事',
  associative: '仅关联：没有找到直接记忆，下面只是相关联想；换线索或用 --index 通览摘要后仍没有，就如实说明 Brain 里没有',
}

function main(argv) {
  const args = [...argv]
  const take = (name) => {
    const at = args.indexOf(name)
    return at >= 0 ? args.splice(at, 2)[1] : undefined
  }
  const flag = (name) => {
    const at = args.indexOf(name)
    if (at >= 0) args.splice(at, 1)
    return at >= 0
  }
  const json = flag('--json')
  if (flag('--log')) {
    const session = take('--session')
    if (session) {
      const entries = readRecallLog({ since: take('--since'), session })
      console.log(json ? JSON.stringify(entries, null, 2) : renderSession(entries, session))
      return
    }
    const summary = summarizeRecallLog(readRecallLog({ since: take('--since') }))
    console.log(json ? JSON.stringify(summary, null, 2) : renderRecallLog(summary))
    return
  }
  if (flag('--index')) {
    logRecall({ index: true })
    const entries = index()
    if (json) console.log(JSON.stringify(entries, null, 2))
    else for (const e of entries) console.log(`- ${e.id}.md${e.status ? ` [${e.status}]` : ''} — ${e.summary}`)
    return
  }
  const intent = take('--intent') ?? 'continue'
  const limit = Number(take('--limit') ?? 8)
  const from = take('--from')
  // 不认识的参数不当线索：曾有调用方按别的工具的习惯传 --query / --top，整串被当成一条线索，查不到还污染日志
  const unknown = args.filter((arg) => /^--[a-z]/i.test(arg))
  if (unknown.length > 0) console.error(`不认识的参数：${unknown.join(' ')}。线索直接写在引号里，用逗号分隔`)
  const cues = args.join(' ').split(/[,，、]/).map((s) => s.trim()).filter(Boolean)
  if (unknown.length > 0 || cues.length === 0 || !intents.includes(intent) || !Number.isFinite(limit)) {
    console.error('用法：node scripts/brain-recall.mjs [--intent continue|knowledge|history] [--limit N] [--from <发起查询的目录>] [--json] "线索1, 线索2"')
    console.error('      node scripts/brain-recall.mjs --index [--json]   列出全部现场、经验与自我模型的一行摘要')
    console.error('      node scripts/brain-recall.mjs --log [--since <ISO 时间>] [--json]   汇总真实查询日志，列出疑似没想起的查询')
    console.error('      node scripts/brain-recall.mjs --log --session <会话 ID 或前缀> [--json]   列出某个会话每次查询想起的页与规则页（纠正归类用）')
    process.exitCode = 2
    return
  }
  const { results, rules, coverage, level, unknownIdentifiers, unmatchedCues } = recall({ cues, intent, limit })
  const teams = recallTeams({ cues, intent })
  const teamTop = teams.flatMap((t) => t.results.slice(0, 3).map((r) => `${t.name}:${r.id}`))
  logRecall({ ...(from ? { from } : {}), intent, cues, level, unmatched: unmatchedCues, unknownIds: unknownIdentifiers, top: results.slice(0, 5).map((r) => r.id), rules: rules.map((r) => r.id), ...(teamTop.length ? { teamTop } : {}) })
  if (json) {
    console.log(JSON.stringify({ intent, cues, level, coverage, unknownIdentifiers, unmatchedCues, results, rules, teams }, null, 2))
    return
  }
  console.log(levelText[level])
  if (unknownIdentifiers.length > 0) console.log(`Brain 里没有这些编号：${unknownIdentifiers.join('、')}`)
  if (level !== 'direct' && unmatchedCues.length > 0) {
    console.log(`没有记忆提到这些线索：${unmatchedCues.join('、')}；拆成更短的词或换个说法再试`)
  }
  for (const r of results) {
    const tags = [r.status, r.stale ? `过期·证据 ${r.evidence}` : r.evidence ? `证据 ${r.evidence}` : ''].filter(Boolean)
    const reason = r.matched.length > 0 ? `命中：${r.matched.join('、')}` : r.why
    console.log(`- ${r.id}.md${tags.length ? ` [${tags.join(' · ')}]` : ''} — ${r.summary.slice(0, 80)}（${reason}）`)
  }
  if (rules.length > 0) {
    console.log('本任务适用的规则页（需读取）：')
    for (const rule of rules) console.log(`- ${rule.id}.md — ${rule.summary.slice(0, 80)}`)
  }
  for (const team of teams) {
    if (team.error) {
      console.log(`${team.name}（团队）读不到：${team.error}`)
      continue
    }
    if (team.results.length === 0) continue
    const age = team.fetchedAt ? Math.floor((Date.now() - Date.parse(team.fetchedAt)) / 3_600_000) : null
    const freshness = age === null || Number.isNaN(age) ? '快照时间不明' : `快照 ${age} 小时前${age > 24 ? '，已过期，要最新状态就读线上' : ''}`
    console.log(`${team.name}（团队的事记在这里，${freshness}）：`)
    for (const r of team.results) {
      console.log(`- ${r.id}.md${r.status ? ` [${r.status}]` : ''} — ${r.summary.slice(0, 80)}（命中：${r.matched.join('、')}）`)
    }
  }
}

const isMain = process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]))
if (isMain) main(process.argv.slice(2))
