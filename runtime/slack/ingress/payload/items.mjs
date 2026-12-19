// 待处理消息的账本：一条待处理消息一行，记它的结局和状态。
// bridge、item-cli、slack-cli 在运行时位于同一目录，共用同一个 SQLite 文件。
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export const OUTCOMES = ['auto', 'semi', 'manual', 'fyi'];
export const OPEN_STATUSES = ['new', 'in_progress', 'awaiting_approval', 'awaiting_owner', 'awaiting_requester'];
const LOOKBACK_BASE_MINUTES = 10;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  message_ts TEXT NOT NULL,
  thread_ts TEXT NOT NULL,
  conversation TEXT NOT NULL,
  requester TEXT,
  requester_kind TEXT NOT NULL DEFAULT 'unknown',
  requester_title TEXT,
  entry TEXT NOT NULL,
  arrived_at INTEGER NOT NULL,
  lane TEXT,
  woken_at INTEGER,
  wake_id TEXT,
  woken_agent TEXT,
  rewoken INTEGER NOT NULL DEFAULT 0,
  outcome TEXT,
  status TEXT NOT NULL DEFAULT 'new',
  summary TEXT,
  evidence TEXT,
  reply_channel TEXT,
  reply_ts TEXT,
  sub_session TEXT,
  lookback_at INTEGER,
  lookback_step INTEGER NOT NULL DEFAULT 0,
  remind_at INTEGER,
  reminded INTEGER NOT NULL DEFAULT 0,
  approved_at INTEGER,
  closed_at INTEGER,
  eyes_by TEXT,
  topic TEXT,
  thread_title TEXT,
  reply_as TEXT,
  question TEXT,
  closed_by TEXT,
  UNIQUE (channel, message_ts)
);
CREATE INDEX IF NOT EXISTS items_status ON items (status);
CREATE INDEX IF NOT EXISTS items_conversation ON items (conversation);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notices (
  channel TEXT NOT NULL,
  ts TEXT NOT NULL,
  thread_ts TEXT NOT NULL,
  item_id INTEGER NOT NULL,
  kind TEXT,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (channel, ts)
);
CREATE INDEX IF NOT EXISTS notices_item ON notices (item_id);
CREATE TABLE IF NOT EXISTS conversation_tasks (
  conversation TEXT PRIMARY KEY,
  task TEXT NOT NULL,
  workspace_id TEXT,
  created_at INTEGER NOT NULL
);
`;

// 回头看的间隔：斐波那契数乘 10 分钟，不设上限。step 从 0 起：10、10、20、30、50、80……
export function lookbackMinutes(step) {
  let a = 1, b = 1;
  for (let i = 0; i < step; i++) [a, b] = [b, a + b];
  return a * LOOKBACK_BASE_MINUTES;
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const minutesOf = (hhmm) => { const m = HHMM.exec(hhmm); return Number(m[1]) * 60 + Number(m[2]); };
const hhmmOr = (value, fallback) => (typeof value === 'string' && HHMM.test(value) ? value : fallback);
const positiveOr = (value, fallback) => (Number.isFinite(value) && value > 0 ? value : fallback);

// 按配置结掉等 Owner 的事（ledger.autoResolve）：[{ pattern, note }]。pattern 是正则，匹配 thread 里一条消息的正文；
// note 写进依据。写错的正则、没有 pattern 的条目跳过；不写或为空时不启用。
const DEFAULT_RESOLVE_NOTE = 'thread 里已有结果';
function autoResolveRules(raw) {
  if (!Array.isArray(raw)) return [];
  const rules = [];
  for (const rule of raw) {
    if (!rule || typeof rule.pattern !== 'string' || !rule.pattern) continue;
    let regex;
    try { regex = new RegExp(rule.pattern); } catch { continue; }
    rules.push({ regex, note: typeof rule.note === 'string' && rule.note.trim() ? rule.note.trim() : DEFAULT_RESOLVE_NOTE });
  }
  return rules;
}

// config.json 里的 ledger 段。不写时只收明确 @Owner 的消息。
// rewakeMinutes 与 briefAt 不写就不启用对应的定时器。ownerChannel 为 "slack_bot" 时找 Owner 走 bot 私聊（见 owner-channel.mjs）。
// config.json 的 owner 段：助理替谁办事、自己叫什么、在 Slack 里是谁。只在启动时读，改了要重启 bridge。
// 没写 userId 时 bridge 拒绝启动，不退回任何人的默认值。
const SLACK_ID = { user: /^[UW][A-Z0-9]{8,}$/, dm: /^D[A-Z0-9]{8,}$/, any: /^[UWB][A-Z0-9]{8,}$/ };
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function readOwnerConfig(configFile) {
  let raw = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    if (parsed && typeof parsed.owner === 'object' && parsed.owner !== null) raw = parsed.owner;
  } catch {}
  const one = (v, re) => (typeof v === 'string' && re.test(v) ? v : null);
  const many = (v, re) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && re.test(x)) : []);
  const text = (v, fallback) => (typeof v === 'string' && v.trim() ? v.trim() : fallback);
  const assistant = raw.assistant && typeof raw.assistant === 'object' ? raw.assistant : {};
  const name = text(raw.name, 'Owner');
  const assistantName = text(assistant.name, 'Assistant');
  const signature = `✦ ${name}'s ${assistantName}`;
  return {
    name,
    userId: one(raw.userId, SLACK_ID.user),
    // 主人的自 DM：只读他 @自己 交办的那一条和之后的回复。
    selfDmChannel: one(raw.selfDmChannel, SLACK_ID.dm),
    assistantName,
    assistantBotUserId: one(assistant.botUserId, SLACK_ID.user),
    // 提到这些 ID 的消息不入账（例如旧助理的 bot）。
    ignoreMentions: many(raw.ignoreMentions, SLACK_ID.any),
    // 发到这些私聊时不带助理标识（例如发给另一个 AI 工具的私聊）。
    unsignedDmChannels: many(raw.unsignedDmChannels, SLACK_ID.dm),
    signature,
    // 主人账号发出、带助理标识的消息算助理自己的；不区分大小写。
    signaturePattern: new RegExp(`${escapeRegExp(name)}'s ${escapeRegExp(assistantName)}`, 'i'),
  };
}

export function readLedgerConfig(configFile) {
  let raw = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    if (parsed && typeof parsed.ledger === 'object' && parsed.ledger !== null) raw = parsed.ledger;
  } catch {}
  const entries = Array.isArray(raw.entries)
    ? raw.entries.filter((e) => ['mention', 'dm', 'eyes', 'self'].includes(e))
    : ['mention'];
  const work = raw.workHours && typeof raw.workHours === 'object' ? raw.workHours : {};
  return {
    entries,
    batchMinutes: positiveOr(raw.batchMinutes, 15),
    rewakeMinutes: positiveOr(raw.rewakeMinutes, null),
    remindAfterMinutes: positiveOr(raw.remindAfterMinutes, 120),
    ownerChannel: raw.ownerChannel === 'slack_bot' ? 'slack_bot' : null,
    // 只听 Owner 本人的频道：别人的 @、用户组和请求方回答都不入账，Owner 自己 @自己、@Siri 照常（Owner 2026-11-17）。
    ownerOnlyChannels: Array.isArray(raw.ownerOnlyChannels) ? raw.ownerOnlyChannels.filter((id) => typeof id === 'string' && /^[CG][A-Z0-9]{8,}$/.test(id)) : [],
    // 也算 @Owner 的用户组（如团队用户组）。不写时只认直接 @Owner。
    mentionGroups: Array.isArray(raw.mentionGroups) ? raw.mentionGroups.filter((id) => typeof id === 'string' && /^S[A-Z0-9]{8,}$/.test(id)) : [],
    // Owner 纳入可触发名单的 bot（Slack 用户 ID `U…` 或 bot ID `B…`）：它的请求按公司成员处理，可以走自动档（如团队调度 bot）。
    trustedBots: Array.isArray(raw.trustedBots) ? raw.trustedBots.filter((id) => typeof id === 'string' && /^[UWB][A-Z0-9]{8,}$/.test(id)) : [],
    // 频道里的回复和 :eyes: 由谁发："bot" 由助理 bot 发；不写或别的值仍以 Owner 的账号发（见 slack-cli.mjs 的 speakerFor）。
    channelIdentity: raw.channelIdentity === 'bot' ? 'bot' : 'owner',
    // bot 私聊里每件事的 thread 同步成 Slack 原生 agent 会话（状态、标题）。需要 Slack app 先开 Agent 并重装，所以默认关。
    agentSessions: raw.agentSessions === true,
    briefAt: hhmmOr(raw.briefAt, null),
    autoResolve: autoResolveRules(raw.autoResolve),
    workHours: {
      start: hhmmOr(work.start, '09:00'),
      end: hhmmOr(work.end, '19:45'),
      timezone: typeof work.timezone === 'string' && work.timezone ? work.timezone : 'Asia/Singapore',
    },
  };
}

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
export function localParts(ms, timezone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(ms));
  const get = (type) => parts.find((p) => p.type === type)?.value;
  const hour = Number(get('hour')) % 24; // 个别引擎把午夜写成 24
  return {
    weekday: WEEKDAYS[get('weekday')],
    minutes: hour * 60 + Number(get('minute')),
    date: `${get('year')}-${get('month')}-${get('day')}`,
  };
}

// 从 fromMs 起累计满 minutes 个工作分钟的时刻。工作时间是周一到周五的 start 至 end。
export function addWorkMinutes(fromMs, minutes, workHours) {
  const start = minutesOf(workHours.start);
  const end = minutesOf(workHours.end);
  let t = fromMs;
  let remaining = minutes;
  for (let guard = 0; guard < 400; guard++) {
    const { weekday, minutes: nowMin } = localParts(t, workHours.timezone);
    const workday = weekday >= 1 && weekday <= 5;
    if (!workday || nowMin >= end) { t += (24 * 60 - nowMin + start) * 60000; continue; }
    if (nowMin < start) { t += (start - nowMin) * 60000; continue; }
    const available = end - nowMin;
    if (remaining <= available) return t + remaining * 60000;
    remaining -= available;
    t += available * 60000;
  }
  return t;
}

// 是否在工作时间内：周一到周五的 start 至 end。
export function isWorkTime(ms, workHours) {
  const { weekday, minutes } = localParts(ms, workHours.timezone);
  return weekday >= 1 && weekday <= 5 && minutes >= minutesOf(workHours.start) && minutes < minutesOf(workHours.end);
}

// 今天的简报是否到点：工作日、已过 briefAt、今天还没发过。返回今天的日期或 null。
export function briefDueDate(nowMs, config, lastBriefDate) {
  if (!config.briefAt) return null;
  const { weekday, minutes, date } = localParts(nowMs, config.workHours.timezone);
  if (weekday < 1 || weekday > 5) return null;
  if (minutes < minutesOf(config.briefAt)) return null;
  return date === lastBriefDate ? null : date;
}

export function openItems(file, { now = () => Date.now() } = {}) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  // 摘要里可能有私聊内容，账本文件只给本人读写。
  try { fs.chmodSync(file, 0o600); } catch {}
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  // 早先建好的账本文件补上后来加的列。
  if (!db.prepare("SELECT 1 FROM pragma_table_info('items') WHERE name = 'woken_agent'").get()) {
    db.exec('ALTER TABLE items ADD COLUMN woken_agent TEXT');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('items') WHERE name = 'eyes_by'").get()) {
    db.exec('ALTER TABLE items ADD COLUMN eyes_by TEXT');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('items') WHERE name = 'topic'").get()) {
    db.exec('ALTER TABLE items ADD COLUMN topic TEXT');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('items') WHERE name = 'thread_title'").get()) {
    db.exec('ALTER TABLE items ADD COLUMN thread_title TEXT');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('items') WHERE name = 'reply_as'").get()) {
    db.exec('ALTER TABLE items ADD COLUMN reply_as TEXT');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('items') WHERE name = 'question'").get()) {
    db.exec('ALTER TABLE items ADD COLUMN question TEXT');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('items') WHERE name = 'closed_by'").get()) {
    db.exec('ALTER TABLE items ADD COLUMN closed_by TEXT');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('items') WHERE name = 'requester_title'").get()) {
    db.exec('ALTER TABLE items ADD COLUMN requester_title TEXT');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('conversation_tasks') WHERE name = 'workspace_id'").get()) {
    db.exec('ALTER TABLE conversation_tasks ADD COLUMN workspace_id TEXT');
  }

  const all = (sql, ...params) => db.prepare(sql).all(...params);
  const one = (sql, ...params) => db.prepare(sql).get(...params) || null;
  const run = (sql, ...params) => db.prepare(sql).run(...params);
  const marks = (list) => list.map(() => '?').join(',');
  const OPEN = OPEN_STATUSES.map((s) => `'${s}'`).join(',');

  const get = (id) => one('SELECT * FROM items WHERE id = ?', Number(id));

  function mustGet(id) {
    const item = get(id);
    if (!item) throw Object.assign(new Error('ITEM_NOT_FOUND'), { code: 'ITEM_NOT_FOUND' });
    return item;
  }

  // 记成半自动、还在等 Owner 确认（含 Owner 提补充意见后正在调整方案但尚未放行）的事，不能跳过确认直接开工或结掉。
  // 账本只认得 bot 自己记下的"半自动"；bot 一开始就记成自动的，这里拦不住。
  function isUnapprovedSemi(item) {
    return item.status === 'awaiting_approval' || (item.outcome === 'semi' && item.status === 'in_progress' && item.approved_at == null);
  }

  function mustNotAwaitApproval(item) {
    if (isUnapprovedSemi(item)) throw Object.assign(new Error('NOT_APPROVED'), { code: 'NOT_APPROVED' });
  }

  // 自动档只给公司成员。请求方身份是 bridge 查出来的，不经过 bot，所以账本可以自己把关：
  // 非成员（含外部、bot、判断不了）的事按规则记为手动，没有 Owner 的确认不能开工。Owner 加 eyes 或 @自己 交办的事是他本人的意思，放行。
  function mustBeMemberOrApproved(item) {
    if (item.entry === 'eyes' || item.entry === 'self' || item.requester_kind === 'member' || item.approved_at != null) return;
    throw Object.assign(new Error('NOT_MEMBER'), { code: 'NOT_MEMBER' });
  }

  // 等 Owner 处理或确认的事在外面有了结果：记为 done，closed_by 记是谁认定的（rule 按配置，verified 核实后）。
  // 状态已经不是等 Owner 的就不动，返回 null。
  function markResolved(id, evidence, by) {
    const changed = run(
      `UPDATE items SET status = 'done', closed_at = ?, evidence = ?, closed_by = ?
       WHERE id = ? AND status IN ('awaiting_owner', 'awaiting_approval')`, now(), evidence, by, Number(id)).changes;
    return changed ? get(id) : null;
  }

  // 进入处理中时排好第一次回头看；显式给出时间的，后续间隔从序列开头算起。
  function armLookback(id, at) {
    if (at) run('UPDATE items SET lookback_at = ?, lookback_step = 0 WHERE id = ?', at, id);
    else run('UPDATE items SET lookback_at = ?, lookback_step = 1 WHERE id = ?', now() + lookbackMinutes(0) * 60000, id);
  }

  return {
    get,

    // 入账。同一条消息（频道加消息 ts）只有一行；重复事件与多次 eyes 都落到同一行。
    record({ channel, messageTs, threadTs, conversation, requester = null, entry }) {
      const result = run(
        `INSERT OR IGNORE INTO items (channel, message_ts, thread_ts, conversation, requester, entry, arrived_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        channel, messageTs, threadTs, conversation, requester, entry, now());
      const item = one('SELECT * FROM items WHERE channel = ? AND message_ts = ?', channel, messageTs);
      return { item, created: result.changes === 1 };
    },

    // 每个 Slack 对话对应的 Multica 任务。传 workspaceId 时只在工作区一致时返回，换工作区后当作没有任务、另建一条。
    conversationTask(conversation, workspaceId = null) {
      const row = one('SELECT task, workspace_id FROM conversation_tasks WHERE conversation = ?', conversation);
      if (!row) return null;
      if (workspaceId && row.workspace_id !== workspaceId) return null;
      return row.task;
    },

    setConversationTask(conversation, task, workspaceId = null) {
      run(`INSERT INTO conversation_tasks (conversation, task, workspace_id, created_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (conversation) DO UPDATE SET task = excluded.task, workspace_id = excluded.workspace_id, created_at = excluded.created_at`,
        conversation, task, workspaceId || null, now());
    },

    // 一个对话里 Owner 最早交办（@自己）的那条消息的 ts；没有交办过就是 null。
    selfHandoverStart(conversation) {
      return one("SELECT message_ts FROM items WHERE conversation = ? AND entry = 'self' ORDER BY CAST(message_ts AS REAL) LIMIT 1", conversation)?.message_ts ?? null;
    },

    // Owner 自己在这个私聊里回了话：在他这句之前到的、还没叫醒助理的私聊消息不用助理再看，直接结成知会。返回结掉的件数。
    settleOwnerReplied(conversation, replyTs) {
      return run(
        `UPDATE items SET outcome = 'fyi', status = 'done', closed_at = ?, evidence = 'owner_replied'
         WHERE conversation = ? AND entry = 'dm' AND status = 'new' AND woken_at IS NULL
           AND CAST(message_ts AS REAL) < CAST(? AS REAL)`, now(), conversation, replyTs).changes;
    },

    enrich(id, { threadTs, conversation, requesterKind, requesterTitle }) {
      if (threadTs) run('UPDATE items SET thread_ts = ? WHERE id = ?', threadTs, id);
      if (conversation) run('UPDATE items SET conversation = ? WHERE id = ?', conversation, id);
      if (requesterKind) run('UPDATE items SET requester_kind = ? WHERE id = ?', requesterKind, id);
      if (requesterTitle) run('UPDATE items SET requester_title = ? WHERE id = ?', requesterTitle, id);
      return get(id);
    },

    // 立即交出去之前先占位。同一个对话里已有一件唤醒过但没结局、或正在处理中的事时，改为攒批；
    // evenIfBusy 为真（这个对话已经有任务，评论过去会排在当前这一轮之后）时不看这一条。
    claimImmediate(id, wakeId, agent = null, { evenIfBusy = false } = {}) {
      const item = mustGet(id);
      const busy = !evenIfBusy && one(
        `SELECT id FROM items WHERE conversation = ? AND id != ?
           AND ((status = 'new' AND woken_at IS NOT NULL) OR status = 'in_progress') LIMIT 1`,
        item.conversation, item.id);
      if (busy) {
        run("UPDATE items SET lane = 'batch' WHERE id = ?", item.id);
        return false;
      }
      run("UPDATE items SET lane = 'immediate', woken_at = ?, wake_id = ?, woken_agent = ? WHERE id = ?", now(), wakeId, agent, item.id);
      return true;
    },

    // 核实为未授权 bot 的 @消息时，撤回刚入账且尚未唤醒的记录，不污染账本与简报。
    drop(id) {
      return run("DELETE FROM items WHERE id = ? AND status = 'new' AND woken_at IS NULL", Number(id)).changes > 0;
    },

    queueForBatch(id) {
      run("UPDATE items SET lane = 'batch' WHERE id = ?", Number(id));
    },

    // 一批：攒着的事，加上本该立即唤醒却一直没唤醒成的事（进程重启、唤醒失败）。
    dueBatch(staleBefore) {
      return all(
        `SELECT * FROM items WHERE status = 'new' AND woken_at IS NULL
           AND (lane = 'batch' OR arrived_at <= ?) ORDER BY id`, staleBefore);
    },

    markWoken(ids, wakeId, agent = null) {
      if (ids.length) run(`UPDATE items SET woken_at = ?, wake_id = ?, woken_agent = ? WHERE id IN (${marks(ids)})`, now(), wakeId, agent, ...ids);
    },

    // 唤醒没有送达：放回攒批，下一批再叫。
    releaseWake(ids) {
      if (ids.length) run(`UPDATE items SET woken_at = NULL, wake_id = NULL, woken_agent = NULL, lane = 'batch' WHERE id IN (${marks(ids)})`, ...ids);
    },

    dueRewake(wokenBefore) {
      return all("SELECT * FROM items WHERE status = 'new' AND rewoken = 0 AND woken_at IS NOT NULL AND woken_at <= ? ORDER BY id", wokenBefore);
    },

    // 重新唤醒只有一次；之后仍没有结局的，到 remindAt 提醒 Owner。
    markRewoken(ids, remindAt) {
      if (ids.length) run(`UPDATE items SET rewoken = 1, remind_at = COALESCE(remind_at, ?) WHERE id IN (${marks(ids)})`, remindAt, ...ids);
    },

    dueLookback() {
      return all("SELECT * FROM items WHERE status IN ('in_progress', 'awaiting_requester') AND lookback_at IS NOT NULL AND lookback_at <= ? ORDER BY id", now());
    },

    rearmLookback(id) {
      const item = mustGet(id);
      run('UPDATE items SET lookback_at = ?, lookback_step = ? WHERE id = ?',
        now() + lookbackMinutes(item.lookback_step) * 60000, item.lookback_step + 1, item.id);
    },

    dueReminders() {
      return all(
        `SELECT * FROM items WHERE reminded = 0 AND remind_at IS NOT NULL AND remind_at <= ?
           AND (status IN ('awaiting_owner', 'awaiting_approval') OR (status = 'new' AND rewoken = 1)) ORDER BY id`, now());
    },

    markReminded(ids) {
      if (ids.length) run(`UPDATE items SET reminded = 1 WHERE id IN (${marks(ids)})`, ...ids);
    },

    // 记结局。自动进入处理中；半自动等 Owner 确认；手动等 Owner 处理；知会直接结掉。
    // topic 是助理给这件事起的短主题，发给 Owner 的通知第一行用它（Owner 2026-11-17）；
    // threadTitle 是整个 thread 在聊什么的短标题，用于 Slack agent 会话标题（不传时回退到第一件事的 topic）。
    setOutcome(id, outcome, { summary = null, remindAt = null, topic = null, threadTitle = null } = {}) {
      if (!OUTCOMES.includes(outcome)) throw Object.assign(new Error('OUTCOME_INVALID'), { code: 'OUTCOME_INVALID' });
      const item = mustGet(id);
      if (!OPEN_STATUSES.includes(item.status)) throw Object.assign(new Error('ITEM_CLOSED'), { code: 'ITEM_CLOSED' });
      if (outcome === 'auto' || outcome === 'fyi') mustNotAwaitApproval(item);
      if (outcome === 'auto') mustBeMemberOrApproved(item);
      const status = { auto: 'in_progress', semi: 'awaiting_approval', manual: 'awaiting_owner', fyi: 'done' }[outcome];
      run('UPDATE items SET outcome = ?, status = ?, summary = COALESCE(?, summary), topic = COALESCE(?, topic), thread_title = COALESCE(?, thread_title) WHERE id = ?', outcome, status, summary, topic, threadTitle, item.id);
      if (status === 'in_progress') armLookback(item.id, null);
      if (status === 'awaiting_approval' || status === 'awaiting_owner') {
        run('UPDATE items SET remind_at = ?, reminded = 0 WHERE id = ?', remindAt, item.id);
      }
      if (status === 'done') run('UPDATE items SET closed_at = ? WHERE id = ?', now(), item.id);
      return get(item.id);
    },

    // Owner 在 bot 的聊天里说可以做之后，bot 记下他的确认再执行。
    // 等确认的半自动事项（含收到补充意见后正在调整中的未放行 semi）、交给 Owner 处理的手动事项都可以这样放行；"半自动"本身只由内容决定。
    approve(id, note = null) {
      const item = mustGet(id);
      const awaiting = item.status === 'awaiting_approval' || item.status === 'awaiting_owner' || isUnapprovedSemi(item);
      if (!awaiting) throw Object.assign(new Error('NOT_AWAITING_APPROVAL'), { code: 'NOT_AWAITING_APPROVAL' });
      run("UPDATE items SET status = 'in_progress', approved_at = ?, evidence = COALESCE(?, evidence) WHERE id = ?", now(), note, item.id);
      armLookback(item.id, null);
      return get(item.id);
    },

    // Owner 在确认卡片提交了补充/修改意见（暂不放行）：事项先切入处理中，撤回卡片按钮、
    // 同步 Slack 会话为 processing 并排好回头看；仍保留 outcome='semi' 与 approved_at=null，
    // 审批硬锁继续生效（未经 approve 不能 close / outcome auto / send-item）。
    revise(id, note = null) {
      const item = mustGet(id);
      if (item.status !== 'awaiting_approval') throw Object.assign(new Error('NOT_AWAITING_APPROVAL'), { code: 'NOT_AWAITING_APPROVAL' });
      run("UPDATE items SET status = 'in_progress', remind_at = NULL, reminded = 0, evidence = COALESCE(?, evidence) WHERE id = ?", note, item.id);
      armLookback(item.id, null);
      return get(item.id);
    },

    // 先问请求方（Owner 2026-11-17：问题不明确时 Siri 自己追问）。请求方要是公司成员或 Owner 本人：bot 不会回答，外部的请求不自动回复。
    // 到 lookbackAt 还没回答，bridge 叫助理回头看（再问、按默认方案办或转给 Owner）。
    ask(id, question, lookbackAt) {
      const item = mustGet(id);
      if (!OPEN_STATUSES.includes(item.status)) throw Object.assign(new Error('ITEM_CLOSED'), { code: 'ITEM_CLOSED' });
      mustNotAwaitApproval(item);
      if (!item.requester || !['member', 'owner'].includes(item.requester_kind)) throw Object.assign(new Error('NOT_MEMBER'), { code: 'NOT_MEMBER' });
      run("UPDATE items SET status = 'awaiting_requester', question = ?, lookback_at = ?, lookback_step = 0 WHERE id = ?", question, lookbackAt, item.id);
      return get(item.id);
    },

    // 这个对话里，在等这个人回答的事。
    awaitingAnswerFrom(conversation, user) {
      return all("SELECT * FROM items WHERE conversation = ? AND requester = ? AND status = 'awaiting_requester' ORDER BY id", conversation, user);
    },

    // 请求方回答了：回到处理中，排好回头看。
    answered(ids) {
      for (const id of ids) {
        run("UPDATE items SET status = 'in_progress' WHERE id = ? AND status = 'awaiting_requester'", Number(id));
        armLookback(Number(id), null);
      }
    },

    // 派给子会话：记下是哪个会话，排好第一次回头看。
    dispatch(id, session, lookbackAt = null) {
      const item = mustGet(id);
      if (!OPEN_STATUSES.includes(item.status)) throw Object.assign(new Error('ITEM_CLOSED'), { code: 'ITEM_CLOSED' });
      mustNotAwaitApproval(item);
      if (item.status === 'awaiting_owner' && item.approved_at == null) throw Object.assign(new Error('NOT_APPROVED'), { code: 'NOT_APPROVED' });
      mustBeMemberOrApproved(item);
      run("UPDATE items SET sub_session = ?, status = 'in_progress' WHERE id = ?", session, item.id);
      armLookback(item.id, lookbackAt);
      return get(item.id);
    },

    // 只记下这件事归哪个会话或任务管，不改状态。主脑分流时用：结局由接手的一方来定。
    link(id, session) {
      const item = mustGet(id);
      run('UPDATE items SET sub_session = ? WHERE id = ?', session, item.id);
      return get(item.id);
    },

    setLookback(id, at) {
      const item = mustGet(id);
      run('UPDATE items SET lookback_at = ? WHERE id = ?', at, item.id);
      return get(item.id);
    },

    setReminder(id, at) {
      const item = mustGet(id);
      run('UPDATE items SET remind_at = ?, reminded = 0 WHERE id = ?', at, item.id);
      return get(item.id);
    },

    // 静音后续的自动提醒（Owner 在私聊点了静音按钮，或自己在原 thread 回复后自动静音）。
    muteReminder(id) {
      const item = mustGet(id);
      if (!['awaiting_owner', 'awaiting_approval'].includes(item.status)) {
        throw Object.assign(new Error('NOT_AWAITING_OWNER'), { code: 'NOT_AWAITING_OWNER' });
      }
      run('UPDATE items SET reminded = 1 WHERE id = ?', item.id);
      return get(item.id);
    },

    // 半自动事项转由 Owner 亲自手动处理（点击「我来手动办」）：切为 manual / awaiting_owner，保留原提醒时间与状态。
    takeoverByOwner(id, note = null) {
      const item = mustGet(id);
      if (item.status !== 'awaiting_approval') {
        throw Object.assign(new Error('NOT_AWAITING_APPROVAL'), { code: 'NOT_AWAITING_APPROVAL' });
      }
      run("UPDATE items SET outcome = 'manual', status = 'awaiting_owner', evidence = COALESCE(?, evidence) WHERE id = ?", note, item.id);
      return get(item.id);
    },

    // Owner 自己在原对话发了消息：静默该对话下所有未静音的等待卡片，避免 2–4 小时后再弹提醒。返回本次静音的事项列表。
    muteConversationReminders(conversation) {
      const items = all(
        "SELECT id FROM items WHERE conversation = ? AND status IN ('awaiting_owner', 'awaiting_approval') AND reminded = 0 ORDER BY id",
        conversation);
      if (!items.length) return [];
      run(`UPDATE items SET reminded = 1 WHERE id IN (${marks(items)})`, ...items.map((r) => r.id));
      return items.map((r) => get(r.id)).filter(Boolean);
    },

    close(id, evidence = null) {
      const item = mustGet(id);
      mustNotAwaitApproval(item);
      run("UPDATE items SET status = 'done', closed_at = ?, evidence = COALESCE(?, evidence) WHERE id = ?", now(), evidence, item.id);
      return get(item.id);
    },

    // 等 Owner 处理或确认的事。给了对话就只看这个对话。
    awaitingOwner(conversation = null) {
      return conversation
        ? all("SELECT * FROM items WHERE conversation = ? AND status IN ('awaiting_owner', 'awaiting_approval') ORDER BY id", conversation)
        : all("SELECT * FROM items WHERE status IN ('awaiting_owner', 'awaiting_approval') ORDER BY id");
    },

    // 按配置结掉（ledger.autoResolve）：thread 里出现了匹配的消息，说明这件事已经有了结果。
    // 只结还在等 Owner 处理或确认的事；状态已经变了（Owner 刚确认、助理刚结掉）就不动，返回 null。
    resolveByRule(id, evidence) {
      return markResolved(id, evidence, 'rule');
    },

    // 核实后结掉（item-cli resolve）：助理或 Brain Daily 核实了等 Owner 处理或确认的事已经在外面办完（PR 已合并、已部署）。
    // 只是记下事实，不是越过确认去执行，所以等 Owner 确认的事也可以结。别的状态报 NOT_AWAITING_OWNER。
    resolveVerified(id, evidence) {
      mustGet(id);
      const item = markResolved(id, evidence, 'verified');
      if (!item) throw Object.assign(new Error('NOT_AWAITING_OWNER'), { code: 'NOT_AWAITING_OWNER' });
      return item;
    },

    stop(id, note = null) {
      const item = mustGet(id);
      run("UPDATE items SET status = 'stopped', closed_at = ?, evidence = COALESCE(?, evidence) WHERE id = ?", now(), note, item.id);
      return get(item.id);
    },

    // 转给 Owner 本人处理（例如回复命中密钥格式而没有发出）。
    handToOwner(id, note, remindAt = null) {
      const item = mustGet(id);
      // 这是一件新的等 Owner 的事：提醒重新排，之前提醒过也再提醒一次。
      run(
        `UPDATE items SET outcome = 'manual', status = 'awaiting_owner', evidence = COALESCE(?, evidence),
           remind_at = ?, reminded = 0 WHERE id = ?`, note, remindAt, item.id);
      return get(item.id);
    },

    // 助理在原消息上加的 :eyes: 由谁加：user 是以 Owner 的账号，bot 是 bot 私聊里的 bot。结掉时据此去掉（Owner 2026-11-16）。
    setEyes(id, by) {
      run('UPDATE items SET eyes_by = ? WHERE id = ?', by, Number(id));
    },

    // 回复的位置，以及是谁发的：bot（频道里、bot 私聊里）还是 Owner 的账号（私聊里、--as-owner）。
    recordReply(id, channel, ts, as = null) {
      run('UPDATE items SET reply_channel = ?, reply_ts = ?, reply_as = ? WHERE id = ?', channel, ts, as, Number(id));
    },

    list({ open = false, status = null, conversation = null, session = null, wakeId = null } = {}) {
      const where = [], params = [];
      if (open) where.push(`status IN (${OPEN})`);
      if (status) { where.push('status = ?'); params.push(status); }
      if (conversation) { where.push('conversation = ?'); params.push(conversation); }
      if (session) { where.push('sub_session = ?'); params.push(session); }
      if (wakeId) { where.push('wake_id = ?'); params.push(wakeId); }
      return all(`SELECT * FROM items ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id`, ...params);
    },

    // 记完一件事之后的提醒：同一个对话、同一批里还没结的其它事。
    stillOpen(item) {
      const conversation = all(`SELECT * FROM items WHERE conversation = ? AND id != ? AND status IN (${OPEN}) ORDER BY id`, item.conversation, item.id);
      const batch = item.wake_id
        ? all(`SELECT * FROM items WHERE wake_id = ? AND id != ? AND conversation != ? AND status IN (${OPEN}) ORDER BY id`, item.wake_id, item.id, item.conversation)
        : [];
      return { conversation, batch };
    },

    // 每日简报的内容：全部没结的事、这段时间助理自动办完的事、在外面有了结果而结掉的事（按配置或核实后）、知会、Owner 确认并执行过的事。
    // Owner 自己回过而结掉的私聊只报件数，不逐条列。
    brief(dayStart, dayEnd) {
      return {
        open: all(`SELECT * FROM items WHERE status IN (${OPEN}) ORDER BY id`),
        autoDone: all("SELECT * FROM items WHERE outcome = 'auto' AND status = 'done' AND closed_at >= ? AND closed_at < ? ORDER BY id", dayStart, dayEnd),
        resolved: all("SELECT * FROM items WHERE closed_by IN ('rule', 'verified') AND closed_at >= ? AND closed_at < ? ORDER BY id", dayStart, dayEnd),
        fyi: all("SELECT * FROM items WHERE outcome = 'fyi' AND evidence IS NOT 'owner_replied' AND closed_at >= ? AND closed_at < ? ORDER BY id", dayStart, dayEnd),
        ownerReplied: one("SELECT COUNT(*) AS n FROM items WHERE evidence = 'owner_replied' AND closed_at >= ? AND closed_at < ?", dayStart, dayEnd).n,
        approved: all('SELECT * FROM items WHERE approved_at >= ? AND approved_at < ? ORDER BY id', dayStart, dayEnd),
      };
    },

    // bot 私聊里发给 Owner 的、关于某件事的通知。thread_ts 是它所在 thread 的第一条。
    recordNotice(channel, ts, threadTs, itemId, kind = null) {
      run('INSERT OR IGNORE INTO notices (channel, ts, thread_ts, item_id, kind, sent_at) VALUES (?, ?, ?, ?, ?, ?)',
        channel, ts, threadTs, Number(itemId), kind, now());
    },

    // Owner 在 bot 私聊的某个 thread 里回复：这个 thread 里的通知说的是哪件事。不是通知的 thread 返回 null。
    noticeItem(channel, threadTs) {
      const row = one('SELECT item_id FROM notices WHERE channel = ? AND thread_ts = ? ORDER BY sent_at LIMIT 1', channel, threadTs);
      return row ? get(row.item_id) : null;
    },

    // 一件事的主楼状态卡（在 bot 私聊里自成一个 thread 的那条）。事情的状态变了，就改写它（Owner 2026-11-17）。
    // 若这件事复用了同一对话已有的主楼卡，则顺着它的 noticeThread 找到那张共享主楼。
    // bot 私聊里交办的事，通知都回在 Owner 那条消息的 thread 里，没有这样的一条。
    headNotice(itemId) {
      // 私发给 Owner 的结果（kind 为 private）是交付的内容，不是状态通知，不改写。
      const own = one("SELECT channel, ts, kind FROM notices WHERE item_id = ? AND ts = thread_ts AND (kind IS NULL OR kind != 'private') ORDER BY sent_at LIMIT 1", Number(itemId));
      if (own) return own;
      const thread = this.noticeThread(itemId);
      if (!thread) return null;
      return one("SELECT channel, ts, kind FROM notices WHERE channel = ? AND ts = ? AND ts = thread_ts AND (kind IS NULL OR kind != 'private') ORDER BY sent_at LIMIT 1", thread.channel, thread.thread_ts);
    },

    // 同一对话下仍处于活跃（尚有未结事项）的主楼状态卡（不含 private 交付消息）：
    // 同 thread 同一波活跃事项复用这张主楼卡，不再反复弹新卡；若旧卡下所有事项均已结单/已停，则新开主楼卡避免埋进旧楼。
    conversationHeadNotice(conversation) {
      return one(
        `SELECT n.channel, n.ts, n.thread_ts, n.item_id, n.kind
         FROM notices n
         JOIN items i ON i.id = n.item_id
         WHERE i.conversation = ? AND n.ts = n.thread_ts AND (n.kind IS NULL OR n.kind != 'private')
           AND EXISTS (
             SELECT 1 FROM notices n2
             JOIN items i2 ON i2.id = n2.item_id
             WHERE n2.channel = n.channel AND n2.thread_ts = n.ts
               AND i2.status NOT IN ('done', 'stopped')
           )
         ORDER BY n.sent_at DESC LIMIT 1`,
        conversation);
    },

    // 一件事的第一条通知所在的 thread；之后关于这件事的通知都发在这里。
    noticeThread(itemId) {
      return one('SELECT channel, thread_ts FROM notices WHERE item_id = ? ORDER BY sent_at LIMIT 1', Number(itemId));
    },

    // bot 私聊某个 thread 里挂着的全部事项：在这个 thread 里交办的，和第一条通知发在这个 thread 的。
    // 同一个 thread 是 Slack 里的同一个 agent 会话，它的状态要看这里面所有的事。
    threadItems(channel, threadTs) {
      return all(`SELECT * FROM items WHERE (channel = ? AND thread_ts = ?)
        OR id IN (SELECT n.item_id FROM notices n WHERE n.channel = ? AND n.thread_ts = ?
          AND n.sent_at = (SELECT MIN(sent_at) FROM notices WHERE item_id = n.item_id)) ORDER BY id`, channel, threadTs, channel, threadTs);
    },

    getMeta(key) {
      return one('SELECT value FROM meta WHERE key = ?', key)?.value ?? null;
    },

    setMeta(key, value) {
      run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, String(value));
    },

    closeDb() {
      db.close();
    },
  };
}
