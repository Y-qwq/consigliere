#!/usr/bin/env node
// Brain 状态准确率：未结束现场里对 GitHub PR 状态的说法，和 GitHub 当前状态是否一致。
// 检索指标只说明"找不找得到"，这里量的是"找到的内容还对不对"（事实变了之后有没有回写）。
// 需要联网与 gh 登录，所以不放进 health：Daily 每周跑一次，人工确认后用 --record 记入 state/automations/accuracy-history.json。
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadGraph, root, today } from './brain-recall.mjs'

const prUrl = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/g

// 现场对一个 PR 的说法：只看提到它的那一句里属于它的部分，避免同一句里别的 PR 的状态串过来
const claimWords = {
  merged: /已合入|已合并|(?<![待未没能可、与和])合入(?![前与和、])|已上线|已发布|已部署|已随|上线成功|部署.{0,6}成功|\bmerged\b/i,
  closed: /已关闭|确认关闭|关闭未合|已关掉|不再合入|已废弃|\bclosed\b/i,
  open: /待合入|待合并|待\s*review|待审|待复审|待批准|待\s*approve|review 中|评审中|仍\s*open|尚未合入|未合入|还没合|draft|待转\s*ready|\bopen\b/i,
}
const anyClaim = (text) => Object.values(claimWords).some((words) => words.test(text))

// 一句话里可以提到几个 PR：每个 PR 取"从它到下一个 PR 之前"的那一段；这一段没有状态说法时，
// 取句首到第一个 PR 之前的引导语（"已合入：#1 与 #2"这种写法，状态写在前面、管后面所有 PR）
export function clausesAbout(body, number) {
  const target = new RegExp(`#${number}(?![0-9])`)
  const clauses = []
  for (const line of body.split('\n')) {
    // 链接的 URL 部分不参与切分与取词：[#12](https://…/pull/12) 只留下 #12
    const plain = line.replace(/\]\(https?:\/\/[^)]*\)/g, ']').replace(/https?:\/\/\S*\/pull\/(\d+)\S*/g, '#$1')
    if (!target.test(plain)) continue
    for (const sentence of plain.split(/[；;。]/)) {
      const mentions = [...sentence.matchAll(/#\d+/g)]
      const lead = mentions.length ? sentence.slice(0, mentions[0].index) : ''
      mentions.forEach((mention, at) => {
        if (mention[0] !== `#${number}`) return
        const own = sentence.slice(mention.index, mentions[at + 1]?.index ?? sentence.length)
        clauses.push((anyClaim(own) || !anyClaim(lead) ? own : `${lead}${mention[0]}`).trim())
      })
    }
  }
  return clauses
}

// 同一个 PR 在现场里会被多次提到（先写待合入，后来写已合入）：有终态说法就以终态为准，只剩"待…"才算声称未合
export function claimOf(clauses) {
  const has = (kind) => clauses.some((clause) => claimWords[kind].test(clause))
  if (has('merged')) return 'merged'
  if (has('closed')) return 'closed'
  if (has('open')) return 'open'
  return null
}

const actualOf = (pr) => (pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'closed' : 'open')

export function collectClaims(baseRoot = root) {
  const claims = []
  for (const node of loadGraph(baseRoot).nodes.values()) {
    if (node.kind !== 'scenes' || node.meta.status === 'ended') continue
    const seen = new Set()
    for (const [url, owner, repo, number] of node.body.matchAll(prUrl)) {
      const key = `${owner}/${repo}#${number}`
      if (seen.has(key)) continue
      seen.add(key)
      const clauses = clausesAbout(node.body, number)
      const claim = claimOf(clauses)
      if (claim) claims.push({ scene: node.id, status: String(node.meta.status ?? ''), pr: key, url: url.replace(/\/pull\/(\d+).*$/, '/pull/$1'), claim, clauses })
    }
  }
  return claims
}

const view = (url) =>
  new Promise((resolve) => {
    execFile('gh', ['pr', 'view', url, '--json', 'state,mergedAt,closedAt,isDraft'], { timeout: 30_000 }, (error, stdout, stderr) => {
      if (error) resolve({ error: String(stderr || error.message).trim().split('\n')[0] })
      else resolve(JSON.parse(stdout))
    })
  })

async function fetchStates(urls, concurrency = 6) {
  const states = new Map()
  const queue = [...urls]
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (let url = queue.shift(); url; url = queue.shift()) states.set(url, await view(url))
    }),
  )
  return states
}

export function compare(claims, states) {
  const checked = []
  const unknown = []
  for (const claim of claims) {
    const pr = states.get(claim.url)
    if (!pr || pr.error) unknown.push({ ...claim, error: pr?.error ?? '没有取到状态' })
    else checked.push({ ...claim, actual: actualOf(pr), at: (pr.mergedAt ?? pr.closedAt ?? '').slice(0, 10) })
  }
  const mismatches = checked.filter((c) => c.claim !== c.actual)
  return { checked, mismatches, unknown }
}

const historyFile = (baseRoot) => path.join(baseRoot, 'state/automations/accuracy-history.json')

export function readAccuracyHistory(baseRoot = root) {
  const file = historyFile(baseRoot)
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { entries: [] }
}

// flagged 是脚本按字面比出的不一致，confirmed 是人或 Agent 逐条看过后确认现场确实写错或没回写的条数；准确率按 confirmed 算
export function recordAccuracy({ claims, flagged, confirmed, unknown }, baseRoot = root) {
  const history = readAccuracyHistory(baseRoot)
  const date = today().toISOString().slice(0, 10)
  const entry = { date, claims, flagged, confirmed, unknown, accuracy: claims ? Number(((claims - confirmed) / claims).toFixed(4)) : 1 }
  history.entries = [...history.entries.filter((e) => e.date !== date), entry].slice(-60)
  fs.mkdirSync(path.dirname(historyFile(baseRoot)), { recursive: true })
  fs.writeFileSync(historyFile(baseRoot), `${JSON.stringify(history, null, 2)}\n`)
  return entry
}

const claimText = { merged: '已合入', closed: '已关闭', open: '未合入' }

async function main(argv) {
  const json = argv.includes('--json')
  const recordAt = argv.indexOf('--record')
  const claims = collectClaims()
  const { checked, mismatches, unknown } = compare(claims, await fetchStates(new Set(claims.map((c) => c.url))))
  if (recordAt >= 0) {
    // 改正之后再记：此时重跑已经比不出不一致，所以首次运行标出的条数用 --flagged 带上
    const confirmed = Number(argv[recordAt + 1])
    const flaggedAt = argv.indexOf('--flagged')
    const flagged = flaggedAt >= 0 ? Number(argv[flaggedAt + 1]) : Math.max(mismatches.length, confirmed)
    if (!Number.isInteger(confirmed) || confirmed < 0 || !Number.isInteger(flagged) || flagged < confirmed || confirmed > checked.length) {
      console.error('用法：--record <确认属实的不一致条数> [--flagged <首次运行按字面标出的条数>]（逐条看过、改正之后再记）')
      process.exitCode = 2
      return
    }
    const entry = recordAccuracy({ claims: checked.length, flagged, confirmed, unknown: unknown.length })
    console.log(`已记录 ${entry.date}：${entry.claims} 条说法，确认不一致 ${entry.confirmed} 条，状态准确率 ${(entry.accuracy * 100).toFixed(1)}%`)
    return
  }
  if (json) {
    console.log(JSON.stringify({ claims: checked.length, mismatches, unknown }, null, 2))
    return
  }
  const scenes = new Set(checked.map((c) => c.scene)).size
  console.log(`状态核对：${scenes} 个未结束现场里 ${checked.length} 条对 PR 状态的说法，按字面不一致 ${mismatches.length} 条${unknown.length ? `，${unknown.length} 条没取到状态` : ''}`)
  for (const m of mismatches) {
    console.log(`- ${m.scene}.md [${m.status}] ${m.pr}：现场写${claimText[m.claim]}，GitHub 是${claimText[m.actual]}${m.at ? `（${m.at}）` : ''}`)
    for (const clause of m.clauses.slice(-2)) console.log(`    · ${clause.slice(0, 160)}`)
  }
  for (const u of unknown) console.log(`- 没取到 ${u.pr}（${u.scene}.md）：${u.error}`)
  if (mismatches.length > 0) console.log('逐条判断：现场确实没回写或写错的，按 Consolidate 改正；只是脚本取词误判的不算。看完并改正后用 --record <确认条数> --flagged <本次标出的条数> 记入历史。')
}

const isMain = process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]))
if (isMain) await main(process.argv.slice(2))
