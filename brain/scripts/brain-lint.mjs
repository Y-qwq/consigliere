#!/usr/bin/env node
// Brain 结构检查：记忆单元 frontmatter、链接、出处生命周期、state / changes、AGENTS 登记与 recall 回归用例。
// 只证明结构；语义按 system/operations/verify.md 自审。
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'
import { intents, loadInstance, root } from './brain-recall.mjs'

export const hygieneLimits = { bulletChars: 300, sceneChars: 6000, noteChars: 8000, summaryChars: 100 }
// 只量叙述本身：链接路径与 URL 是出处，不算膨胀
export const narrative = (line) => line.replace(/\[\[[^\]]*\]\]/g, '').replace(/\]\([^)]*\)/g, ']').replace(/https?:\/\/\S+/g, '')

const recallAbilities = ['temporal', 'multi'] // 回归用例的能力标签；不写即普通的"找到那一页"
const datePattern = /^\d{4}-\d{2}-\d{2}$/
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/
const tokenPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const sceneStatuses = new Set(['active', 'waiting', 'blocked', 'dormant', 'ended'])
const sourceCompleteness = new Set(['complete', 'partial', 'reference', 'observed'])
// 纠正的归类（consolidate.md"纠正的归类"）：Brain 里没有 / 有但没想起 / 想起了没照做 / 判断不了
export const correctionTypes = new Set(['absent', 'not_recalled', 'not_applied', 'unknown'])
const ignoredRootEntries = new Set(['node_modules', 'views'])
const linkRoots = /^(self|scenes|notes|sources|system|changes)\//
const legacyPrefixes = /^(knowledge|projects)\//

// 每类记忆单元允许的 frontmatter 字段；未列出的字段视为旧 schema 回流
const fields = {
  self: { required: ['summary', 'when', 'budget_chars'], optional: ['scope', 'always', 'aliases'] },
  notes: { required: ['summary', 'when'], optional: ['scope', 'aliases', 'pinned', 'budget_chars', 'reviewed_at'] },
  scenes: {
    required: ['summary', 'status'],
    optional: ['parent', 'aliases', 'owner', 'last_evidence_at', 'attention', 'due_at', 'scope', 'when', 'budget_chars'],
  },
}

export function read(relativePath, baseRoot = root) {
  return fs.readFileSync(path.join(baseRoot, relativePath), 'utf8')
}

export function walk(relativeDir, baseRoot = root) {
  const absolute = path.join(baseRoot, relativeDir)
  if (!fs.existsSync(absolute)) return []
  return fs.readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const relative = path.posix.join(relativeDir, entry.name)
    return entry.isDirectory() ? walk(relative, baseRoot) : [relative]
  })
}

export function parseFrontmatter(relativePath, text) {
  const opening = text.match(/^---\r?\n/)
  if (!opening) throw new Error(`${relativePath}: missing frontmatter`)
  const rest = text.slice(opening[0].length)
  const closing = rest.match(/^---[ \t]*(?:\r?\n|$)/m)
  if (!closing) throw new Error(`${relativePath}: unclosed frontmatter`)
  let attributes
  try {
    attributes = YAML.parse(rest.slice(0, closing.index))
  } catch (error) {
    throw new Error(`${relativePath}: invalid frontmatter: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) {
    throw new Error(`${relativePath}: frontmatter must be a YAML mapping`)
  }
  return { attributes, body: rest.slice(closing.index + closing[0].length), truncated: truncatedScalars(rest.slice(0, closing.index)) }
}

// 未加引号的值里出现 ` #` 时，YAML 把后半段当成注释丢掉，解析结果比原文短（如 `summary: …PR #7485 已合入` 只剩"…PR"）。
// 返回被截断的字段名，交给 lint 报错；修法是给整个值加引号。
function truncatedScalars(source) {
  const fields = []
  YAML.visit(YAML.parseDocument(source), {
    Scalar(_, node, path) {
      if (node.type !== 'PLAIN' || !node.range) return
      const lineEnd = source.indexOf('\n', node.range[1])
      if (!/^[ \t]+#/.test(source.slice(node.range[1], lineEnd === -1 ? undefined : lineEnd))) return
      const pair = [...path].reverse().find((item) => YAML.isPair(item))
      if (pair?.key === node) return
      fields.push(String(pair?.key ?? node.value))
    },
  })
  return fields
}

const codePoints = (value) => Array.from(String(value ?? '')).length
const nonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0
const isDate = (value) => typeof value === 'string' && datePattern.test(value)
const stringArray = (value) => Array.isArray(value) && value.every(nonEmptyString)
const wikilinks = (text) => [...text.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g)].map((m) => m[1].trim())

// 单一数据卫生定义源，供 brain-lint 脏文件提醒与 brain-health 报告共用
export function checkUnitHygiene(kind, file, attributes, body) {
  const warnings = []
  const id = file.replace(/\.md$/, '')
  const summaryLen = codePoints(attributes.summary)
  if (summaryLen > hygieneLimits.summaryChars) {
    warnings.push({ file, id, kind: 'long_summary', message: `summary ${summaryLen} 字（> ${hygieneLimits.summaryChars}）` })
  }
  if (kind === 'scenes') {
    for (const line of body.split('\n')) {
      if (!/^\s*[-*] /.test(line)) continue
      const len = codePoints(narrative(line))
      if (len > hygieneLimits.bulletChars) {
        const preview = line.trim().slice(0, 36).replace(/\s+/g, ' ')
        warnings.push({ file, id, kind: 'oversized_bullet', message: `bullet ${len} 字（> ${hygieneLimits.bulletChars}）：${preview}…` })
      }
    }
    const bodyLen = codePoints(body)
    if (attributes.budget_chars === undefined && bodyLen > hygieneLimits.sceneChars) {
      warnings.push({ file, id, kind: 'oversized_scene', message: `现场正文 ${bodyLen} 字（> ${hygieneLimits.sceneChars}）` })
    }
    if (attributes.status !== 'ended' && !/^## 下一步/m.test(body) && !/^## 子现场/m.test(body)) {
      warnings.push({ file, id, kind: 'open_without_next', message: '未结束现场缺少 ## 下一步' })
    }
  } else if (kind === 'notes') {
    const bodyLen = codePoints(body)
    if (attributes.budget_chars === undefined && bodyLen > hygieneLimits.noteChars) {
      warnings.push({ file, id, kind: 'oversized_note', message: `经验正文 ${bodyLen} 字（> ${hygieneLimits.noteChars}）` })
    }
  }
  return warnings
}

// 列出当前工作区未提交/新增的文件（相对 baseRoot 的路径），兼容独立仓库与 monorepo 子目录；非 git 仓库返回 null
export function dirtyFiles(baseRoot = root) {
  try {
    const prefix = execFileSync('git', ['rev-parse', '--show-prefix'], {
      cwd: baseRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const out = execFileSync('git', ['status', '--porcelain', '-uall', '--', '.'], {
      cwd: baseRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const files = new Set()
    for (const line of out.split('\n')) {
      if (!line || line.length < 4) continue
      let target = line.slice(3).trim()
      if (target.includes(' -> ')) target = target.split(' -> ').at(-1)
      if (target.startsWith('"') && target.endsWith('"')) target = target.slice(1, -1)
      if (prefix && target.startsWith(prefix)) target = target.slice(prefix.length)
      if (target) files.add(target)
    }
    return files
  } catch {
    return null
  }
}

function checkUnit(kind, file, attributes, body, errors, exists, instance) {
  const scopes = new Set(instance.scopes)
  const spec = fields[kind]
  for (const key of spec.required) {
    if (attributes[key] === undefined || attributes[key] === null || attributes[key] === '') {
      errors.push(`${file}: missing frontmatter ${key}`)
    }
  }
  const allowed = new Set([...spec.required, ...spec.optional])
  for (const key of Object.keys(attributes)) {
    if (!allowed.has(key)) errors.push(`${file}: unknown frontmatter ${key}`)
  }
  if (attributes.summary !== undefined && !nonEmptyString(attributes.summary)) errors.push(`${file}: summary must be a string`)
  if (attributes.when !== undefined && !nonEmptyString(attributes.when)) errors.push(`${file}: when must be a string`)
  if (attributes.scope !== undefined && !scopes.has(attributes.scope)) errors.push(`${file}: invalid scope ${attributes.scope}`)
  if (attributes.aliases !== undefined && !stringArray(attributes.aliases)) errors.push(`${file}: aliases must be a string array`)
  if (attributes.pinned !== undefined && attributes.pinned !== true) errors.push(`${file}: pinned must be true when present`)
  if (attributes.always !== undefined && attributes.always !== true) errors.push(`${file}: always must be true when present`)
  if (attributes.budget_chars !== undefined) {
    if (!Number.isInteger(attributes.budget_chars) || attributes.budget_chars <= 0) {
      errors.push(`${file}: budget_chars must be a positive integer`)
    } else if (codePoints(body) > attributes.budget_chars) {
      errors.push(`${file}: ${codePoints(body)} chars exceeds budget ${attributes.budget_chars}`)
    }
  }
  if (kind === 'notes' && attributes.reviewed_at !== undefined && !isDate(attributes.reviewed_at)) errors.push(`${file}: reviewed_at must be YYYY-MM-DD`)
  if (kind !== 'scenes') return

  if (attributes.status !== undefined && !sceneStatuses.has(attributes.status)) {
    errors.push(`${file}: invalid status ${attributes.status}`)
  }
  for (const key of ['last_evidence_at', 'due_at']) {
    if (attributes[key] !== undefined && !isDate(attributes[key])) errors.push(`${file}: ${key} must be YYYY-MM-DD`)
  }
  if (attributes.owner !== undefined && !nonEmptyString(attributes.owner)) errors.push(`${file}: owner must be a string`)
  if (attributes.attention !== undefined && attributes.attention !== instance.owner.attention) {
    errors.push(`${file}: attention must be ${instance.owner.attention} when present`)
  }
  // 休眠只用于没人需要盯的事：需要 owner 关注或带截止日期的现场不能休眠
  if (attributes.status === 'dormant' && (attributes.attention !== undefined || attributes.due_at !== undefined)) {
    errors.push(`${file}: dormant scene must not carry attention or due_at`)
  }
  if (attributes.parent !== undefined) {
    const parent = typeof attributes.parent === 'string' ? attributes.parent.match(/^\[\[(scenes\/[^\]|#]+)\]\]$/)?.[1] : null
    if (!parent) errors.push(`${file}: parent must be a [[scenes/...]] link`)
    else if (!exists(`${parent}.md`)) errors.push(`${file}: parent ${parent} does not exist`)
    else if (`${parent}.md` === file) errors.push(`${file}: parent must not be itself`)
  }
  const hasSource = wikilinks(body).some((target) => target.startsWith('sources/')) || /https?:\/\/\S+/.test(body)
  if (!hasSource) errors.push(`${file}: scene must cite at least one source (sources/ link or URL)`)
}

// 每条纠正：type 必填；没想起与没照做必须指明是哪一页（rule，写法同 [[链接]]、不带 .md），以便按页累计次数决定升级；
// read 只用于没照做，区分"列出了但没读"（false）与"读了没照做"（true）
function correctionErrors(file, corrections, baseRoot) {
  if (!Array.isArray(corrections) || corrections.length === 0) return [`${file}: corrections must be a non-empty list`]
  const errors = []
  for (const [at, item] of corrections.entries()) {
    const where = `${file}: corrections[${at}]`
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`${where} must be a mapping`)
      continue
    }
    for (const key of Object.keys(item)) if (!['type', 'rule', 'read'].includes(key)) errors.push(`${where} unknown field ${key}`)
    if (!correctionTypes.has(item.type)) errors.push(`${where} invalid type ${item.type}`)
    if ((item.type === 'not_recalled' || item.type === 'not_applied') && !item.rule) errors.push(`${where} ${item.type} needs rule`)
    if (item.rule !== undefined) {
      const rule = String(item.rule).replace(/\.md$/, '')
      if (!/^(self|notes|scenes)\//.test(rule) || !fs.existsSync(path.join(baseRoot, `${rule}.md`))) errors.push(`${where} rule not found: ${item.rule}`)
    }
    if (item.read !== undefined && (item.type !== 'not_applied' || typeof item.read !== 'boolean')) errors.push(`${where} read is a boolean for not_applied only`)
  }
  return errors
}

export function lintBrain(baseRoot = root) {
  const errors = []
  const warnings = []
  const exists = (relativePath) => fs.existsSync(path.join(baseRoot, relativePath))
  let instance = loadInstance(baseRoot)
  if (exists('brain.yaml')) {
    try {
      const doc = YAML.parse(read('brain.yaml', baseRoot))
      if (!doc || typeof doc !== 'object' || doc.version !== 1) errors.push('brain.yaml: needs version 1')
      if (!nonEmptyString(doc?.owner?.name)) errors.push('brain.yaml: owner.name must be a non-empty string')
      if (!nonEmptyString(doc?.owner?.attention) || !tokenPattern.test(doc.owner.attention)) {
        errors.push('brain.yaml: owner.attention must be a lowercase slug')
      }
      if (!stringArray(doc?.scopes) || doc.scopes.length === 0 || !doc.scopes.every((s) => tokenPattern.test(s))) {
        errors.push('brain.yaml: scopes must be a non-empty list of lowercase slugs')
      }
      if (doc?.live_source_types !== undefined && (!stringArray(doc.live_source_types) || !doc.live_source_types.every((s) => tokenPattern.test(s)))) {
        errors.push('brain.yaml: live_source_types must be a list of lowercase slugs')
      }
    } catch (error) {
      errors.push(`brain.yaml: invalid YAML: ${error.message}`)
      instance = { owner: { name: 'Owner', attention: 'owner' }, scopes: ['personal', 'work'], liveSourceTypes: [] }
    }
  }
  const liveSourceTypes = new Set(instance.liveSourceTypes)
  const artifactPattern = new RegExp(`^sources/(${instance.scopes.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})/[^/]+/artifacts/[^/]+\\.md$`)
  const units = { self: [], scenes: [], notes: [] }

  for (const kind of Object.keys(units)) {
    for (const file of walk(kind, baseRoot).sort()) {
      if (path.posix.basename(file).startsWith('.')) continue
      if (path.posix.dirname(file) !== kind) {
        errors.push(`${file}: ${kind}/ must stay flat; use links instead of subdirectories`)
        continue
      }
      if (!slugPattern.test(path.posix.basename(file))) {
        errors.push(`${file}: file name must be a lowercase kebab-case .md slug`)
        continue
      }
      let parsed
      try {
        parsed = parseFrontmatter(file, read(file, baseRoot))
      } catch (error) {
        errors.push(error.message)
        continue
      }
      for (const field of parsed.truncated) errors.push(`${file}: ${field} is cut at " #" as a YAML comment; quote the whole value`)
      checkUnit(kind, file, parsed.attributes, parsed.body, errors, exists, instance)
      warnings.push(...checkUnitHygiene(kind, file, parsed.attributes, parsed.body))
      units[kind].push({ file, ...parsed })
    }
  }
  const alwaysSelf = new Set(units.self.filter((u) => u.attributes.always === true).map((u) => u.file))

  // 同义词表
  if (exists('aliases.yaml')) {
    let groups
    try {
      groups = YAML.parse(read('aliases.yaml', baseRoot)) ?? []
    } catch (error) {
      errors.push(`aliases.yaml: invalid YAML: ${error.message}`)
      groups = []
    }
    if (!Array.isArray(groups)) errors.push('aliases.yaml: must be a list of synonym groups')
    else {
      const seen = new Map()
      groups.forEach((group, index) => {
        if (!stringArray(group) || group.length < 2) {
          errors.push(`aliases.yaml: group ${index + 1} must list at least two strings`)
          return
        }
        for (const term of group) {
          const key = term.toLowerCase()
          if (seen.has(key)) errors.push(`aliases.yaml: "${term}" appears in groups ${seen.get(key)} and ${index + 1}`)
          else seen.set(key, index + 1)
        }
      })
    }
  }

  // 出处：record / artifact 生命周期
  const sourceFiles = walk('sources', baseRoot)
  const recordFiles = sourceFiles.filter((file) => /^sources\/[^/]+\/[^/]+\/records\/[^/]+\.md$/.test(file)).sort()
  const artifactFiles = sourceFiles.filter((file) => /^sources\/[^/]+\/[^/]+\/artifacts\/[^/]+\.md$/.test(file)).sort()
  for (const file of sourceFiles) {
    if (!recordFiles.includes(file) && !artifactFiles.includes(file) && !path.posix.basename(file).startsWith('.')) {
      errors.push(`${file}: sources/ only holds <namespace>/<type>/records|artifacts/*.md`)
    }
  }
  const recordIds = new Map()
  const artifactOwners = new Map()
  for (const file of recordFiles) {
    let parsed
    try {
      parsed = parseFrontmatter(file, read(file, baseRoot))
    } catch (error) {
      errors.push(error.message)
      continue
    }
    for (const field of parsed.truncated) errors.push(`${file}: ${field} is cut at " #" as a YAML comment; quote the whole value`)
    const { attributes } = parsed
    const [, namespace, sourceType] = file.split('/')
    for (const field of ['id', 'namespace', 'source_type', 'title', 'occurred_at', 'captured_at', 'completeness']) {
      if (!attributes[field]) errors.push(`${file}: missing frontmatter ${field}`)
    }
    if (attributes.namespace !== namespace) errors.push(`${file}: namespace does not match path`)
    if (attributes.source_type !== sourceType) errors.push(`${file}: source_type does not match path`)
    if (attributes.completeness && !sourceCompleteness.has(attributes.completeness)) {
      errors.push(`${file}: invalid completeness ${attributes.completeness}`)
    }
    if (liveSourceTypes.has(sourceType) && attributes.artifact) errors.push(`${file}: live source must not own an artifact`)
    if (attributes.history_only !== undefined && attributes.history_only !== true) errors.push(`${file}: history_only must be true when present`)
    if (attributes.corrections !== undefined) errors.push(...correctionErrors(file, attributes.corrections, baseRoot))
    if (attributes.id && recordIds.has(attributes.id)) {
      errors.push(`${file}: duplicate id ${attributes.id} also used by ${recordIds.get(attributes.id)}`)
    } else if (attributes.id) recordIds.set(attributes.id, file)
    if (attributes.artifact) {
      if (typeof attributes.artifact !== 'string' || !artifactPattern.test(attributes.artifact)) {
        errors.push(`${file}: invalid artifact path ${attributes.artifact}`)
      } else if (!exists(attributes.artifact)) {
        errors.push(`${file}: missing artifact ${attributes.artifact}`)
      } else if (artifactOwners.has(attributes.artifact)) {
        errors.push(`${file}: artifact also owned by ${artifactOwners.get(attributes.artifact)}`)
      } else artifactOwners.set(attributes.artifact, file)
    }
  }
  for (const file of artifactFiles) {
    if (fs.statSync(path.join(baseRoot, file)).size === 0) errors.push(`${file}: empty artifact`)
    if (!artifactOwners.has(file)) errors.push(`${file}: no source record owns artifact`)
  }

  // state：只放运行游标、retry 与运行日志，不放来源正文
  for (const file of walk('state', baseRoot).filter((f) => f.endsWith('.json'))) {
    try {
      const text = read(file, baseRoot)
      JSON.parse(text)
      if (text.length > 32_000) errors.push(`${file}: runtime state exceeds 32 KB`)
      if (/"(?:messages|transcript|content|body)"\s*:/.test(text)) errors.push(`${file}: runtime state contains persisted source content`)
    } catch (error) {
      errors.push(`${file}: invalid JSON: ${error.message}`)
    }
  }

  // changes：每日一文件
  for (const file of walk('changes', baseRoot).filter((f) => f.endsWith('.md') && !f.startsWith('changes/legacy/'))) {
    if (!/^changes\/\d{4}\/\d{2}\/\d{4}-\d{2}-\d{2}\.md$/.test(file)) errors.push(`${file}: invalid daily change path`)
    const text = read(file, baseRoot)
    for (const heading of ['## Added', '## Updated', '## Deleted', '## Deferred', '## Verification']) {
      if (!text.includes(heading)) errors.push(`${file}: missing ${heading}`)
    }
  }

  // AGENTS：根目录登记、operation 登记、Bootstrap
  let agents = ''
  try {
    agents = read('AGENTS.md', baseRoot)
  } catch (error) {
    errors.push(`AGENTS.md: ${error.message}`)
  }
  if (!/Brain root/.test(agents)) errors.push('AGENTS.md: must declare the Brain root that relative paths anchor to')
  const layout = agents.match(/## Layout\n([\s\S]*?)\n## /)?.[1] ?? ''
  const declared = new Set(
    layout
      .split('\n')
      .filter((line) => /^\| `/.test(line))
      .flatMap((line) => [...line.split('|')[1].matchAll(/`([^`]+)`/g)].map((m) => m[1].split('/')[0])),
  )
  if (declared.size === 0) errors.push('AGENTS.md: Layout must declare root entries')
  for (const entry of fs.readdirSync(baseRoot)) {
    if (entry.startsWith('.') || ignoredRootEntries.has(entry)) continue
    if (!declared.has(entry)) errors.push(`${entry}: root entry is not declared in AGENTS Layout`)
  }
  const operationBlock = agents.match(/## Operations\n([\s\S]*?)\n## /)?.[1] ?? ''
  const referenced = [...operationBlock.matchAll(/`(system\/operations\/[^`]+\.md)`/g)].map((m) => m[1])
  for (const ref of referenced) if (!exists(ref)) errors.push(`AGENTS.md: missing operation ${ref}`)
  for (const file of walk('system/operations', baseRoot).filter((f) => f.endsWith('.md'))) {
    const count = referenced.filter((ref) => ref === file).length
    if (count === 0) errors.push(`${file}: missing AGENTS operation registration`)
    if (count > 1) errors.push(`${file}: duplicate AGENTS operation registration`)
  }
  const bootstrap = agents.match(/## Bootstrap\n([\s\S]*?)\n## /)?.[1] ?? ''
  if (!bootstrap.includes('scripts/brain-recall.mjs')) errors.push('AGENTS.md: bootstrap must call scripts/brain-recall.mjs')
  const bootSelf = new Set([...bootstrap.matchAll(/读取 `(self\/[^`]+\.md)`：常驻/g)].map((m) => m[1]))
  for (const file of bootSelf) if (!alwaysSelf.has(file)) errors.push(`${file}: AGENTS bootstrap page lacks always: true`)
  for (const file of alwaysSelf) if (!bootSelf.has(file)) errors.push(`${file}: always page is missing from AGENTS bootstrap`)

  // recall 回归用例：结构合法且目标存在（命中率由 npm test 检查）
  const caseFile = 'system/checks/recall.yaml'
  let recallCases = []
  if (!exists(caseFile)) errors.push(`${caseFile}: missing recall regression cases`)
  else {
    let doc
    try {
      doc = YAML.parse(read(caseFile, baseRoot))
    } catch (error) {
      errors.push(`${caseFile}: invalid YAML: ${error.message}`)
    }
    if (doc && (doc.version !== 1 || !Array.isArray(doc.cases))) errors.push(`${caseFile}: needs version 1 and a cases array`)
    recallCases = Array.isArray(doc?.cases) ? doc.cases : []
    recallCases.forEach((c, index) => {
      const label = `${caseFile}: case ${index + 1}`
      if (!nonEmptyString(c?.q)) errors.push(`${label}: missing q`)
      if (!stringArray(c?.cues) || c.cues.length === 0) errors.push(`${label}: cues must be a non-empty string array`)
      if (c?.intent !== undefined && !intents.includes(c.intent)) errors.push(`${label}: invalid intent ${c.intent}`)
      if (!nonEmptyString(c?.set)) errors.push(`${label}: missing set`)
      if (c?.negative === true) {
        if (c.expect !== undefined) errors.push(`${label}: negative case must not expect targets`)
        return
      }
      if (c?.ability !== undefined && !recallAbilities.includes(c.ability)) errors.push(`${label}: invalid ability ${c.ability}`)
      // 跨页用例：答案分散在几页里，expect_all 列出的每一页都要想起；与 expect（任一即可）二选一
      if (c?.expect_all !== undefined) {
        if (c.expect !== undefined) errors.push(`${label}: use either expect or expect_all`)
        if (!stringArray(c.expect_all) || c.expect_all.length < 2) errors.push(`${label}: expect_all must list at least two targets`)
      } else if (!stringArray(c?.expect) || c.expect.length === 0) errors.push(`${label}: expect must be a non-empty string array`)
      for (const target of [...(c?.expect ?? []), ...(Array.isArray(c?.expect_all) ? c.expect_all : []), ...(c?.related ?? [])]) {
        if (!exists(`${target}.md`)) errors.push(`${label}: unknown target ${target}`)
      }
    })
  }

  // 现行文档的链接可解析，且不再引用旧层
  const activeDocs = [
    'AGENTS.md',
    ...units.self.map((u) => u.file),
    ...units.scenes.map((u) => u.file),
    ...units.notes.map((u) => u.file),
    ...recordFiles,
    ...walk('system', baseRoot).filter((file) => file.endsWith('.md')),
  ].filter(exists)
  for (const file of activeDocs) {
    const text = read(file, baseRoot)
    for (const target of wikilinks(text)) {
      if (legacyPrefixes.test(target)) {
        errors.push(`${file}: legacy link [[${target}]]`)
        continue
      }
      if (!linkRoots.test(target) || /[<{]|YYYY|\.\.\./.test(target)) continue
      const candidates = /\.(md|ya?ml|json)$/.test(target) ? [target] : [`${target}.md`, `${target}.yaml`]
      if (!candidates.some(exists)) errors.push(`${file}: unresolved link [[${target}]]`)
    }
    if (/`(?:knowledge|projects)\/[a-z]/.test(text)) errors.push(`${file}: references a retired knowledge/ or projects/ path`)
  }

  return { errors, warnings, units, recordFiles, recallCases }
}

const isMain = process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]))
if (isMain) {
  const result = lintBrain()
  if (result.errors.length > 0) {
    console.error(`Brain lint failed (${result.errors.length}):`)
    for (const error of result.errors) console.error(`- ${error}`)
    process.exitCode = 1
  } else {
    const { self, scenes, notes } = result.units
    console.log(
      `Brain lint passed: ${self.length} self, ${scenes.length} scenes, ${notes.length} notes, ${result.recordFiles.length} source records, ${result.recallCases.length} recall cases`,
    )
    if (result.warnings.length > 0) {
      const showAll = process.argv.includes('--all-warnings')
      const dirty = showAll ? null : dirtyFiles()
      const touched = dirty ? result.warnings.filter((w) => dirty.has(w.file)) : []
      const rest = dirty ? result.warnings.filter((w) => !dirty.has(w.file)) : result.warnings
      if (touched.length > 0) {
        console.warn(`⚠️ 数据卫生提醒（本次改动涉及 ${touched.length} 项，建议压缩后再提交）：`)
        for (const w of touched) console.warn(`- ${w.file}: ${w.message}`)
      }
      if (showAll && rest.length > 0) {
        console.warn(`⚠️ 全库数据卫生告警（${rest.length} 项）：`)
        for (const w of rest) console.warn(`- ${w.file}: ${w.message}`)
      } else if (rest.length > 0) {
        console.warn(`（另有 ${rest.length} 项存量数据卫生告警，详见 npm run health 或 --all-warnings）`)
      }
    }
  }
}
