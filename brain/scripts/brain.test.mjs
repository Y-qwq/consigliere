import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { test } from 'node:test'
import YAML from 'yaml'
import { lintBrain } from './brain-lint.mjs'
import { describeCaller, index, loadGraph, originOf, readRecallLog, recall, recallTeams, root, summarizeRecallLog } from './brain-recall.mjs'
import { buildActiveView } from './brain-views.mjs'
import { collectHealth, evaluateRecall, recordHealth, renderHealth, tallyCorrections } from './brain-health.mjs'
import { claimOf, clausesAbout, collectClaims, compare, recordAccuracy } from './brain-accuracy.mjs'
import { bankPath, checkBank, makeSandbox, packForJudge, recordQa, summarizeVerdicts } from './brain-qa.mjs'
import { finishDaily, prepareDaily, renderPlist, renderPrompt, sgDate, waitForUpstream } from './brain-daily.mjs'

const AGENTS = `# Brain interface

## Bootstrap

Brain root 默认是 \`~/Brain\`。读取 \`self/core.md\`：常驻规则；再运行 \`node scripts/brain-recall.mjs\`。

## Layout

| 路径 | 职责 |
|---|---|
| \`AGENTS.md\` · \`brain.yaml\` | 入口与实例配置 |
| \`self/\` · \`scenes/\` · \`notes/\` · \`sources/\` · \`aliases.yaml\` | 记忆 |
| \`changes/\` · \`state/\` | 运行 |
| \`system/\` · \`scripts/\` | 控制面 |

## Operations

| 任务 | 说明 |
|---|---|
| 巩固 | \`system/operations/consolidate.md\` |

## Write protocol
`

const scene = (meta, body = '属于测试。\n\n## 出处\n\n- [[sources/personal/conversations/records/r1]]\n') =>
  `---\n${YAML.stringify(meta).trim()}\n---\n\n${body}`

function fixture(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-fixture-'))
  const files = {
    'AGENTS.md': AGENTS,
    'brain.yaml': YAML.stringify({
      version: 1,
      owner: { name: 'Owner', attention: 'owner' },
      scopes: ['personal', 'work'],
      live_source_types: ['feishu', 'jira', 'slack', 'posthog'],
    }),
    'system/operations/consolidate.md': '# Consolidate\n',
    'self/core.md': scene({ summary: '协作规则', when: '所有任务', always: true, budget_chars: 500 }, '# Core\n\n简短规则。\n'),
    'self/engineering.md': scene(
      { summary: '工程规则', when: '编写或修改代码时', aliases: ['bugfix', '编码'], budget_chars: 500 },
      '# Engineering\n\n防御先举证。\n',
    ),
    'notes/bff-design.md': scene(
      { summary: 'BFF 聚合接口设计方法', when: '设计 BFF 聚合接口时' },
      '# BFF\n\n聚合接口按调用方组织；参考 [[scenes/team-app]]。\n',
    ),
    'scenes/team-app.md': scene({ summary: 'Team App 移动端项目', status: 'active', aliases: ['Team App', 'Staff App'] }),
    'scenes/undo-checkout.md': scene(
      { summary: 'Undo checkout 锁单修复', status: 'waiting', parent: '[[scenes/team-app]]', last_evidence_at: '2026-11-02', attention: 'owner' },
      '# Undo checkout\n\n属于 [[scenes/team-app]]。锁单后展示禁用。\n\n## 出处\n\n- [[sources/personal/conversations/records/r1]]\n',
    ),
    'scenes/old-release.md': scene({ summary: '旧版本发布', status: 'ended', parent: '[[scenes/team-app]]' }),
    'sources/personal/conversations/records/r1.md': scene(
      {
        id: 'personal.conversations.r1',
        namespace: 'personal',
        source_type: 'conversations',
        title: '锁单讨论',
        occurred_at: '2026-10-20',
        captured_at: '2026-10-20',
        completeness: 'partial',
        artifact: 'sources/personal/conversations/artifacts/r1.md',
      },
      '# 锁单讨论\n',
    ),
    'sources/personal/conversations/artifacts/r1.md': '原文\n',
    'aliases.yaml': '- [Report Card, 报告卡]\n- [Rollback, 回退]\n',
    'system/checks/recall.yaml': YAML.stringify({
      version: 1,
      cases: [
        { set: 't', q: 'Undo checkout 到哪了', cues: ['undo checkout'], expect: ['scenes/undo-checkout'] },
        { set: 't', q: 'Kubernetes 扩容', cues: ['Kubernetes'], negative: true },
      ],
    }),
    'system/checks/acceptance.yaml': fs.readFileSync(path.join(root, 'system/checks/acceptance.yaml'), 'utf8'),
    ...overrides,
  }
  for (const [file, content] of Object.entries(files)) {
    if (content === null) continue
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  return dir
}

const lintErrors = (overrides) => {
  const dir = fixture(overrides)
  try {
    return lintBrain(dir).errors
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('accepts a minimal valid Brain', () => {
  assert.deepEqual(lintErrors(), [])
})

test('rejects missing required fields, invalid status and retired frontmatter', () => {
  const errors = lintErrors({
    'scenes/bad.md': scene({ status: 'open', work_status: 'open' }),
    'notes/bad-note.md': scene({ summary: '缺 when', select_when: '旧路由' }, '# Bad\n'),
  })
  assert.ok(errors.some((e) => e.includes('scenes/bad.md: missing frontmatter summary')))
  assert.ok(errors.some((e) => e.includes('scenes/bad.md: invalid status open')))
  assert.ok(errors.some((e) => e.includes('scenes/bad.md: unknown frontmatter work_status')))
  assert.ok(errors.some((e) => e.includes('notes/bad-note.md: missing frontmatter when')))
  assert.ok(errors.some((e) => e.includes('notes/bad-note.md: unknown frontmatter select_when')))
})

test('accepts dormant scenes but not with owner attention or a deadline', () => {
  assert.deepEqual(lintErrors({ 'scenes/parked.md': scene({ summary: '等供应商回复', status: 'dormant' }) }), [])
  const errors = lintErrors({
    'scenes/parked-owner.md': scene({ summary: '等 owner 决定', status: 'dormant', attention: 'owner' }),
    'scenes/parked-due.md': scene({ summary: '带截止日期', status: 'dormant', due_at: '2026-12-01' }),
  })
  assert.ok(errors.some((e) => e.includes('parked-owner.md: dormant scene must not carry attention or due_at')))
  assert.ok(errors.some((e) => e.includes('parked-due.md: dormant scene must not carry attention or due_at')))
})

test('rejects frontmatter values that YAML cuts at " #" and accepts the quoted form', () => {
  const body = '# 发布\n\n## 出处\n\n- [[sources/personal/conversations/records/r1]]\n'
  const errors = lintErrors({
    'scenes/cut.md': `---\nsummary: 筛选修复：PR #7485 已合入\nstatus: active\nowner: Bob (BFF #1652 author)\n---\n\n${body}`,
    'scenes/quoted.md': `---\nsummary: "筛选修复：PR #7485 已合入"\nstatus: active\n# 独占一行的注释不算截断\n---\n\n${body}`,
  })
  assert.deepEqual(
    errors.filter((e) => e.includes('as a YAML comment')),
    ['scenes/cut.md: summary is cut at " #" as a YAML comment; quote the whole value', 'scenes/cut.md: owner is cut at " #" as a YAML comment; quote the whole value'],
  )
})

test('requires scenes to cite a source and parents to exist', () => {
  const errors = lintErrors({
    'scenes/no-source.md': scene({ summary: '没有出处', status: 'active', parent: '[[scenes/missing]]' }, '# 无出处\n'),
  })
  assert.ok(errors.some((e) => e.includes('no-source.md: scene must cite at least one source')))
  assert.ok(errors.some((e) => e.includes('no-source.md: parent scenes/missing does not exist')))
})

test('rejects legacy links, unresolved links and nested directories', () => {
  const errors = lintErrors({
    'notes/legacy.md': scene({ summary: '旧链接', when: '测试时' }, '见 [[knowledge/personal/x]] 与 [[scenes/nope]]，`projects/x/overview.md`。\n'),
    'scenes/sub/nested.md': scene({ summary: '嵌套', status: 'active' }),
  })
  assert.ok(errors.some((e) => e.includes('legacy link [[knowledge/personal/x]]')))
  assert.ok(errors.some((e) => e.includes('unresolved link [[scenes/nope]]')))
  assert.ok(errors.some((e) => e.includes('retired knowledge/ or projects/ path')))
  assert.ok(errors.some((e) => e.includes('scenes/sub/nested.md: scenes/ must stay flat')))
})

test('enforces self budget and the always-loaded bootstrap registration', () => {
  const errors = lintErrors({
    'self/core.md': scene({ summary: '协作规则', when: '所有任务', budget_chars: 3 }, '# 太长的正文\n'),
  })
  assert.ok(errors.some((e) => e.includes('exceeds budget 3')))
  assert.ok(errors.some((e) => e.includes('self/core.md: AGENTS bootstrap page lacks always: true')))
})

test('keeps source artifacts owned and live sources artifact-free', () => {
  const errors = lintErrors({
    'sources/work/slack/records/s1.md': scene(
      {
        id: 'work.slack.s1',
        namespace: 'work',
        source_type: 'slack',
        title: 'thread',
        occurred_at: '2026-10-01',
        captured_at: '2026-10-01',
        completeness: 'reference',
        artifact: 'sources/work/slack/artifacts/s1.md',
      },
      '# thread\n',
    ),
    'sources/work/slack/artifacts/s1.md': 'x',
    'sources/personal/conversations/artifacts/orphan.md': 'x',
  })
  assert.ok(errors.some((e) => e.includes('live source must not own an artifact')))
  assert.ok(errors.some((e) => e.includes('orphan.md: no source record owns artifact')))
})

test('validates synonym groups, recall cases and the AGENTS layout', () => {
  const errors = lintErrors({
    'aliases.yaml': '- [Report Card, 报告卡]\n- [报告卡, Report]\n- [孤立]\n',
    'system/checks/recall.yaml': YAML.stringify({ version: 1, cases: [{ set: 't', q: 'x', cues: ['x'], expect: ['scenes/missing'] }] }),
    'stray.md': '# 未登记\n',
  })
  assert.ok(errors.some((e) => e.includes('"报告卡" appears in groups 1 and 2')))
  assert.ok(errors.some((e) => e.includes('group 3 must list at least two strings')))
  assert.ok(errors.some((e) => e.includes('unknown target scenes/missing')))
  assert.ok(errors.some((e) => e.includes('stray.md: root entry is not declared')))
})

test('recall ranks by aliases, full text and spreading, and reports confidence', () => {
  const dir = fixture()
  try {
    const direct = recall({ cues: ['undo checkout', '锁单'], baseRoot: dir })
    assert.equal(direct.results[0].id, 'scenes/undo-checkout')
    assert.equal(direct.level, 'direct')
    assert.ok(direct.results.some((r) => r.id === 'sources/personal/conversations/records/r1'), 'spreads one hop to the source')

    const alias = recall({ cues: ['Staff App'], baseRoot: dir })
    assert.equal(alias.results[0].id, 'scenes/team-app')

    const knowledge = recall({ cues: ['BFF', '聚合接口'], intent: 'knowledge', baseRoot: dir })
    assert.equal(knowledge.results[0].id, 'notes/bff-design')

    // 点名的编号 Brain 里没有：即使其它线索命中，也只算关联
    const unknownPr = recall({ cues: ['undo checkout', '#9999'], baseRoot: dir })
    assert.equal(unknownPr.level, 'associative')
    assert.deepEqual(unknownPr.unknownIdentifiers, ['#9999'])

    const none = recall({ cues: ['Kubernetes', '扩容'], baseRoot: dir })
    assert.equal(none.level, 'associative')
    assert.equal(none.results.length, 0)
    assert.deepEqual(none.unmatchedCues, ['Kubernetes', '扩容'])

    // 每条结果带出它实际命中的线索；没有记忆提到的线索单独报告
    const mixed = recall({ cues: ['undo checkout', 'Kubernetes'], baseRoot: dir })
    assert.deepEqual(mixed.results[0].matched, ['undo checkout'])
    assert.deepEqual(mixed.unmatchedCues, ['Kubernetes'])

    assert.throws(() => recall({ cues: ['x'], intent: 'guess', baseRoot: dir }), /unknown intent/)

    // 任务类型线索命中的规则页单独列出，常驻页不重复列出；非 knowledge 意图下不占排序名额
    const task = recall({ cues: ['bugfix', 'undo checkout'], baseRoot: dir })
    assert.deepEqual(task.rules.map((r) => r.id), ['self/engineering'])
    assert.ok(!task.results.some((r) => r.kind === 'self'))
    const asking = recall({ cues: ['bugfix'], intent: 'knowledge', baseRoot: dir })
    assert.equal(asking.results[0].id, 'self/engineering')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('recall confidence counts matched evidence, so extra cues do not hide a real hit', () => {
  const dir = fixture()
  try {
    const noise = ['Kubernetes', 'Terraform', 'Grafana', 'Postgres']
    // 三条线索命中同一现场，另有四条没有任何记忆提到：覆盖度被稀释到一半以下，证据仍足以判为直接记忆
    const diluted = recall({ cues: ['undo checkout', '锁单', '禁用', ...noise], baseRoot: dir })
    assert.equal(diluted.results[0].id, 'scenes/undo-checkout')
    assert.ok(diluted.coverage < 0.5)
    assert.equal(diluted.level, 'direct')

    // 只有一条线索命中：不够直接记忆，但也不是"仅关联"
    const single = recall({ cues: ['undo checkout', ...noise], baseRoot: dir })
    assert.ok(single.coverage < 0.3)
    assert.equal(single.level, 'partial')

    // 证据门槛可调，且只在一处定义
    assert.equal(recall({ cues: ['undo checkout', ...noise], partialEvidence: 5, baseRoot: dir }).level, 'associative')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('recall does not treat a task-type cue as evidence of a specific memory', () => {
  const dir = fixture({
    'notes/git.md': scene({ summary: '分支用 bugfix- 前缀', when: '创建分支时' }, '# Git\n'),
  })
  try {
    // "bugfix" 是规则页别名：它能带出提到它的经验，但不足以说明 Brain 记得这件事
    const task = recall({ cues: ['bugfix', 'Kubernetes'], baseRoot: dir })
    assert.deepEqual(task.results[0].matched, ['bugfix'])
    assert.equal(task.level, 'associative')
    // knowledge 意图是在找规则本身，这时它算证据
    assert.equal(recall({ cues: ['bugfix'], intent: 'knowledge', baseRoot: dir }).level, 'direct')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('recall counts one concept once and matches repo#123 as #123', () => {
  const dir = fixture({
    'scenes/report-send.md': scene(
      { summary: 'Report Card 缺少发送入口', status: 'active' },
      '# Report send\n\nBFF #77 已合并。\n\n## 出处\n\n- [[sources/personal/conversations/records/r1]]\n',
    ),
  })
  try {
    // 中英文两种说法属于同一个同义词组：只算一条线索
    const twice = recall({ cues: ['Report Card', '报告卡', 'Kubernetes'], baseRoot: dir })
    const once = recall({ cues: ['Report Card', 'Kubernetes'], baseRoot: dir })
    assert.deepEqual(twice.results[0].matched, ['Report Card'])
    assert.equal(twice.results[0].value, once.results[0].value)
    assert.equal(twice.coverage, once.coverage)

    const pr = recall({ cues: ['acme-bff#77', '#77'], baseRoot: dir })
    assert.equal(pr.results[0].id, 'scenes/report-send')
    assert.deepEqual(pr.results[0].matched, ['acme-bff#77'])
    assert.deepEqual(pr.unknownIdentifiers, [])
    assert.equal(pr.level, 'direct')

    // 同一个编号写两遍且 Brain 里没有：仍判为仅关联
    const unknown = recall({ cues: ['Report Card', 'acme-bff#9999', '#9999'], baseRoot: dir })
    assert.deepEqual(unknown.unknownIdentifiers, ['acme-bff#9999'])
    assert.equal(unknown.level, 'associative')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('recall does not let a hub outrank a direct hit just because many linked records match', () => {
  const record = (n) =>
    scene(
      {
        id: `personal.conversations.h${n}`,
        namespace: 'personal',
        source_type: 'conversations',
        title: `寄养喂食讨论 ${n}`,
        occurred_at: '2026-10-20',
        captured_at: '2026-10-20',
        completeness: 'partial',
        artifact: `sources/personal/conversations/artifacts/h${n}.md`,
      },
      '# 讨论\n',
    )
  const dir = fixture({
    'sources/personal/conversations/records/h1.md': record(1),
    'sources/personal/conversations/records/h2.md': record(2),
    'sources/personal/conversations/records/h3.md': record(3),
    'scenes/hub.md': scene(
      { summary: '大项目总览', status: 'active' },
      '# Hub\n\n## 出处\n\n' + [1, 2, 3].map((n) => `- [[sources/personal/conversations/records/h${n}]]`).join('\n') + '\n',
    ),
    'scenes/leaf.md': scene({ summary: '寄养喂食任务展示', status: 'active' }),
  })
  try {
    const ids = recall({ cues: ['寄养喂食'], baseRoot: dir }).results.map((r) => r.id)
    assert.equal(ids[0], 'scenes/leaf')
    assert.ok(ids.includes('scenes/hub'), 'the hub is still recalled through its records')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('recall discounts a body hit on a long page, so a passing mention does not outrank a short page about it', () => {
  const filler = '这一段讲的是别的流程与约定，和要找的事无关。'.repeat(120)
  const dir = fixture({
    'notes/long-manual.md': scene({ summary: '通用操作手册', when: '查通用流程时' }, `# 手册\n\n${filler}\n\n顺带一提雾化器校准。\n`),
    'notes/short-fact.md': scene({ summary: '设备维护要点', when: '维护设备时' }, '# 要点\n\n雾化器校准每月一次。\n'),
  })
  try {
    const value = (over) => Object.fromEntries(recall({ cues: ['雾化器校准'], intent: 'knowledge', baseRoot: dir, ...over }).results.map((r) => [r.id, r.value]))
    const scored = value({})
    assert.ok(scored['notes/short-fact'] > scored['notes/long-manual'], 'the short page ranks above the long one')
    const flat = value({ bodyLengthNorm: 0 })
    assert.equal(flat['notes/short-fact'], flat['notes/long-manual'], 'without the discount both score the same')
    assert.equal(scored['notes/short-fact'], flat['notes/short-fact'], 'short pages are never boosted')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('recall cases can be tagged by ability: temporal hits are counted apart and multi-page cases need every page', () => {
  const cases = (extra) =>
    YAML.stringify({
      version: 1,
      cases: [
        { set: 't', q: 'Undo checkout 到哪了', cues: ['undo checkout'], expect: ['scenes/undo-checkout'] },
        { set: 't', ability: 'temporal', q: '锁单后来怎么处理的', cues: ['锁单'], intent: 'history', expect: ['scenes/undo-checkout'] },
        { set: 't', ability: 'temporal', q: '旧版本哪天发的', cues: ['不存在的线索'], intent: 'history', expect: ['scenes/old-release'] },
        // 一页在结果里、一页是任务词带出的规则页（continue 意图下列在"适用规则"里）：都算想起
        { set: 't', ability: 'multi', q: '锁单 bugfix 要守哪条工程规则', cues: ['锁单', 'bugfix'], expect_all: ['scenes/undo-checkout', 'self/engineering'] },
        { set: 't', ability: 'multi', q: '锁单和 BFF 聚合', cues: ['锁单'], expect_all: ['scenes/undo-checkout', 'notes/bff-design'] },
        ...extra,
      ],
    })
  const dir = fixture({ 'system/checks/recall.yaml': cases([]) })
  try {
    const stats = evaluateRecall(dir)
    assert.deepEqual(stats.temporal, { cases: 2, hitAt5: 0.5 })
    assert.deepEqual(stats.multi, { cases: 2, recallAt5: 0.75, complete: 1 })
    assert.equal(stats.hitAt5, 2 / 3, '跨页用例不进普通命中率；时间类照常计入')
    assert.ok(stats.misses.some((m) => m.startsWith('跨页 1/2 锁单和 BFF 聚合')))
    const keys = collectHealth(dir).groups.flatMap((g) => g.items).map((m) => m.key)
    assert.ok(keys.includes('recall_temporal_hit_at_5') && keys.includes('recall_multi_at_5'))
    assert.deepEqual(lintBrain(dir).errors, [])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
  const errors = lintErrors({
    'system/checks/recall.yaml': cases([
      { set: 't', ability: 'guess', q: 'a', cues: ['a'], expect: ['scenes/team-app'] },
      { set: 't', q: 'b', cues: ['b'], expect_all: ['scenes/team-app'] },
      { set: 't', q: 'c', cues: ['c'], expect: ['scenes/team-app'], expect_all: ['scenes/team-app', 'scenes/missing'] },
    ]),
  })
  assert.ok(errors.some((e) => /invalid ability guess/.test(e)))
  assert.ok(errors.some((e) => /expect_all must list at least two targets/.test(e)))
  assert.ok(errors.some((e) => /use either expect or expect_all/.test(e)))
  assert.ok(errors.some((e) => /unknown target scenes\/missing/.test(e)))
})

test('index lists every scene, note and self page with its summary', () => {
  const dir = fixture()
  try {
    const entries = index(dir)
    assert.deepEqual(
      entries.map((e) => e.id),
      ['scenes/old-release', 'scenes/team-app', 'scenes/undo-checkout', 'notes/bff-design', 'self/core', 'self/engineering'],
    )
    assert.deepEqual(entries[2], { id: 'scenes/undo-checkout', kind: 'scenes', status: 'waiting', summary: 'Undo checkout 锁单修复' })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('recall expands synonym groups', () => {
  const dir = fixture({
    'scenes/report-send.md': scene({ summary: 'Report Card 缺少发送入口', status: 'active' }),
  })
  try {
    assert.equal(recall({ cues: ['报告卡'], baseRoot: dir }).results[0].id, 'scenes/report-send')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('active view groups open child scenes and flags stale evidence and owner attention', () => {
  const dir = fixture()
  const previous = process.env.BRAIN_TODAY
  process.env.BRAIN_TODAY = '2026-11-20'
  try {
    loadGraph(dir)
    const view = buildActiveView(dir)
    assert.match(view.text, /## \[\[scenes\/team-app\]\]/)
    assert.match(view.text, /\[\[scenes\/undo-checkout\]\]（waiting · 证据 2026-11-02 · 过期 · 需要 Owner）/)
    assert.doesNotMatch(view.text, /old-release/)
    assert.equal(view.needsOwner, 1)
  } finally {
    if (previous === undefined) delete process.env.BRAIN_TODAY
    else process.env.BRAIN_TODAY = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('active view renders open descendants at any depth, keeping summaries only on flagged sub-scenes', () => {
  const dir = fixture({
    'scenes/feedback-daily.md': scene({ summary: '用户反馈日报', status: 'active', parent: '[[scenes/team-app]]', last_evidence_at: '2026-11-18' }),
    'scenes/acme-followup.md': scene({ summary: 'Acme 跟进', status: 'waiting', parent: '[[scenes/feedback-daily]]', last_evidence_at: '2026-11-18' }),
    'scenes/acme-deep.md': scene({ summary: 'Acme 深层问题', status: 'waiting', parent: '[[scenes/acme-followup]]', last_evidence_at: '2026-11-01', attention: 'owner' }),
    // 已结束的中间层下面仍有进行中的现场：中间层保留成一行，不计入未结束
    'scenes/closed-intake.md': scene({ summary: '已关闭的收件', status: 'ended', parent: '[[scenes/team-app]]', last_evidence_at: '2026-11-10' }),
    'scenes/report-input.md': scene({ summary: '报告卡输入', status: 'waiting', parent: '[[scenes/closed-intake]]', last_evidence_at: '2026-11-17' }),
  })
  const previous = process.env.BRAIN_TODAY
  process.env.BRAIN_TODAY = '2026-11-20'
  try {
    const view = buildActiveView(dir)
    assert.match(view.text, /^- \[\[scenes\/feedback-daily\]\]（active · 证据 2026-11-18）$/m)
    assert.match(view.text, /^ {2}- \[\[scenes\/acme-followup\]\]（waiting · 证据 2026-11-18）$/m)
    assert.match(view.text, /^ {4}- \[\[scenes\/acme-deep\]\]（waiting · 证据 2026-11-01 · 过期 · 需要 Owner）Acme 深层问题$/m)
    assert.match(view.text, /^- \[\[scenes\/closed-intake\]\]（ended · 证据 2026-11-10）$/m)
    assert.match(view.text, /^ {2}- \[\[scenes\/report-input\]\]（waiting · 证据 2026-11-17）$/m)
    assert.doesNotMatch(view.text, /old-release/)
    // team-app、undo-checkout、feedback-daily、acme-followup、acme-deep、report-input
    assert.equal(view.active, 6)
    assert.equal(view.needsOwner, 2)
    assert.ok(view.text.indexOf('acme-followup') < view.text.indexOf('acme-deep'), 'descendants follow their parent')
  } finally {
    if (previous === undefined) delete process.env.BRAIN_TODAY
    else process.env.BRAIN_TODAY = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('active view marks scenes that crossed the stale line since the last Daily run', () => {
  const dir = fixture({ 'state/automations/daily-maintenance.json': JSON.stringify({ lastSuccessfulRunAt: '2026-11-10T01:00:00Z' }) })
  const previous = process.env.BRAIN_TODAY
  process.env.BRAIN_TODAY = '2026-11-20'
  try {
    const view = buildActiveView(dir)
    // 证据 11-02：上次运行（11-10）时 8 天未过期，现在 18 天 → 新过期；team-app 证据 10-20 上次运行时已过期
    assert.match(view.text, /\[\[scenes\/undo-checkout\]\]（waiting · 证据 2026-11-02 · 新过期 · 需要 Owner）/)
    assert.match(view.text, /## \[\[scenes\/team-app\]\]（active · 证据 2026-10-20 · 过期）/)
    assert.equal(view.newlyStale, 1)
    // 持续过期单列，带天数，供 Daily 从最旧的开始轮流复查；新过期的不重复列入
    assert.match(view.text, /## 持续过期\n\n- \[\[scenes\/team-app\]\]（证据 2026-10-20 · 已 31 天）\n\n## 需要 Owner/)
  } finally {
    if (previous === undefined) delete process.env.BRAIN_TODAY
    else process.env.BRAIN_TODAY = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the view lists the notes reviewed longest ago, never-reviewed first, and lint checks the date', () => {
  const note = (reviewed_at) => scene({ summary: '一条经验', when: '用到时', ...(reviewed_at ? { reviewed_at } : {}) }, '# 经验\n\n内容。\n')
  const dir = fixture({
    'notes/a-old.md': note('2026-10-01'),
    'notes/b-recent.md': note('2026-11-15'),
    'notes/c-never.md': note(),
    'notes/d-mid.md': note('2026-10-20'),
  })
  try {
    const view = buildActiveView(dir)
    // bff-design 与 c-never 都没复查过，按路径排；之后是复查日期最旧的
    assert.match(view.text, /## 经验复查\n\n- \[\[notes\/bff-design\]\]（未复查过）\n- \[\[notes\/c-never\]\]（未复查过）\n- \[\[notes\/a-old\]\]（上次复查 2026-10-01）\n$/)
    assert.equal(view.notes, 5)
    assert.equal(view.neverReviewed, 2)
    assert.deepEqual(lintBrain(dir).errors, [])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
  assert.ok(lintErrors({ 'notes/bad.md': note('上周') }).some((e) => /notes\/bad\.md: reviewed_at must be YYYY-MM-DD/.test(e)))
})

test('the view prioritizes frequently recalled notes for review while keeping recently reviewed ones behind', () => {
  const note = (reviewed_at) => scene({ summary: '一条经验', when: '用到时', ...(reviewed_at ? { reviewed_at } : {}) }, '# 经验\n\n内容。\n')
  const todayIso = new Date().toISOString()
  const recentDate = todayIso.slice(0, 10)
  const dir = fixture({
    'notes/a-cold-never.md': note(),
    'notes/z-hot-never.md': note(),
    'notes/hot-fresh.md': note(recentDate),
    'notes/hot-old.md': note('2026-10-01'),
  })
  const logFile = path.join(dir, 'recall-log.jsonl')
  const rows = [
    ...Array.from({ length: 6 }, () => ({ ts: todayIso, top: ['notes/z-hot-never', 'notes/hot-fresh', 'notes/hot-old'] })),
  ]
  fs.writeFileSync(logFile, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`)
  try {
    const view = buildActiveView(dir, { logFile })
    const section = view.text.split('## 经验复查\n\n')[1]
    assert.ok(section, 'should render review section')
    const items = section.trim().split('\n')
    assert.match(items[0], /^\- \[\[notes\/z-hot-never\]\]（未复查过 · 近 30 天想起 6 次）$/)
    assert.match(items[1], /^\- \[\[notes\/hot-old\]\]（上次复查 2026-10-01 · 近 30 天想起 6 次）$/)
    assert.ok(!items.some((line) => line.includes('notes/hot-fresh')), 'recently reviewed note should not jump the queue')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('status accuracy reads what a scene says about each PR and compares it with GitHub', () => {
  const pr = (repo, n) => `[${repo}#${n}](https://github.com/Org/${repo}/pull/${n})`
  const body = [
    '# 现状',
    '',
    `- 11/01 开 draft ${pr('app', 12)}，待 review。`,
    `- 11/05 ${pr('app', 12)} 已合入 main；${pr('app', 13)} 待复审，${pr('api', 14)} 只是参考。`,
    `- 已合入：${pr('app', 15)} 与 ${pr('app', 16)}（合入前回归通过）。`,
    `- ${pr('app', 17)} review、合入与部署都还没排。`,
    '',
    '## 出处',
    '',
    '- [[sources/personal/conversations/records/r1]]',
    '',
  ].join('\n')
  // 同一个 PR 先写待 review、后来写已合入：以终态说法为准
  assert.equal(claimOf(clausesAbout(body, 12)), 'merged')
  assert.equal(claimOf(clausesAbout(body, 13)), 'open', '同一句里别的 PR 的"已合入"不串过来')
  assert.equal(claimOf(clausesAbout(body, 14)), null, '没有状态说法的不算')
  assert.equal(claimOf(clausesAbout(body, 15)), 'merged', '状态写在前面的引导语管后面的 PR')
  assert.equal(claimOf(clausesAbout(body, 16)), 'merged')
  assert.equal(claimOf(clausesAbout(body, 17)), null, '待办里的"合入"不是已合入')

  const dir = fixture({
    'scenes/open-work.md': scene({ summary: '进行中的事', status: 'active' }, body),
    'scenes/done-work.md': scene({ summary: '结束的事', status: 'ended' }, `# 完\n\n- ${pr('app', 99)} 待合入。\n\n## 出处\n\n- [[sources/personal/conversations/records/r1]]\n`),
  })
  try {
    const claims = collectClaims(dir)
    assert.deepEqual(claims.map((c) => [c.pr, c.claim]), [['Org/app#12', 'merged'], ['Org/app#13', 'open'], ['Org/app#15', 'merged'], ['Org/app#16', 'merged']], '已结束的现场不核')
    const states = new Map([
      ['https://github.com/Org/app/pull/12', { state: 'MERGED', mergedAt: '2026-11-05T00:00:00Z' }],
      ['https://github.com/Org/app/pull/13', { state: 'MERGED', mergedAt: '2026-11-20T00:00:00Z' }],
      ['https://github.com/Org/app/pull/15', { state: 'OPEN' }],
      ['https://github.com/Org/app/pull/16', { error: 'HTTP 404' }],
    ])
    const result = compare(claims, states)
    assert.deepEqual(result.mismatches.map((m) => [m.pr, m.claim, m.actual]), [['Org/app#13', 'open', 'merged'], ['Org/app#15', 'merged', 'open']])
    assert.equal(result.checked.length, 3)
    assert.equal(result.unknown.length, 1)

    assert.equal(collectHealth(dir).groups.flatMap((g) => g.items).some((m) => m.key === 'status_accuracy'), false, '没核过就不列')
    const entry = recordAccuracy({ claims: 40, flagged: 3, confirmed: 2, unknown: 0 }, dir)
    assert.equal(entry.accuracy, 0.95)
    const metric = collectHealth(dir).groups.flatMap((g) => g.items).find((m) => m.key === 'status_accuracy')
    assert.equal(metric.value, 0.95)
    assert.equal(metric.ok, true)
    assert.deepEqual(lintBrain(dir).errors, [])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('question bank is checked against the pages before a run and scores are recorded for health', () => {
  const dir = fixture({ 'scenes/open-work.md': scene({ summary: '进行中的事', status: 'active' }, '# 现状\n\n- 11/05 方案改为 B，11/20 已上线。\n\n## 出处\n\n- [[sources/personal/conversations/records/r1]]\n') })
  const answers = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-qa-'))
  const sandbox = path.join(answers, '..', `${path.basename(answers)}-sandbox`)
  try {
    const item = (qid, type, extra) => ({ qid, type, question: `问题 ${qid}`, reference: '答案', must_include: ['要点'], evidence: ['scenes/open-work'], ...extra })
    const bank = {
      items: [
        item('q01', 'status', { evidence_quotes: [{ file: 'scenes/open-work.md', quote: '方案改为 B，11/20 已上线' }] }),
        item('q02', 'status', { evidence_quotes: [{ file: 'scenes/open-work.md', quote: '方案 A 待评估' }] }),
        item('q03', 'fact', { evidence: ['scenes/gone'], evidence_quotes: [] }),
        item('q04', 'absent', { evidence_quotes: [{ file: '(grep)', quote: '深色模式：无结果' }] }),
      ],
    }
    // 引文还在的题和"Brain 里没有"的题不报；页面被改掉引文、依据页不存在、没留引文的要重写
    assert.deepEqual(checkBank(bank, dir).map((s) => [s.qid, s.problems.length]), [['q02', 1], ['q03', 2]])

    fs.writeFileSync(path.join(answers, 'q01.md'), '已上线。\n')
    const packed = packForJudge(bank, answers)
    assert.equal(packed.items[0].answer, '已上线。')
    assert.equal(packed.items[0].reference, '答案')
    assert.deepEqual(packed.missing, ['q02', 'q03', 'q04'])

    const summary = summarizeVerdicts(bank, [{ qid: 'q01', verdict: 'correct' }, { qid: 'q02', verdict: 'wrong' }, { qid: 'q03', verdict: 'partial' }, { qid: 'q04', verdict: 'correct' }])
    assert.equal(summary.accuracy, 0.5, '部分对不算对')
    assert.deepEqual(summary.byType.status, { questions: 2, correct: 1 })
    assert.throws(() => summarizeVerdicts(bank, [{ qid: 'q99', verdict: 'correct' }]), /不在题库里/)

    const metrics = () => collectHealth(dir).groups.flatMap((g) => g.items)
    assert.equal(metrics().some((m) => m.key === 'qa_accuracy'), false, '没跑过就不列')
    const entry = recordQa(summary, { model: 'sonnet' }, dir)
    assert.equal(entry.questions, 4)
    assert.equal(metrics().find((m) => m.key === 'qa_accuracy').value, 0.5)
    assert.equal(metrics().find((m) => m.key === 'qa_age_days').value, 0)
    // 历史里只有分数，没有题目和答案
    assert.doesNotMatch(fs.readFileSync(path.join(dir, 'state/automations/qa-history.json'), 'utf8'), /问题 q01|答案/)
    assert.deepEqual(lintBrain(dir).errors, [])

    // 题库在仓库里；作答用的副本里没有题库，也没有能翻出它的 Git 历史
    fs.mkdirSync(path.dirname(path.join(dir, bankPath)), { recursive: true })
    fs.writeFileSync(path.join(dir, bankPath), JSON.stringify(bank))
    const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args])
    git('init', '-q'), git('add', '-A'), git('commit', '-qm', 'fixture')
    makeSandbox(sandbox, dir)
    assert.equal(fs.existsSync(path.join(sandbox, 'scenes/open-work.md')), true)
    assert.equal(fs.existsSync(path.join(sandbox, bankPath)), false)
    assert.equal(fs.existsSync(path.join(sandbox, '.git')), false)
    assert.throws(() => makeSandbox(sandbox, dir), /不为空/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(answers, { recursive: true, force: true })
    fs.rmSync(sandbox, { recursive: true, force: true })
  }
})

test('dormant scenes are listed apart and never count as stale', () => {
  const parked = scene(
    { summary: '等供应商回复的事', status: 'dormant', parent: '[[scenes/team-app]]', last_evidence_at: '2026-10-25' },
    '# 等供应商\n\n## 下一步\n\n- 供应商回复后恢复\n\n## 出处\n\n- [[sources/personal/conversations/records/r1]]\n',
  )
  const dir = fixture({ 'scenes/parked.md': parked })
  const previous = process.env.BRAIN_TODAY
  process.env.BRAIN_TODAY = '2026-11-20'
  try {
    const view = buildActiveView(dir)
    const [groups, dormant] = view.text.split('## 休眠')
    assert.doesNotMatch(groups, /parked/)
    assert.match(dormant, /- \[\[scenes\/parked\]\]（证据 2026-10-25）$/m)
    assert.equal(view.dormant, 1)
    assert.equal(view.stale, 2, 'only team-app and undo-checkout are stale')

    // 过期比例只看需要盯的现场：休眠不进分子也不进分母
    const stale = collectHealth(dir).groups.flatMap((g) => g.items).find((m) => m.key === 'stale_ratio')
    assert.equal(stale.value, 1)
    assert.match(stale.label, /证据过期（2\/2，另有休眠 1）/)
    assert.equal(recordHealth(collectHealth(dir), dir).counts.dormant, 1)

    // 想起时不标过期，也不像已结束的现场那样降权
    const hit = recall({ cues: ['供应商'], baseRoot: dir }).results[0]
    assert.equal(hit.id, 'scenes/parked')
    assert.equal(hit.status, 'dormant')
    assert.equal(hit.stale, false)
    const awake = fixture({ 'scenes/parked.md': parked.replace('status: dormant', 'status: waiting') })
    try {
      assert.equal(recall({ cues: ['供应商'], baseRoot: awake }).results[0].value, hit.value)
    } finally {
      fs.rmSync(awake, { recursive: true, force: true })
    }
  } finally {
    if (previous === undefined) delete process.env.BRAIN_TODAY
    else process.env.BRAIN_TODAY = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

const correctionRecord = (corrections, occurred_at = '2026-10-20', id = 'c1') =>
  scene(
    {
      id: `personal.conversations.${id}`,
      namespace: 'personal',
      source_type: 'conversations',
      title: 'Owner 纠正',
      occurred_at,
      captured_at: occurred_at,
      completeness: 'complete',
      history_only: true,
      corrections,
    },
    '# Owner 纠正\n',
  )

test('lint checks how a correction is classified and that it names the page it is about', () => {
  assert.deepEqual(
    lintErrors({
      'sources/personal/conversations/records/c1.md': correctionRecord([
        { type: 'absent' },
        { type: 'not_recalled', rule: 'notes/bff-design' },
        { type: 'not_applied', rule: 'self/engineering', read: true },
        { type: 'unknown' },
      ]),
    }),
    [],
  )
  const errors = lintErrors({
    'sources/personal/conversations/records/c1.md': correctionRecord([
      { type: 'forgot' },
      { type: 'not_applied' },
      { type: 'not_recalled', rule: 'self/missing' },
      { type: 'absent', read: false },
      { type: 'unknown', why: 'x' },
    ]),
    'sources/personal/conversations/records/c2.md': correctionRecord('not_applied', '2026-10-20', 'c2'),
  })
  assert.ok(errors.some((e) => e.includes('corrections[0] invalid type forgot')))
  assert.ok(errors.some((e) => e.includes('corrections[1] not_applied needs rule')))
  assert.ok(errors.some((e) => e.includes('corrections[2] rule not found: self/missing')))
  assert.ok(errors.some((e) => e.includes('corrections[3] read is a boolean for not_applied only')))
  assert.ok(errors.some((e) => e.includes('corrections[4] unknown field why')))
  assert.ok(errors.some((e) => e.includes('c2.md: corrections must be a non-empty list')))
})

test('health tallies the last 30 days of corrections by type and by page, without a pass mark', () => {
  const recent = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10)
  const dir = fixture({
    'sources/personal/conversations/records/c1.md': correctionRecord(
      [
        { type: 'not_applied', rule: 'self/engineering', read: true },
        { type: 'not_applied', rule: 'self/engineering.md', read: false },
        { type: 'not_recalled', rule: 'notes/bff-design' },
        { type: 'absent' },
      ],
      recent,
    ),
    'sources/personal/conversations/records/c2.md': correctionRecord([{ type: 'not_applied', rule: 'notes/bff-design' }], '2026-01-05', 'c2'),
  })
  try {
    const tally = tallyCorrections(loadGraph(dir))
    assert.equal(tally.total, 4, '超过 30 天的不计')
    assert.equal(tally.not_applied, 2)
    assert.equal(tally.unread, 1)
    assert.equal(tally.rules.not_applied, 'self/engineering ×2')
    assert.equal(tally.rules.not_recalled, 'notes/bff-design ×1')
    const health = collectHealth(dir)
    const items = health.groups.flatMap((g) => g.items).filter((m) => m.key.startsWith('corrections_'))
    assert.equal(items.length, 4)
    assert.ok(items.every((m) => m.ok && m.info), '只展示，不影响验收与告警')
    assert.match(renderHealth(health), /想起了没照做 \| 2 \| 仅展示 \| — self\/engineering ×2；其中没读 1/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('health report passes hard criteria and flags drift as soft warnings', () => {
  const dir = fixture({
    'scenes/bloated.md': scene(
      { summary: '叙述膨胀的现场', status: 'active', parent: '[[scenes/team-app]]' },
      `# 膨胀\n\n## 现状\n\n- ${'很长的状态叙述'.repeat(60)}\n\n## 下一步\n\n- 收敛\n\n## 出处\n\n- [[sources/personal/conversations/records/r1]]\n`,
    ),
    'notes/bloated.md': scene({ summary: '只增不减的方法页', when: '测试' }, `# 方法\n\n${'一行方法说明。\n'.repeat(1200)}`),
    'notes/manual.md': scene({ summary: '声明了预算的手册', when: '测试', budget_chars: 12000 }, `# 手册\n\n${'一行操作步骤。\n'.repeat(1200)}`),
  })
  try {
    const health = collectHealth(dir)
    const metric = (key) => health.groups.flatMap((g) => g.items).find((m) => m.key === key)
    assert.equal(health.passed, true)
    assert.equal(metric('lint_errors').value, 0)
    assert.equal(metric('oversized_bullets').ok, false)
    assert.equal(metric('oversized_notes').value, 1, '声明了 budget_chars 的手册不计')
    assert.equal(metric('needs_owner').value, 1)
    assert.equal(metric('unconsolidated_sources').value, 0, 'r1 is linked from a scene')
    assert.match(renderHealth(health), /验收：通过/)

    // 趋势记录：同日重跑覆盖当天，计数与指标都写入
    recordHealth(health, dir)
    const entry = recordHealth(health, dir)
    const history = JSON.parse(fs.readFileSync(path.join(dir, 'state/automations/health-history.json'), 'utf8'))
    assert.equal(history.entries.length, 1)
    assert.equal(entry.counts.scenes, 4)
    assert.equal(entry.values.lint_errors, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the CLI resolves the Brain root from the script location and logs each real query outside the repo', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-log-'))
  const log = path.join(dir, 'nested', 'recall-log.jsonl')
  const run = (args, BRAIN_RECALL_LOG) =>
    spawnSync(process.execPath, [path.join(root, 'scripts/brain-recall.mjs'), ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, BRAIN_RECALL_LOG },
    })
  try {
    const result = run(['--json', '--intent', 'knowledge', '协作规则, 不存在的线索xyz'], log)
    assert.equal(result.status, 0, result.stderr)
    assert.ok(Array.isArray(JSON.parse(result.stdout).results))
    run(['--index'], log)
    run(['协作规则'], 'off')

    const entries = readRecallLog({ file: log })
    assert.equal(entries.length, 2, 'off 时不记录')
    assert.deepEqual(entries[0].cues, ['协作规则', '不存在的线索xyz'])
    assert.equal(entries[0].intent, 'knowledge')
    assert.equal(fs.realpathSync(entries[0].cwd), fs.realpathSync(dir))
    assert.ok(entries[0].top.length > 0 && entries[0].top.length <= 5)
    assert.ok(entries[0].unmatched.includes('不存在的线索xyz'))
    assert.equal(entries[1].index, true)
    assert.ok(Array.isArray(entries[0].via), '记下调用工具')
    assert.match(run(['--log'], log).stdout, /recall 日志：1 次查询/)

    const guessed = run(['--query', 'Brain', '--top', '5'], log)
    assert.equal(guessed.status, 2, '不认识的参数不当线索')
    assert.match(guessed.stderr, /不认识的参数：--query --top/)
    run(['--from', '/repo/team-app', 'Brain'], log)
    const after = readRecallLog({ file: log })
    assert.equal(after.length, 3, '参数错误的调用不记日志')
    assert.equal(after[2].from, '/repo/team-app')
    assert.deepEqual(after[2].cues, ['Brain'])
    assert.ok(Array.isArray(after[2].rules), '记下单独列出的规则页，纠正归类时据此判断规则有没有被列出')

    // 纠正归类：按会话列出每次查询想起的页与规则页
    spawnSync(process.execPath, [path.join(root, 'scripts/brain-recall.mjs'), 'review, PR'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, BRAIN_RECALL_LOG: log, CLAUDE_CODE_SESSION_ID: 'sess-abc-123' },
    })
    const bySession = run(['--log', '--session', 'sess-abc'], log).stdout
    assert.match(bySession, /会话 sess-abc：1 次查询/)
    assert.match(bySession, fs.existsSync(path.join(root, 'self/review.md')) ? /规则页：.*self\/review/ : /规则页：/)
    assert.match(run(['--log', '--session', 'nobody'], log).stdout, /日志里没有查询记录/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('recall also searches team brain snapshots listed in the config, separately from the personal Brain', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-team-'))
  const snapshot = path.join(dir, 'team-brain.json')
  const config = path.join(dir, 'config.json')
  const page = (summary, body, extra = '') => `---\nsummary: ${summary}\n${extra}---\n\n${body}\n`
  fs.writeFileSync(snapshot, JSON.stringify({
    snapshot_fetched_at: new Date().toISOString(),
    files: [
      { path: 'scenes/obc-alert.md', content: page('OBC 告警阈值：先观察一周再调', 'Owner 决定先观察一周。见 [[notes/alert-rules]]', 'status: active\n') },
      { path: 'notes/alert-rules.md', content: page('告警规则写法', '阈值按 p99 定。') },
      { path: 'teammates/bob.md', content: page('Bob：回答先说结论', '先说结论，再给依据。') },
      { path: 'archive/scenes/old.md', content: page('OBC 告警旧现场', '已归档。') },
      { path: 'recall.py', content: 'print(1)' },
    ],
  }))
  fs.writeFileSync(config, JSON.stringify({ teamBrains: [{ name: 'Team brain', snapshot }, { name: 'Missing', snapshot: path.join(dir, 'none.json') }] }))
  try {
    const [bd, missing] = recallTeams({ cues: ['OBC', '阈值'], file: config })
    assert.equal(bd.name, 'Team brain')
    assert.equal(bd.results[0].id, 'scenes/obc-alert')
    assert.ok(!bd.results.some((r) => r.id.startsWith('archive/')), '归档页不参与')
    assert.ok(bd.results.every((r) => r.matched.length > 0), '只列直接命中的团队页')
    assert.match(missing.error, /快照不存在/)
    assert.equal(recallTeams({ cues: ['结论'], file: config })[0].results[0].id, 'teammates/bob')
    assert.deepEqual(recallTeams({ cues: ['OBC'], file: path.join(dir, 'no-config.json') }), [])

    const cli = spawnSync(process.execPath, [path.join(root, 'scripts/brain-recall.mjs'), 'OBC, 阈值'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, BRAIN_CONFIG: config, BRAIN_RECALL_LOG: 'off' },
    })
    assert.equal(cli.status, 0, cli.stderr)
    assert.match(cli.stdout, /Team brain（团队的事记在这里，快照 0 小时前）：\n- scenes\/obc-alert\.md \[active\]/)
    assert.match(cli.stdout, /Missing（团队）读不到：快照不存在/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the recall log tells who asked and from where, even when the agent first cd-ed into Brain', () => {
  const brainRoot = '/home/u/Brain'
  const where = (entry) => originOf(entry, { brainRoot, home: '/home/u' })
  assert.equal(where({ cwd: brainRoot, oldpwd: '/home/u/Repos/team-app' }), '/home/u/Repos/team-app')
  assert.equal(where({ cwd: brainRoot, oldpwd: '/home/u' }), brainRoot, 'home 不是来源')
  assert.equal(where({ cwd: brainRoot, oldpwd: `${brainRoot}/scripts` }), brainRoot)
  assert.equal(where({ cwd: '/work/run-1', oldpwd: '/home/u/Repos/team-app' }), '/work/run-1', '不在 Brain 里查时 cwd 就是来源')
  assert.equal(where({ cwd: brainRoot, oldpwd: '/x', from: '/repo/explicit' }), '/repo/explicit')
  assert.equal(where({ cwd: brainRoot }), brainRoot)

  const caller = describeCaller({ CLAUDECODE: '1', MULTICA_TASK_ID: 't', CLAUDE_CODE_SESSION_ID: 's1', OLDPWD: '/repo/a', BRAIN_RECALL_FROM: '/repo/b' }, brainRoot)
  assert.deepEqual(caller, { cwd: brainRoot, via: ['multica', 'claude-code'], oldpwd: '/repo/a', session: 's1', from: '/repo/b' })
  assert.deepEqual(describeCaller({ PATH: '/bin', OLDPWD: brainRoot }, brainRoot), { cwd: brainRoot, via: [] })

  const dir = fixture()
  const at = (minute) => `2026-12-01T01:${String(minute).padStart(2, '0')}:00.000Z`
  const entry = (minute, extra) => ({ ts: at(minute), cwd: dir, intent: 'continue', cues: ['Undo'], level: 'direct', unmatched: [], top: [], ...extra })
  try {
    const summary = summarizeRecallLog(
      [
        entry(0, { via: ['claude-code'], session: 'a', oldpwd: '/repo/team-app' }),
        entry(1, { via: ['codex'], session: 'b' }), // 同目录、同线索，但是另一个会话：不算重查
        entry(2, {}), // 早期日志没有 via
        entry(3, { via: [] }),
      ],
      dir,
    )
    assert.deepEqual(summary.byTool, { 'claude-code': 1, codex: 1, 未记录: 1, 未识别: 1 })
    assert.equal(summary.byOrigin['/repo/team-app'], 1)
    assert.equal(summary.byOrigin[dir], 3)
    assert.equal(summary.suspects.some((s) => s.ts === at(0)), false, '不同会话的查询不互相算重查')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the recall log summary flags non-direct queries and quick retries as suspected misses', () => {
  const dir = fixture()
  const at = (minute) => `2026-12-01T01:${String(minute).padStart(2, '0')}:00.000Z`
  const entry = (minute, cwd, level, top, cues = ['Undo', '锁单']) => ({ ts: at(minute), cwd, intent: 'continue', cues, level, unmatched: [], top })
  try {
    const summary = summarizeRecallLog(
      [
        entry(0, '/repo/a', 'direct', ['scenes/undo-checkout']), // 5 分钟后同目录带同一线索又查：重查
        entry(2, '/repo/a', 'direct', ['notes/bff-design'], ['BFF', '聚合']), // 接着查另一件事，不算重查
        entry(5, '/repo/a', 'direct', ['scenes/team-app'], ['undo', 'checkout']),
        entry(6, '/repo/b', 'associative', ['notes/bff-design']),
        { ts: at(7), cwd: '/repo/b', index: true },
        entry(40, '/repo/a', 'direct', ['scenes/team-app']), // 距上一次超过 10 分钟，不算重查
      ],
      dir,
    )
    assert.equal(summary.queries, 5)
    assert.equal(summary.indexLookups, 1)
    assert.deepEqual(summary.levels, { direct: 4, partial: 0, associative: 1 })
    assert.deepEqual(summary.suspects.map((s) => [s.ts, s.retried]), [[at(0), true], [at(6), false]])
    assert.ok(!summary.neverRecalled.includes('scenes/undo-checkout'))
    assert.ok(!summary.neverRecalled.includes('scenes/old-release'), '已结束的现场不算')
    assert.deepEqual(readRecallLog({ file: path.join(dir, 'missing.jsonl') }), [])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the real Brain passes lint and the hard acceptance criteria, including recall regression', () => {
  assert.deepEqual(lintBrain().errors, [])
  // 阈值只来自 system/checks/acceptance.yaml；失败时带出未命中的用例
  const failed = collectHealth().groups.flatMap((g) => g.items).filter((m) => m.hard && !m.ok)
  assert.deepEqual(failed.map((m) => `${m.label} ${m.text}（${m.limitText}）${m.detail}`), [])
})

const runs = (list) => () => JSON.stringify(list)
const upstream = { cli: 'multica', profile: 'p', workspaceId: 'w', autopilotId: 'a', name: '团队整理', maxMinutes: 0 }

test('daily waits for the team brain run of the same Singapore day', async () => {
  const date = '2026-12-09'
  assert.equal(sgDate(new Date('2026-12-08T18:30:00Z')), date, '新加坡时间已是第二天')
  assert.match(await waitForUpstream(upstream, { date, run: runs([{ triggered_at: '2026-12-09T01:40:00Z', status: 'completed', completed_at: '2026-12-09T01:52:00Z' }]) }), /今天已完成/)
  assert.match(await waitForUpstream(upstream, { date, run: runs([{ triggered_at: '2026-12-08T01:40:00Z', status: 'completed' }]) }), /今天没有运行记录/)
  assert.match(await waitForUpstream(upstream, { date, run: runs([{ triggered_at: '2026-12-09T01:40:00Z', status: 'issue_created' }]), pollMs: 0 }), /仍未完成，照常开始/)
  assert.match(await waitForUpstream(upstream, { date, run: runs([{ triggered_at: '2026-12-09T01:40:00Z', status: 'failed' }]) }), /运行失败/)
  assert.match(await waitForUpstream(upstream, { date, run: () => { throw new Error('boom') } }), /读取失败（boom）/)
  assert.equal(await waitForUpstream(undefined), '未配置上游')
})

test('daily prompt and launchd plist carry the run details', () => {
  const prompt = renderPrompt({ template: '{{date}}|{{report}}|{{upstream}}|{{before}}|{{platform}}', date: 'D', report: 'R', upstream: 'U', before: 'B', platform: 'P' })
  assert.equal(prompt, 'D|R|U|B|P')
  const plist = renderPlist({ label: 'com.brain.daily', schedule: { hour: 10, minute: 30, weekdays: [1, 5] }, script: '/b/s.mjs', node: '/n', logDir: '/l', pathEnv: '/bin' })
  assert.match(plist, /<key>Weekday<\/key><integer>1<\/integer><key>Hour<\/key><integer>10<\/integer><key>Minute<\/key><integer>30<\/integer>/)
  assert.match(plist, /<key>Weekday<\/key><integer>5<\/integer>/)
  assert.match(plist, /<string>\/b\/s\.mjs<\/string>\n\s*<string>run<\/string>/)
})

test('daily prepare and finish coordinate lock, before hooks, and watchdog status file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-daily-test-'))
  try {
    const date = '2026-12-10'
    const ran = []
    const config = { upstream, before: [['/bin/echo', 'sync_snapshot.sh']] }
    const prepared = await prepareDaily({
      dir,
      date,
      runner: 't3-code',
      config,
      startedAt: '2026-12-10T02:00:00.000Z',
      wait: async () => 'Team Brain 每日整理今天已完成（2026-12-10T01:47:00Z）',
      run: (cmd, args) => {
        ran.push([cmd, ...args])
        return ''
      },
    })
    assert.equal(prepared.status, 'ready')
    assert.equal(prepared.runner, 't3-code')
    assert.equal(prepared.before, '`sync_snapshot.sh` 完成')
    assert.deepEqual(ran, [['/bin/echo', 'sync_snapshot.sh']])

    const inProgress = JSON.parse(fs.readFileSync(path.join(dir, 'last-run.json'), 'utf8'))
    assert.equal(inProgress.date, date)
    assert.equal(inProgress.finishedAt, undefined)
    assert.equal(inProgress.runner, 't3-code')

    const concurrent = await prepareDaily({ dir, date, config, now: true })
    assert.equal(concurrent.status, 'skipped')

    const unfinishedReport = finishDaily({ dir, date, exitCode: 0, finishedAt: '2026-12-10T02:08:00.000Z' })
    assert.equal(unfinishedReport.reportWritten, false)
    assert.equal(unfinishedReport.startedAt, '2026-12-10T02:00:00.000Z')
    assert.equal(fs.existsSync(path.join(dir, 'lock')), false, 'finish 释放锁')

    fs.writeFileSync(prepared.report, '# report\n')
    const second = await prepareDaily({ dir, date, runner: 't3-code', config, now: true, run: () => '' })
    assert.equal(second.status, 'ready')
    const completed = finishDaily({ dir, date, exitCode: 0, finishedAt: '2026-12-10T02:10:00.000Z' })
    assert.equal(completed.reportWritten, true)
    assert.equal(completed.exitCode, 0)
    assert.equal(completed.runner, 't3-code')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('instance config in brain.yaml decouples owner, attention, scopes, and live source types', () => {
  const dir = fixture({
    'brain.yaml': YAML.stringify({
      version: 1,
      owner: { name: 'Alice', attention: 'alice' },
      scopes: ['personal', 'acme'],
      live_source_types: ['slack', 'linear'],
    }),
    'scenes/undo-checkout.md': scene(
      { summary: 'Undo checkout', status: 'waiting', parent: '[[scenes/team-app]]', last_evidence_at: '2026-11-02', attention: 'alice', scope: 'acme' },
      '# Undo\n\n## 下一步\n\n- 推进\n\n## 出处\n\n- [[sources/acme/docs/records/d1]]\n',
    ),
    'sources/acme/docs/records/d1.md': scene(
      {
        id: 'acme.docs.d1',
        namespace: 'acme',
        source_type: 'docs',
        title: 'Doc',
        occurred_at: '2026-12-01',
        captured_at: '2026-12-01',
        completeness: 'complete',
        artifact: 'sources/acme/docs/artifacts/d1.md',
      },
      '# Doc\n',
    ),
    'sources/acme/docs/artifacts/d1.md': 'content\n',
    'system/checks/acceptance.yaml': fs
      .readFileSync(path.join(root, 'system/checks/acceptance.yaml'), 'utf8')
  })
  try {
    assert.deepEqual(lintBrain(dir).errors, [])
    const view = buildActiveView(dir)
    assert.equal(view.needsOwner, 1)
    assert.match(view.text, /## 需要 Alice/)
    assert.doesNotMatch(view.text, /需要 Owner/)

    const health = collectHealth(dir)
    const needs = health.groups.flatMap((g) => g.items).find((m) => m.key === 'needs_owner')
    assert.equal(needs.label, '需要 Alice')
    assert.equal(needs.value, 1)

    fs.writeFileSync(path.join(dir, 'brain.yaml'), YAML.stringify({ version: 2, owner: { name: '', attention: 'BAD' }, scopes: [] }))
    const bad = lintBrain(dir).errors
    assert.ok(bad.some((e) => e.includes('brain.yaml: needs version 1')))
    assert.ok(bad.some((e) => e.includes('brain.yaml: owner.name')))
    assert.ok(bad.some((e) => e.includes('brain.yaml: owner.attention')))
    assert.ok(bad.some((e) => e.includes('brain.yaml: scopes')))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('empty and warming-up brains skip hard recall gates until min_cases while keeping lint hard', () => {
  const emptyDir = fixture({
    'system/checks/recall.yaml': YAML.stringify({ version: 1, cases: [] }),
  })
  const warmupDir = fixture({
    'system/checks/recall.yaml': YAML.stringify({
      version: 1,
      cases: [
        { set: 't', q: '不存在的命中目标', cues: ['totally-unrelated-xyz'], expect: ['scenes/undo-checkout'] },
      ],
    }),
  })
  try {
    const emptyHealth = collectHealth(emptyDir)
    assert.equal(emptyHealth.passed, true)
    const emptyHit = emptyHealth.groups.flatMap((g) => g.items).find((m) => m.key === 'recall_hit_at_5')
    assert.equal(emptyHit.info, true)
    assert.equal(emptyHit.text, '—')
    assert.match(renderHealth(emptyHealth), /新实例用例不足/)

    const warmupHealth = collectHealth(warmupDir)
    assert.equal(warmupHealth.passed, true, '正例不足 min_cases 时不因单条未命中卡死硬门槛')
    const warmupHit = warmupHealth.groups.flatMap((g) => g.items).find((m) => m.key === 'recall_hit_at_5')
    assert.equal(warmupHit.info, true)
    assert.equal(warmupHit.hard, false)

    // 结构 lint 错误在空 Brain 下依然是硬门槛
    fs.writeFileSync(path.join(emptyDir, 'scenes/broken.md'), '# missing frontmatter\n')
    assert.equal(collectHealth(emptyDir).passed, false)
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true })
    fs.rmSync(warmupDir, { recursive: true, force: true })
  }
})

test('lintBrain reports data-hygiene warnings via shared rules without turning them into hard errors', () => {
  const longBullet = `- ${'叙述'.repeat(160)}`
  const urlOnlyLongBullet = `- 短叙述 [出处](https://example.com/${'a'.repeat(400)})`
  const longBody = `# Long\n\n## 现状\n\n${longBullet}\n${urlOnlyLongBullet}\n\n${'正文'.repeat(3100)}\n\n## 下一步\n\n- 压缩\n\n## 出处\n\n- [[sources/personal/conversations/records/r1]]\n`
  const dir = fixture({
    'scenes/bloated.md': scene({ summary: '超长摘要'.repeat(30), status: 'active' }, longBody),
    'notes/bloated-note.md': scene({ summary: '经验', when: '测试时' }, `# Note\n\n${'内容'.repeat(4100)}\n`),
    'notes/budgeted-note.md': scene({ summary: '手册', when: '测试时', budget_chars: 10000 }, `# Manual\n\n${'内容'.repeat(4100)}\n`),
  })
  try {
    const res = lintBrain(dir)
    assert.deepEqual(res.errors, [])
    const kinds = res.warnings.filter((w) => w.file === 'scenes/bloated.md').map((w) => w.kind)
    assert.deepEqual(kinds.sort(), ['long_summary', 'oversized_bullet', 'oversized_scene'])
    assert.equal(res.warnings.filter((w) => w.file === 'notes/bloated-note.md').length, 1)
    assert.equal(res.warnings.filter((w) => w.file === 'notes/budgeted-note.md').length, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
