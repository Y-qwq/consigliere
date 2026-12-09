#!/usr/bin/env node
// Brain 验收与健康报告：结构、检索质量、效率、新鲜度与数据卫生，对照 system/checks/acceptance.yaml。
// hard 项不满足时退出码为 1；soft 项只告警。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'
import { lintBrain } from './brain-lint.mjs'
import { daysSince, isStale, loadGraph, loadInstance, recall, root, today } from './brain-recall.mjs'
import { buildActiveView } from './brain-views.mjs'
import { readAccuracyHistory } from './brain-accuracy.mjs'
import { readQaHistory } from './brain-qa.mjs'

const codePoints = (text) => Array.from(String(text ?? '')).length
// 只量叙述本身：链接路径与 URL 是出处，不算膨胀
const narrative = (line) => line.replace(/\[\[[^\]]*\]\]/g, '').replace(/\]\([^)]*\)/g, ']').replace(/https?:\/\/\S+/g, '')

export function evaluateRecall(baseRoot = root) {
  const { cases } = YAML.parse(fs.readFileSync(path.join(baseRoot, 'system/checks/recall.yaml'), 'utf8'))
  const graph = loadGraph(baseRoot)
  let positives = 0
  let hits = 0
  let reciprocal = 0
  let negatives = 0
  let negativesOk = 0
  let expandBytes = 0
  const durations = []
  const misses = []
  // 按能力分开看（LongMemEval 的拆法）：时间类问题单独统计命中；跨页问题要求每一页都想起，按想起的比例计
  const temporal = { cases: 0, hits: 0 }
  const multi = { cases: 0, found: 0, complete: 0 }
  for (const c of cases) {
    const started = performance.now()
    const { results, rules, level } = recall({ cues: c.cues, intent: c.intent ?? 'continue', limit: 10, baseRoot })
    durations.push(performance.now() - started)
    if (c.expect_all) {
      // 规则页在非 knowledge 意图下单独列在"适用规则"里，同样算想起
      const recalled = new Set([...results.slice(0, 5).map((r) => r.id), ...rules.map((r) => r.id)])
      const found = c.expect_all.filter((id) => recalled.has(id)).length
      multi.cases += 1
      multi.found += found / c.expect_all.length
      if (found === c.expect_all.length) multi.complete += 1
      else misses.push(`跨页 ${found}/${c.expect_all.length} ${c.q}`)
      continue
    }
    if (c.negative) {
      negatives += 1
      if (level === 'associative') negativesOk += 1
      else misses.push(`无记忆却判为 ${level}：${c.q}`)
      continue
    }
    positives += 1
    const rank = results.findIndex((r) => c.expect.includes(r.id)) + 1
    if (c.ability === 'temporal') {
      temporal.cases += 1
      if (rank >= 1 && rank <= 5) temporal.hits += 1
    }
    if (rank >= 1 && rank <= 5) hits += 1
    else misses.push(`#${rank || '-'} ${c.q} → ${results.slice(0, 3).map((r) => r.id).join(' | ')}`)
    if (rank >= 1) reciprocal += 1 / rank
    const first = results[0] && graph.nodes.get(results[0].id)
    if (first) expandBytes += Buffer.byteLength(`${first.body}`)
  }
  durations.sort((a, b) => a - b)
  return {
    cases: cases.length,
    positives,
    negatives,
    hitAt5: positives ? hits / positives : 1,
    mrr: positives ? reciprocal / positives : 1,
    negativeOk: negatives ? negativesOk / negatives : 1,
    msP95: durations[Math.floor(durations.length * 0.95)] ?? 0,
    expandKb: positives ? expandBytes / positives / 1024 : 0,
    temporal: { cases: temporal.cases, hitAt5: temporal.cases ? temporal.hits / temporal.cases : 1 },
    multi: { cases: multi.cases, recallAt5: multi.cases ? multi.found / multi.cases : 1, complete: multi.complete },
    misses,
  }
}

// 近 30 天出处里记下的纠正，按类型计数；没想起与没照做再按页累计，次数决定"没照做"的升级（consolidate.md"纠正的归类"）
export function tallyCorrections(graph, days = 30) {
  const counts = { total: 0, absent: 0, not_recalled: 0, not_applied: 0, unknown: 0, unread: 0 }
  const perRule = { not_recalled: {}, not_applied: {} }
  for (const node of graph.nodes.values()) {
    if (node.kind !== 'sources' || !Array.isArray(node.meta.corrections)) continue
    if ((daysSince(String(node.meta.occurred_at ?? '').slice(0, 10)) ?? 999) > days) continue
    for (const item of node.meta.corrections) {
      if (!(item?.type in counts)) continue
      counts.total += 1
      counts[item.type] += 1
      if (item.type === 'not_applied' && item.read === false) counts.unread += 1
      if (perRule[item.type] && item.rule) {
        const rule = String(item.rule).replace(/\.md$/, '')
        perRule[item.type][rule] = (perRule[item.type][rule] ?? 0) + 1
      }
    }
  }
  const list = (tally) => Object.entries(tally).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([rule, n]) => `${rule} ×${n}`).join('、')
  return { ...counts, rules: { not_recalled: list(perRule.not_recalled), not_applied: list(perRule.not_applied) } }
}

export function collectHealth(baseRoot = root) {
  const thresholds = YAML.parse(fs.readFileSync(path.join(baseRoot, 'system/checks/acceptance.yaml'), 'utf8'))
  const instance = loadInstance(baseRoot)
  const lint = lintBrain(baseRoot)
  const recallStats = evaluateRecall(baseRoot)
  const graph = loadGraph(baseRoot)
  const scenes = [...graph.nodes.values()].filter((n) => n.kind === 'scenes')
  const open = scenes.filter((s) => s.meta.status !== 'ended')
  const units = [...graph.nodes.values()].filter((n) => n.kind !== 'sources')
  // 叙述膨胀只在现场里检查：自我模型与经验有各自的预算与结构
  const bullets = scenes.flatMap((n) =>
    n.body
      .split('\n')
      .filter((line) => /^\s*[-*] /.test(line) && codePoints(narrative(line)) > 300)
      .map(() => n.id),
  )
  const boot = units
    .filter((n) => n.kind === 'self' && n.meta.always === true)
    .reduce((sum, n) => sum + Buffer.byteLength(n.body), 0)
  const now = today()

  const metric = (key, label, value, { hard = false, lower = true, format = (v) => String(v), detail = '', limitKey = key } = {}) => {
    const table = hard ? thresholds.hard : thresholds.soft
    const limit = table[limitKey] ?? table[key]
    const ok = lower ? value <= limit : value >= limit
    return { key, label, value, limit, ok, hard, text: format(value), limitText: `${lower ? '≤' : '≥'} ${format(limit)}`, detail }
  }
  const info = (key, label, value, detail = '', format = (v) => String(v)) => ({
    key,
    label,
    value,
    limit: null,
    ok: true,
    hard: false,
    info: true,
    text: format(value),
    limitText: '仅展示',
    detail,
  })
  const pct = (v) => `${(v * 100).toFixed(0)}%`
  const kb = (v) => `${v.toFixed(1)} KB`
  const offenders = (ids) => [...new Set(ids)].slice(0, 6).join('、')

  const overdue = open.filter((s) => s.meta.due_at && new Date(`${s.meta.due_at}T00:00:00Z`) < now)
  const oversized = scenes.filter((s) => s.meta.budget_chars === undefined && codePoints(s.body) > 6000)
  // 经验页没有现场那样的覆盖更新压力，容易只增不减；手册类长页显式声明 budget_chars
  const oversizedNotes = units.filter((n) => n.kind === 'notes' && n.meta.budget_chars === undefined && codePoints(n.body) > 8000)
  const withoutNext = open.filter((s) => !/^## 下一步/m.test(s.body) && !/^## 子现场/m.test(s.body))
  const longSummaries = units.filter((n) => codePoints(n.meta.summary) > 100)
  // 休眠现场已核对过、等的是别人：不计入过期比例的分子与分母，数量单独列出
  const dormant = open.filter((s) => s.meta.status === 'dormant')
  const live = open.filter((s) => s.meta.status !== 'dormant')
  const staleOpen = live.filter((s) => isStale(s, graph))
  const needsOwner = open.filter((s) => s.meta.attention === instance.owner.attention)
  const needsKey = 'needs_owner'
  const minPos = thresholds.min_cases?.recall_hit_at_5 ?? 0
  const minNeg = thresholds.min_cases?.recall_negative_ok ?? 0
  // 近 30 天登记、却没有任何现场 / 经验 / 自我模型引用、也没审阅为 history_only 的出处：说明登记了但没巩固
  const unconsolidated = [...graph.nodes.values()].filter(
    (n) =>
      n.kind === 'sources' &&
      n.meta.history_only !== true &&
      (daysSince(String(n.meta.occurred_at ?? '').slice(0, 10)) ?? 999) <= 30 &&
      ![...graph.adjacency.get(n.id)].some((id) => !id.startsWith('sources/')),
  )

  const corrections = tallyCorrections(graph)

  const accuracy = readAccuracyHistory(baseRoot).entries.at(-1)
  const qa = readQaHistory(baseRoot).entries.at(-1)

  const groups = [
    {
      title: '结构',
      items: [metric('lint_errors', 'Lint 错误', lint.errors.length, { hard: true, detail: lint.errors.slice(0, 3).join('；') })],
    },
    {
      title: '检索质量',
      items: [
        recallStats.positives >= minPos
          ? metric('recall_hit_at_5', `前 5 命中（${recallStats.cases} 条用例）`, recallStats.hitAt5, { hard: true, lower: false, format: pct, detail: recallStats.misses.filter((m) => m.startsWith('#')).slice(0, 3).join('；') })
          : info('recall_hit_at_5', `前 5 命中（${recallStats.positives} 条正例）`, recallStats.hitAt5, `新实例用例不足（满 ${minPos} 条启用硬门槛）`, (v) => (recallStats.positives ? pct(v) : '—')),
        recallStats.negatives >= minNeg
          ? metric('recall_negative_ok', '无记忆判对', recallStats.negativeOk, { hard: true, lower: false, format: pct, detail: recallStats.misses.filter((m) => m.startsWith('无记忆')).join('；') })
          : info('recall_negative_ok', `无记忆判对（${recallStats.negatives} 条反例）`, recallStats.negativeOk, `新实例用例不足（满 ${minNeg} 条启用硬门槛）`, (v) => (recallStats.negatives ? pct(v) : '—')),
        recallStats.positives > 0
          ? metric('recall_mrr', 'MRR', recallStats.mrr, { lower: false, format: (v) => v.toFixed(2) })
          : info('recall_mrr', 'MRR', 0, '尚无正例', () => '—'),
        ...(recallStats.temporal.cases ? [metric('recall_temporal_hit_at_5', `时间类问题前 5 命中（${recallStats.temporal.cases} 条）`, recallStats.temporal.hitAt5, { lower: false, format: pct })] : []),
        ...(recallStats.multi.cases
          ? [metric('recall_multi_at_5', `跨页问题想起的页（${recallStats.multi.cases} 条，${recallStats.multi.complete} 条全想起）`, recallStats.multi.recallAt5, { lower: false, format: pct, detail: recallStats.misses.filter((m) => m.startsWith('跨页')).slice(0, 3).join('；') })]
          : []),
        // 端到端问答要起几十个 Agent，按季度跑（见 Verify）；这里只读最近一次的结果，并在太久没跑时告警
        ...(qa
          ? [
              metric('qa_accuracy', `端到端问答（${qa.date}，${qa.model} 作答，${qa.questions} 题）`, qa.accuracy, { lower: false, format: pct, detail: `部分对 ${qa.partial}、错 ${qa.wrong}` }),
              metric('qa_age_days', '距上次端到端问答', daysSince(qa.date) ?? 0, { format: (v) => `${v} 天`, detail: '到期：按 Verify 的"端到端问答"跑一轮' }),
            ]
          : []),
      ],
    },
    {
      title: '效率',
      items: [
        metric('boot_kb', '常驻读入', boot / 1024, { format: kb }),
        metric('expand_kb', '命中后首条展开', recallStats.expandKb, { format: kb }),
        metric('recall_ms_p95', '单次检索 p95', recallStats.msP95, { format: (v) => `${v.toFixed(0)} ms` }),
        metric('view_kb', '全局视图', Buffer.byteLength(buildActiveView(baseRoot).text) / 1024, { format: kb }),
      ],
    },
    {
      title: '新鲜度',
      items: [
        metric('stale_ratio', `证据过期（${staleOpen.length}/${live.length}，另有休眠 ${dormant.length}）`, live.length ? staleOpen.length / live.length : 0, { format: pct, detail: offenders(staleOpen.map((s) => s.id)) }),
        metric(needsKey, `需要 ${instance.owner.name}`, needsOwner.length, { detail: offenders(needsOwner.map((s) => s.id)) }),
        metric('overdue', '已过截止日期', overdue.length, { detail: offenders(overdue.map((s) => s.id)) }),
        metric('unconsolidated_sources', '近 30 天未巩固的出处', unconsolidated.length, { detail: offenders(unconsolidated.map((n) => n.id)) }),
        // 状态准确率要联网核 GitHub，由 brain-accuracy.mjs 每周核对后记录；这里只读最近一次的结果，没核过就不列
        ...(accuracy ? [metric('status_accuracy', `状态准确率（${accuracy.date} 核，${accuracy.claims} 条 PR 说法）`, accuracy.accuracy, { lower: false, format: pct, detail: `确认不一致 ${accuracy.confirmed} 条` })] : []),
      ],
    },
    {
      // 只展示、不设门槛：看纠正多半出在检索还是出在没照做，有基线后再定要不要设标准
      title: `纠正归类（近 30 天 ${corrections.total} 条）`,
      items: [
        info('corrections_absent', 'Brain 里没有', corrections.absent),
        info('corrections_not_recalled', '有但没想起', corrections.not_recalled, corrections.rules.not_recalled),
        info('corrections_not_applied', '想起了没照做', corrections.not_applied, [corrections.rules.not_applied, corrections.unread ? `其中没读 ${corrections.unread}` : ''].filter(Boolean).join('；')),
        info('corrections_unknown', '判断不了', corrections.unknown),
      ],
    },
    {
      title: '数据卫生',
      items: [
        metric('oversized_bullets', '超长 bullet（>300 字）', bullets.length, { detail: offenders(bullets) }),
        metric('oversized_scenes', '超长现场（>6000 字）', oversized.length, { detail: offenders(oversized.map((s) => s.id)) }),
        metric('oversized_notes', '超长经验（>8000 字）', oversizedNotes.length, { detail: offenders(oversizedNotes.map((n) => n.id)) }),
        metric('open_without_next', '未结束却无下一步', withoutNext.length, { detail: offenders(withoutNext.map((s) => s.id)) }),
        metric('long_summaries', '超长 summary（>100 字）', longSummaries.length, { detail: offenders(longSummaries.map((n) => n.id)) }),
      ],
    },
  ]
  const all = groups.flatMap((g) => g.items)
  return {
    groups,
    passed: all.filter((m) => m.hard).every((m) => m.ok),
    warnings: all.filter((m) => !m.hard && !m.ok).length,
  }
}

export function renderHealth(health) {
  const lines = ['# Brain 健康报告', '', `验收：${health.passed ? '通过' : '未通过'}；告警 ${health.warnings} 项`, '']
  for (const group of health.groups) {
    lines.push(`## ${group.title}`, '', '| 指标 | 当前 | 标准 | 结果 |', '|---|---|---|---|')
    for (const m of group.items) {
      const mark = m.info ? '—' : m.ok ? '✅' : m.hard ? '❌' : '⚠️'
      lines.push(`| ${m.label} | ${m.text} | ${m.limitText}${m.hard ? '（硬性）' : ''} | ${mark}${(!m.ok || m.info) && m.detail ? ` ${m.detail}` : ''} |`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

// 记录趋势：每天一条精简快照，同日重跑覆盖当天；只保留最近 60 天，避免 state 膨胀
export function recordHealth(health, baseRoot = root) {
  const file = path.join(baseRoot, 'state/automations/health-history.json')
  const history = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { entries: [] }
  const graph = loadGraph(baseRoot)
  const counts = { self: 0, scenes: 0, notes: 0, sources: 0, dormant: 0 }
  for (const node of graph.nodes.values()) {
    counts[node.kind] += 1
    if (node.kind === 'scenes' && node.meta.status === 'dormant') counts.dormant += 1
  }
  const values = Object.fromEntries(
    health.groups.flatMap((g) => g.items).map((m) => [m.key, Math.round(m.value * 1000) / 1000]),
  )
  const entry = { date: today().toISOString().slice(0, 10), passed: health.passed, warnings: health.warnings, values, counts }
  history.entries = [...history.entries.filter((e) => e.date !== entry.date), entry].slice(-60)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(history, null, 1)}\n`)
  return entry
}

const isMain = process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]))
if (isMain) {
  const health = collectHealth()
  if (process.argv.includes('--json')) console.log(JSON.stringify(health, null, 2))
  else console.log(renderHealth(health))
  if (process.argv.includes('--record')) recordHealth(health)
  if (!health.passed) process.exitCode = 1
}
