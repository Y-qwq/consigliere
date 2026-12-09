#!/usr/bin/env node
// Brain 端到端问答评测里的确定性步骤：跑之前校验题库，把题目发给作答的 Agent，把回答打包给判分的 Agent，跑完把结果记入历史。
// 出题、作答、判分由 Agent 做（流程见 Verify 的"端到端问答"）。检索指标量的是"找不找得到"，这里量的是"一个只靠 Brain 的 Agent 最后答没答对"。
// 题库带标准答案，放在仓库里（system/checks/qa-bank.json，recall 不索引 system/）。作答的 Agent 可以读、可以 grep，
// 所以由主 Agent 管边界：用 sandbox 生成一份不含题库、也不含 Git 历史的副本，作答只在副本里进行。
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { root, today } from './brain-recall.mjs'

export const bankPath = 'system/checks/qa-bank.json'
const defaultBank = () => process.env.BRAIN_QA_BANK || path.join(root, bankPath)
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))

// 标准答案是出题那天 Brain 里的说法，页面之后会被改。出题时为每题留了逐字引文：引文已经不在页里，说明这题的依据变了，
// 跑之前要对照页面重写标准答案或换题。"Brain 里没有"的题没有引文，只核依据页还在。
export function checkBank(bank, baseRoot = root) {
  const stale = []
  for (const item of bank.items ?? []) {
    const problems = []
    for (const id of item.evidence ?? []) if (!fs.existsSync(path.join(baseRoot, `${id}.md`))) problems.push(`依据页不存在：${id}`)
    if (item.type !== 'absent') {
      const quotes = item.evidence_quotes ?? []
      if (quotes.length === 0) problems.push('没有出处引文')
      for (const { file, quote } of quotes) {
        const target = path.join(baseRoot, file)
        if (!fs.existsSync(target) || !fs.readFileSync(target, 'utf8').includes(quote)) problems.push(`引文已不在 ${file}：${quote.slice(0, 30)}…`)
      }
    }
    if (problems.length > 0) stale.push({ qid: item.qid, type: item.type, question: item.question, problems })
  }
  return stale
}

// 作答用的副本：HEAD 的文件（git archive，不带 .git，翻不到历史里的题库），删掉题库，依赖链到原仓库。
// 未提交的改动不会进副本，所以开跑前先把记忆的改动提交。
export function makeSandbox(dir, baseRoot = root) {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0) throw new Error(`${dir} 已存在且不为空`)
  fs.mkdirSync(dir, { recursive: true })
  const archive = execFileSync('git', ['-C', baseRoot, 'archive', '--format=tar', 'HEAD'], { maxBuffer: 1 << 30 })
  execFileSync('tar', ['-x', '-C', dir], { input: archive })
  fs.rmSync(path.join(dir, bankPath), { force: true })
  const modules = path.join(baseRoot, 'node_modules')
  if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(dir, 'node_modules'))
  return dir
}

// 交给判分 Agent 的包：题目、标准答案与回答放在一起；回答目录里每题一个 <qid>.md
export function packForJudge(bank, answersDir) {
  const missing = []
  const items = (bank.items ?? []).map((item) => {
    const file = path.join(answersDir, `${item.qid}.md`)
    if (!fs.existsSync(file)) missing.push(item.qid)
    return {
      qid: item.qid,
      type: item.type,
      question: item.question,
      reference: item.reference,
      must_include: item.must_include,
      trap: item.trap ?? '',
      evidence: item.evidence ?? [],
      answer: fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '',
    }
  })
  return { items, missing }
}

// 判分结果：[{ qid, verdict: correct | partial | wrong }]。准确率只算 correct，partial 单列
export function summarizeVerdicts(bank, verdicts) {
  const typeOf = new Map((bank.items ?? []).map((item) => [item.qid, item.type]))
  const summary = { questions: 0, correct: 0, partial: 0, wrong: 0, byType: {} }
  for (const { qid, verdict } of verdicts) {
    if (!typeOf.has(qid)) throw new Error(`判分结果里的 ${qid} 不在题库里`)
    if (!['correct', 'partial', 'wrong'].includes(verdict)) throw new Error(`${qid} 的 verdict 不认识：${verdict}`)
    const type = (summary.byType[typeOf.get(qid)] ??= { questions: 0, correct: 0 })
    summary.questions += 1
    summary[verdict] += 1
    type.questions += 1
    if (verdict === 'correct') type.correct += 1
  }
  summary.accuracy = summary.questions ? Number((summary.correct / summary.questions).toFixed(4)) : 0
  return summary
}

const historyFile = (baseRoot) => path.join(baseRoot, 'state/automations/qa-history.json')

export function readQaHistory(baseRoot = root) {
  const file = historyFile(baseRoot)
  return fs.existsSync(file) ? readJson(file) : { entries: [] }
}

// 历史只记分数，不记题目与答案。同一天同一个模型重跑时覆盖
export function recordQa(summary, { model, note = '' }, baseRoot = root) {
  const history = readQaHistory(baseRoot)
  const date = today().toISOString().slice(0, 10)
  const entry = { date, model, ...summary, ...(note ? { note } : {}) }
  history.entries = [...history.entries.filter((e) => !(e.date === date && e.model === model)), entry].slice(-40)
  fs.mkdirSync(path.dirname(historyFile(baseRoot)), { recursive: true })
  fs.writeFileSync(historyFile(baseRoot), `${JSON.stringify(history, null, 2)}\n`)
  return entry
}

const spawnDirty = () => execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }).trim() !== ''

const usage = `用法：
  node scripts/brain-qa.mjs check                      跑之前：列出依据已经变了、要重写或换掉的题
  node scripts/brain-qa.mjs questions                  只输出题号与题目（JSON），用来分发给作答的 Agent
  node scripts/brain-qa.mjs sandbox <目录>              生成作答用的副本：HEAD 的文件，不含题库和 .git
  node scripts/brain-qa.mjs pack <回答目录> <输出文件>   把题目、标准答案与回答打成判分用的包
  node scripts/brain-qa.mjs record <判分结果.json> --model <作答模型> [--set <组名>] [--note <说明>]
选项：--bank <题库文件>（默认 system/checks/qa-bank.json，或环境变量 BRAIN_QA_BANK）`

function main(argv) {
  const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined)
  const [command, ...rest] = argv
  const positional = rest.filter((arg, at) => !arg.startsWith('--') && !rest[at - 1]?.startsWith('--'))
  const bankFile = option('--bank') ?? defaultBank()
  if (!['check', 'questions', 'sandbox', 'pack', 'record'].includes(command)) {
    console.error(usage)
    return 2
  }
  if (!fs.existsSync(bankFile)) {
    console.error(`找不到题库：${bankFile}（没有时按 Verify 的"端到端问答"重新出题）`)
    return 2
  }
  const bank = readJson(bankFile)
  if (command === 'check') {
    const stale = checkBank(bank)
    console.log(`题库 ${bank.items.length} 题（出题于 ${bank.version ?? '未知'}），依据已变、需要重写或换掉的 ${stale.length} 题`)
    for (const item of stale) console.log(`- ${item.qid} [${item.type}] ${item.question}\n${item.problems.map((p) => `    · ${p}`).join('\n')}`)
    const marked = bank.items.filter((item) => item.replace_next_round)
    if (marked.length) console.log(`另有 ${marked.length} 题标了下一轮换掉：${marked.map((item) => item.qid).join('、')}`)
    return 0
  }
  if (command === 'questions') {
    console.log(JSON.stringify(bank.items.map(({ qid, question }) => ({ qid, question })), null, 2))
    return 0
  }
  if (command === 'sandbox') {
    const [dir] = positional
    if (!dir) return console.error(usage), 2
    if (spawnDirty()) console.error('提醒：工作区有未提交的改动，副本只含 HEAD')
    console.log(`已生成作答副本：${makeSandbox(path.resolve(dir))}（作答的 Agent 在这里运行 recall；用完删掉）`)
    return 0
  }
  if (command === 'pack') {
    const [answersDir, out] = positional
    if (!answersDir || !out) return console.error(usage), 2
    const { items, missing } = packForJudge(bank, answersDir)
    fs.writeFileSync(out, `${JSON.stringify(items, null, 1)}\n`)
    console.log(`已打包 ${items.length} 题到 ${out}${missing.length ? `；缺回答：${missing.join('、')}` : ''}`)
    return missing.length ? 1 : 0
  }
  const [verdictsFile] = positional
  const model = option('--model')
  if (!verdictsFile || !model) return console.error(usage), 2
  const set = option('--set')
  const verdicts = readJson(verdictsFile).filter((v) => !set || v.set === set)
  const entry = recordQa(summarizeVerdicts(bank, verdicts), { model, note: option('--note') })
  console.log(`已记录 ${entry.date}（${model}）：${entry.questions} 题，对 ${entry.correct}、部分对 ${entry.partial}、错 ${entry.wrong}，准确率 ${(entry.accuracy * 100).toFixed(0)}%`)
  return 0
}

const isMain = process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]))
if (isMain) process.exitCode = main(process.argv.slice(2))
