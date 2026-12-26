// Slack App Home 工作台与活 Thread 追踪模块（轨道 2）。
// 独立按 user_id 建表与渲染：当前服务主人个人工作台，未来可直接拆出给团队看板 复用。
// 零第三方依赖，仅用 Node.js 24+ 内置 node:sqlite 与 fetch。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { findSecret, sendSlackDraft, buildTableBlock } from './owner-channel.mjs';
import { localParts } from './items.mjs';

const require = createRequire(import.meta.url);

export const WATCH_STATUSES = ['needs_reply', 'waiting', 'snoozed', 'fyi', 'archived'];
export const ACTIVE_WATCH_STATUSES = ['needs_reply', 'waiting', 'snoozed'];

const WATCH_SCHEMA = `
CREATE TABLE IF NOT EXISTS thread_watches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  thread_ts TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  pin_message_ts TEXT,
  source TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'needs_reply',
  title TEXT,
  latest_ts TEXT NOT NULL,
  latest_user TEXT,
  latest_is_bot INTEGER NOT NULL DEFAULT 0,
  latest_text TEXT,
  links_json TEXT,
  snooze_until INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  resolved_at INTEGER,
  ai_title TEXT,
  ai_summary TEXT,
  ai_priority TEXT,
  ai_reason TEXT,
  ai_triaged_ts TEXT,
  UNIQUE (user_id, channel, thread_ts)
);
CREATE INDEX IF NOT EXISTS thread_watches_user_status ON thread_watches (user_id, status);
`;

const SLACK_ID_RE = /^[UWB][A-Z0-9]{8,}$/;
const CHANNEL_ID_RE = /^[CDG][A-Z0-9]{8,}$/;
const REACTION_NAME_RE = /^[a-z0-9_+-]+$/i;
const MAX_HOME_BLOCKS = 96; // Slack views.publish 上限为 100，预留缓冲避免越界
const WITHHELD_PREVIEW = '（内容含敏感信息，请跳转原消息查看）';
const DEFAULT_FALLBACK_POLL_MIN = 15;
const DEFAULT_SNOOZE_MIN = 120;
const FYI_WINDOW_MS = 24 * 3600000;
const GUEST_THROTTLE_MS = 24 * 3600000;
const OPEN_FALLBACK_STALE_MS = 5 * 60000;
const VALID_FILTERS = new Set(['all', 'action', 'watch', 'done', 'brain']);

function positiveOr(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function compilePatterns(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) continue;
    try { out.push(new RegExp(item, 'i')); } catch {}
  }
  return out;
}

// 读取 config.json 的 home 段；不写或 enabled !== true 时关闭。
// pinReaction 禁止配置为 eyes，避免与助理委托入口冲突。
export function readHomeConfig(configFile) {
  let raw = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    if (parsed && typeof parsed.home === 'object' && parsed.home !== null) raw = parsed.home;
  } catch {}
  const rawReaction = typeof raw.pinReaction === 'string' && REACTION_NAME_RE.test(raw.pinReaction.trim())
    ? raw.pinReaction.trim().toLowerCase()
    : 'pushpin';
  const pinReaction = rawReaction === 'eyes' ? 'pushpin' : rawReaction;
  const watchBots = Array.isArray(raw.watchBots)
    ? raw.watchBots.filter((id) => typeof id === 'string' && SLACK_ID_RE.test(id))
    : [];
  const rawFyiPatterns = Array.isArray(raw.fyiPatterns)
    ? raw.fyiPatterns.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim())
    : [];
  const brainDir = typeof raw.brainDir === 'string' && raw.brainDir.trim() ? raw.brainDir.trim() : null;
  const aiTriageNote = typeof raw.aiTriageNote === 'string' && raw.aiTriageNote.trim() ? raw.aiTriageNote.trim() : '';
  const aiTriageCli = typeof raw.aiTriageCli === 'string' && raw.aiTriageCli.trim()
    ? raw.aiTriageCli.trim()
    : 'codex';
  const aiTriageArgs = Array.isArray(raw.aiTriageArgs) && raw.aiTriageArgs.every((x) => typeof x === 'string')
    ? raw.aiTriageArgs
    : ['exec', '--skip-git-repo-check', '--sandbox', 'read-only'];
  return {
    enabled: raw.enabled === true,
    pinReaction,
    watchAllBots: raw.watchAllBots === true,
    watchBots,
    fyiPatterns: compilePatterns(rawFyiPatterns),
    rawFyiPatterns,
    brainDir,
    aiTriageNote,
    aiTriageCli,
    aiTriageArgs,
    fallbackPollMinutes: positiveOr(raw.fallbackPollMinutes, DEFAULT_FALLBACK_POLL_MIN),
    snoozeMinutes: positiveOr(raw.snoozeMinutes, DEFAULT_SNOOZE_MIN),
  };
}

// Home 设置弹窗输入校验（单一定义源，供 Socket Mode 同步回显与原子保存共用）。
export function validateHomeSettingsInput({ watchAllBots = false, watchBotsRaw = '', snoozeMinutesRaw = '120', fyiPatternsRaw = '', pausedChannelsRaw = '', brainDirRaw = '', aiTriageNoteRaw = '' } = {}) {
  const errors = {};
  const splitList = (raw) => String(raw || '').split(/[\s,，]+/).map((s) => s.trim()).filter(Boolean);
  const watchBots = splitList(watchBotsRaw);
  const badBots = watchBots.filter((id) => !SLACK_ID_RE.test(id));
  if (badBots.length) errors.watch_bots_block = `Bot ID 格式不正确（需 U/W/B 开头）：${badBots.join(', ')}`;

  const snoozeMinutes = Number(String(snoozeMinutesRaw || '').trim());
  if (!Number.isInteger(snoozeMinutes) || snoozeMinutes < 5 || snoozeMinutes > 10080) {
    errors.snooze_block = '延后时长需为 5 到 10080 之间的整数分钟';
  }

  const fyiPatterns = String(fyiPatternsRaw || '').split('\n').map((s) => s.trim()).filter(Boolean);
  for (const pat of fyiPatterns) {
    try { new RegExp(pat, 'i'); } catch {
      errors.fyi_block = `正则语法无效：${pat}`;
      break;
    }
  }

  const pausedChannels = splitList(pausedChannelsRaw);
  const badChs = pausedChannels.filter((id) => !CHANNEL_ID_RE.test(id));
  if (badChs.length) errors.paused_block = `频道 ID 格式不正确（需 C/D/G 开头）：${badChs.join(', ')}`;

  const brainDir = String(brainDirRaw || '').trim();
  if (brainDir && !path.isAbsolute(brainDir)) {
    errors.brain_dir_block = 'Brain 目录需填写绝对路径，或留空关闭';
  }

  const aiTriageNote = String(aiTriageNoteRaw || '').trim();
  if (aiTriageNote && findSecret(aiTriageNote)) {
    errors.ai_note_block = '偏好说明疑似包含凭据或密钥，请移除后重试';
  }

  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, watchAllBots: Boolean(watchAllBots), watchBots, snoozeMinutes, fyiPatterns, pausedChannels, brainDir, aiTriageNote };
}

// 校验并原子保存 Home 设置弹窗提交的安全白名单字段（不碰 owner / multica / guard / secrets）。
export function applyHomeSettings(configFile, input = {}) {
  const checked = validateHomeSettingsInput(input);
  if (!checked.ok) return checked;
  const { watchAllBots, watchBots, snoozeMinutes, fyiPatterns, pausedChannels, brainDir, aiTriageNote } = checked;

  let current = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed;
  } catch {}
  const prevHome = current.home && typeof current.home === 'object' ? current.home : {};
  const nextHome = {
    ...prevHome,
    enabled: prevHome.enabled !== false,
    watchAllBots,
    watchBots,
    snoozeMinutes,
    fyiPatterns,
    ...(brainDir ? { brainDir } : {}),
    ...(aiTriageNote ? { aiTriageNote } : {}),
  };
  if (!brainDir) delete nextHome.brainDir;
  if (!aiTriageNote) delete nextHome.aiTriageNote;
  const nextConfig = { ...current, pausedChannels, home: nextHome };
  const tmpFile = `${configFile}.tmp`;
  fs.writeFileSync(tmpFile, `${JSON.stringify(nextConfig, null, 2)}\n`, { mode: 0o600 });
  try { fs.chmodSync(tmpFile, 0o600); } catch {}
  fs.renameSync(tmpFile, configFile);
  return { ok: true, home: nextHome, pausedChannels };
}

// 只读扫描 Brain 的活跃现场（scenes/*.md 中 status: active），零外部依赖，绝不写入 Brain。
export function readActiveBrainScenes(brainDir, { limit = 25 } = {}) {
  if (!brainDir) return { configured: false, scenes: [] };
  const scenesDir = path.join(brainDir, 'scenes');
  let entries = [];
  try {
    entries = fs.readdirSync(scenesDir).filter((name) => name.endsWith('.md'));
  } catch {
    return { configured: true, unavailable: true, scenes: [] };
  }
  const scenes = [];
  for (const name of entries) {
    const full = path.join(scenesDir, name);
    let head = '';
    try {
      const fd = fs.openSync(full, 'r');
      try {
        const buf = Buffer.alloc(3072);
        const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
        head = buf.subarray(0, bytes).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      continue;
    }
    if (!head.startsWith('---')) continue;
    const endIdx = head.indexOf('\n---', 3);
    if (endIdx < 0) continue;
    const fm = head.slice(3, endIdx);
    const body = head.slice(endIdx + 4);
    const field = (key) => {
      const m = fm.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'));
      if (!m) return null;
      return m[1].trim().replace(/^["']|["']$/g, '').trim();
    };
    if ((field('status') || '').toLowerCase() !== 'active') continue;
    const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim() || name.replace(/\.md$/, '');
    const summary = field('summary') || '';
    const attention = field('attention') || '';
    const lastEvidenceAt = field('last_evidence_at') || '';
    scenes.push({
      slug: name.replace(/\.md$/, ''),
      title: findSecret(heading) ? name.replace(/\.md$/, '') : heading,
      summary: findSecret(summary) ? WITHHELD_PREVIEW : summary,
      attention,
      lastEvidenceAt,
    });
  }
  scenes.sort((a, b) => {
    const attA = a.attention ? 1 : 0;
    const attB = b.attention ? 1 : 0;
    if (attA !== attB) return attB - attA;
    return String(b.lastEvidenceAt || '').localeCompare(String(a.lastEvidenceAt || ''));
  });
  return { configured: true, total: scenes.length, scenes: scenes.slice(0, limit) };
}

// 汇总本机例行任务（routines）与 Guard 守护状态，生成顶部一行极简健康灯。
export function readSystemHealth({ baseDir, rawConfig = {}, itemsStore = null, nowMs = Date.now(), timezone = 'Asia/Singapore' } = {}) {
  const today = localParts(nowMs, timezone);
  const indicators = [];
  let hasAlert = false;

  const routines = Array.isArray(rawConfig.routines) ? rawConfig.routines : [];
  for (const r of routines) {
    if (!r || typeof r.name !== 'string') continue;
    const shortName = r.name.slice(0, 12);
    if (r.statusFile) {
      let ok = true;
      let detail = '';
      try {
        const data = JSON.parse(fs.readFileSync(r.statusFile, 'utf8'));
        const isToday = data?.date === today.date;
        if (data?.exitCode !== 0 && data?.finishedAt) { ok = false; detail = '失败'; }
        else if (isToday && !data?.finishedAt) { detail = '运行中'; }
        else if (data?.date) { detail = data.date.slice(5); }
      } catch {
        detail = '无记录';
      }
      if (!ok) hasAlert = true;
      indicators.push(`${shortName} ${ok ? '✓' : '⚠'}${detail ? ` ${detail}` : ''}`);
    } else if (r.autopilotId && itemsStore) {
      const checkedDate = itemsStore.getMeta(`routine_checked:${r.autopilotId}`);
      if (checkedDate === today.date) indicators.push(`${shortName} ✓`);
      else indicators.push(`${shortName} 待检`);
    }
  }

  // Guard 守护状态
  if (baseDir) {
    try {
      const guardData = JSON.parse(fs.readFileSync(path.join(baseDir, 'guard.json'), 'utf8'));
      const totalTargets = guardData?.targets && typeof guardData.targets === 'object' ? Object.keys(guardData.targets).length : 0;
      const pendingCount = Array.isArray(guardData?.pending) ? guardData.pending.length
        : (guardData?.pending && typeof guardData.pending === 'object' ? Object.keys(guardData.pending).length : 0);
      if (totalTargets > 0) {
        if (pendingCount > 0) {
          hasAlert = true;
          indicators.push(`Guard ⚠ ${pendingCount} 待批`);
        } else {
          indicators.push(`Guard ${totalTargets}/${totalTargets} ✓`);
        }
      }
    } catch {}
  }

  return { indicators, hasAlert };
}

// 读取飞书会议自动总结状态（feishu-meetings.json），提取近期自动触发的会议记录（排除初始 seeded）。
export function readRecentFeishuMeetings(baseDir, rawConfig = {}, { limit = 5 } = {}) {
  if (!baseDir) return [];
  const stateFile = rawConfig?.feishuMeeting?.stateFile || 'feishu-meetings.json';
  const full = path.isAbsolute(stateFile) ? stateFile : path.join(baseDir, stateFile);
  let data = null;
  try {
    data = JSON.parse(fs.readFileSync(full, 'utf8'));
  } catch {
    return [];
  }
  const processed = data?.processed && typeof data.processed === 'object' ? data.processed : {};
  const list = [];
  for (const [key, val] of Object.entries(processed)) {
    if (!val || typeof val !== 'object' || val.seeded === true) continue;
    const topic = String(val.topic || key).trim();
    const at = val.triggeredAt || val.processedAt || val.createdAt || val.seenAt || '';
    list.push({
      key,
      topic: findSecret(topic) ? WITHHELD_PREVIEW : topic,
      at: String(at),
      url: typeof val.url === 'string' && !findSecret(val.url) ? val.url : null,
    });
  }
  list.sort((a, b) => b.at.localeCompare(a.at));
  return list.slice(0, limit);
}

// 提取消息里的关键外部链接（GitHub PR 与 Multica issue）和工单号线索（如 PROJ-1234）。
export function extractThreadLinks(text = '', blocks = null) {
  const combined = `${String(text || '')}\n${blocks ? JSON.stringify(blocks) : ''}`;
  const links = [];
  const seen = new Set();
  const addLink = (label, url) => {
    if (!url || seen.has(url) || findSecret(url)) return;
    seen.add(url);
    links.push({ label, url });
  };

  for (const m of combined.matchAll(/https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/(\d+)/g)) {
    addLink(`PR #${m[1]}`, m[0]);
  }
  for (const m of combined.matchAll(/https:\/\/[^\s|>"']*multica[^\s|>"']*\/issues\/[A-Za-z0-9-]+/gi)) {
    addLink('Multica', m[0]);
  }
  return links.slice(0, 4);
}

export function extractTicketHint(text = '') {
  const m = String(text || '').match(/\b([A-Z]{2,5}-\d{2,6})\b/);
  return m ? m[1] : null;
}

export function mergeLinks(existingJson, incomingLinks = []) {
  let prev = [];
  try {
    const parsed = typeof existingJson === 'string' ? JSON.parse(existingJson) : existingJson;
    if (Array.isArray(parsed)) prev = parsed.filter((l) => l && typeof l.url === 'string' && typeof l.label === 'string');
  } catch {}
  const map = new Map();
  for (const l of prev) map.set(l.url, l);
  for (const l of incomingLinks || []) {
    if (l && typeof l.url === 'string' && typeof l.label === 'string' && !findSecret(l.url)) {
      map.set(l.url, l);
    }
  }
  return [...map.values()].slice(-4);
}

// 清洗 Slack 消息正文，去掉围栏代码块、转义链接与 mention，供 Home 列表做一行预览。
export function cleanPreviewText(rawText, { userNames = new Map(), ownerId = null, ownerName = null, maxLen = 140 } = {}) {
  const src = String(rawText || '').trim();
  if (!src) return '';
  if (findSecret(src)) return WITHHELD_PREVIEW;
  let s = src
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/<@([UW][A-Z0-9]+)(?:\|([^>]+))?>/g, (_, id, label) => {
      if (ownerId && id === ownerId) return '';
      const name = label || userNames.get(id);
      return name ? `@${name}` : '@成员';
    })
    .replace(/<!subteam\^[A-Z0-9]+(?:\|(@?[^>]+))?>/g, (_, label) => (label ? (label.startsWith('@') ? label : `@${label}`) : '@用户组'))
    .replace(/<#[A-Z0-9]+\|([^>]+)>/g, '#$1')
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, '$2')
    .replace(/<(https?:\/\/[^>]+)>/g, (_, url) => {
      const pr = url.match(/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)/);
      if (pr) return `PR #${pr[1]}`;
      if (/multica/i.test(url)) return 'Multica';
      return '[链接]';
    });
  if (ownerName) {
    s = s.replace(new RegExp(`@${ownerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi'), '');
  }
  s = s.replace(/\s+/g, ' ').trim();
  if (findSecret(s)) return WITHHELD_PREVIEW;
  if (s.length > maxLen) s = `${s.slice(0, maxLen - 1)}…`;
  return s;
}

export function isFyiMessage(text, { fyiPatterns = [], autoResolve = [] } = {}) {
  const s = String(text || '');
  if (!s.trim()) return false;
  for (const re of fyiPatterns) if (re.test(s)) return true;
  for (const rule of autoResolve) if (rule?.regex && rule.regex.test(s)) return true;
  return false;
}

function tsGreaterOrEqual(a, b) {
  return Number(a || 0) >= Number(b || 0);
}

function tsGreater(a, b) {
  return Number(a || 0) > Number(b || 0);
}

// 活 Thread 追踪存储（共用 items.sqlite，独立表 thread_watches，按 user_id 隔离）。
export function openThreadWatches(file, { now = () => Date.now() } = {}) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  try { fs.chmodSync(file, 0o600); } catch {}
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(WATCH_SCHEMA);
  for (const col of ['ai_title', 'ai_summary', 'ai_priority', 'ai_reason', 'ai_triaged_ts']) {
    if (!db.prepare(`SELECT 1 FROM pragma_table_info('thread_watches') WHERE name = '${col}'`).get()) {
      db.exec(`ALTER TABLE thread_watches ADD COLUMN ${col} TEXT`);
    }
  }

  const all = (sql, ...params) => db.prepare(sql).all(...params);
  const one = (sql, ...params) => db.prepare(sql).get(...params) || null;
  const run = (sql, ...params) => db.prepare(sql).run(...params);

  const get = (id) => one('SELECT * FROM thread_watches WHERE id = ?', Number(id));
  const getByThread = (userId, channel, threadTs) =>
    one('SELECT * FROM thread_watches WHERE user_id = ? AND channel = ? AND thread_ts = ?', userId, channel, threadTs);
  const findByPinMessage = (userId, channel, pinMessageTs) =>
    one('SELECT * FROM thread_watches WHERE user_id = ? AND channel = ? AND pin_message_ts = ?', userId, channel, pinMessageTs);

  function recordBotMention(userId, { channel, threadTs, messageTs, senderId = null, text = '', links = [], title = null, isFyi = false }) {
    const t = now();
    const existing = getByThread(userId, channel, threadTs);
    if (existing) {
      const merged = JSON.stringify(mergeLinks(existing.links_json, links));
      const newer = tsGreaterOrEqual(messageTs, existing.latest_ts);
      const nextStatus = existing.pinned ? 'needs_reply' : (isFyi ? 'fyi' : 'needs_reply');
      run(
        `UPDATE thread_watches SET
          status = ?, title = COALESCE(?, title),
          latest_ts = CASE WHEN ? THEN ? ELSE latest_ts END,
          latest_user = CASE WHEN ? THEN ? ELSE latest_user END,
          latest_is_bot = CASE WHEN ? THEN 1 ELSE latest_is_bot END,
          latest_text = CASE WHEN ? THEN ? ELSE latest_text END,
          links_json = ?, snooze_until = NULL, updated_at = ?, resolved_at = NULL
         WHERE id = ?`,
        nextStatus, title || null,
        newer ? 1 : 0, messageTs,
        newer ? 1 : 0, senderId,
        newer ? 1 : 0,
        newer ? 1 : 0, text,
        merged, t, existing.id,
      );
      return get(existing.id);
    }
    const status = isFyi ? 'fyi' : 'needs_reply';
    const info = run(
      `INSERT INTO thread_watches (
        user_id, channel, thread_ts, pinned, pin_message_ts, source, status, title,
        latest_ts, latest_user, latest_is_bot, latest_text, links_json, created_at, updated_at
      ) VALUES (?, ?, ?, 0, NULL, 'bot_mention', ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      userId, channel, threadTs, status, title || null,
      messageTs, senderId, text, JSON.stringify(mergeLinks(null, links)), t, t,
    );
    return get(info.lastInsertRowid);
  }

  function pinThread(userId, { channel, threadTs, pinMessageTs, latestTs, latestUser = null, latestIsBot = false, latestText = '', links = [], title = null }) {
    const t = now();
    const effectiveTs = latestTs || pinMessageTs || threadTs;
    const isOwnerLast = Boolean(latestUser && latestUser === userId && !latestIsBot);
    const existing = getByThread(userId, channel, threadTs);
    if (existing) {
      const merged = JSON.stringify(mergeLinks(existing.links_json, links));
      const newer = tsGreaterOrEqual(effectiveTs, existing.latest_ts);
      const nextStatus = ['archived', 'fyi'].includes(existing.status)
        ? (isOwnerLast ? 'waiting' : 'needs_reply')
        : existing.status;
      run(
        `UPDATE thread_watches SET
          pinned = 1, pin_message_ts = ?, status = ?, title = COALESCE(?, title),
          latest_ts = CASE WHEN ? THEN ? ELSE latest_ts END,
          latest_user = CASE WHEN ? THEN ? ELSE latest_user END,
          latest_is_bot = CASE WHEN ? THEN ? ELSE latest_is_bot END,
          latest_text = CASE WHEN ? THEN ? ELSE latest_text END,
          links_json = ?, updated_at = ?, resolved_at = NULL
         WHERE id = ?`,
        pinMessageTs || existing.pin_message_ts, nextStatus, title || null,
        newer ? 1 : 0, effectiveTs,
        newer ? 1 : 0, latestUser,
        newer ? 1 : 0, latestIsBot ? 1 : 0,
        newer ? 1 : 0, latestText,
        merged, t, existing.id,
      );
      return get(existing.id);
    }
    const status = isOwnerLast ? 'waiting' : 'needs_reply';
    const info = run(
      `INSERT INTO thread_watches (
        user_id, channel, thread_ts, pinned, pin_message_ts, source, status, title,
        latest_ts, latest_user, latest_is_bot, latest_text, links_json, created_at, updated_at
      ) VALUES (?, ?, ?, 1, ?, 'pin', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      userId, channel, threadTs, pinMessageTs || threadTs, status, title || null,
      effectiveTs, latestUser, latestIsBot ? 1 : 0, latestText, JSON.stringify(mergeLinks(null, links)), t, t,
    );
    return get(info.lastInsertRowid);
  }

  function unpinThread(userId, channel, threadTs) {
    const existing = getByThread(userId, channel, threadTs);
    if (!existing) return null;
    const t = now();
    run(
      `UPDATE thread_watches SET pinned = 0, status = 'archived', snooze_until = NULL, updated_at = ?, resolved_at = ?
       WHERE id = ?`,
      t, t, existing.id,
    );
    return get(existing.id);
  }

  // 已追踪的 thread 里出现新消息：更新最新楼层预览并自动切换「等你处理 / 等对方 / 已消单」。
  function recordThreadActivity(userId, { channel, threadTs, messageTs, senderId = null, isBot = false, text = '', links = [], title = null, isAutoResolved = false }) {
    const existing = getByThread(userId, channel, threadTs);
    if (!existing || existing.status === 'archived') return null;
    if (!tsGreaterOrEqual(messageTs, existing.latest_ts)) return null;
    const t = now();
    const merged = JSON.stringify(mergeLinks(existing.links_json, links));
    const isOwner = Boolean(senderId && senderId === userId && !isBot);
    let nextStatus = existing.status;
    let nextSnooze = existing.snooze_until;
    let resolvedAt = existing.resolved_at;

    if (isOwner) {
      if (existing.pinned) {
        nextStatus = 'waiting';
        nextSnooze = null;
      } else {
        nextStatus = 'archived';
        nextSnooze = null;
        resolvedAt = t;
      }
    } else if (isAutoResolved && !existing.pinned) {
      nextStatus = 'archived';
      nextSnooze = null;
      resolvedAt = t;
    } else if (existing.pinned && (existing.status === 'waiting' || existing.status === 'snoozed')) {
      nextStatus = 'needs_reply';
      nextSnooze = null;
    } else if (!existing.pinned && existing.status === 'snoozed' && tsGreater(messageTs, existing.latest_ts)) {
      nextStatus = 'needs_reply';
      nextSnooze = null;
    }

    run(
      `UPDATE thread_watches SET
        status = ?, title = COALESCE(?, title),
        latest_ts = ?, latest_user = ?, latest_is_bot = ?, latest_text = ?,
        links_json = ?, snooze_until = ?, updated_at = ?, resolved_at = ?
       WHERE id = ?`,
      nextStatus, title || null,
      messageTs, senderId, isBot ? 1 : 0, text,
      merged, nextSnooze, t, resolvedAt, existing.id,
    );
    return get(existing.id);
  }

  // 在原 thread 对消息点 :white_check_mark:：只自动消掉非长期 pin 的提醒，避免误删长期追踪的 :pushpin: thread。
  function resolveByCheckReaction(userId, channel, threadTs) {
    const existing = getByThread(userId, channel, threadTs);
    if (!existing || existing.status === 'archived' || existing.pinned) return null;
    const t = now();
    run(
      `UPDATE thread_watches SET status = 'archived', snooze_until = NULL, updated_at = ?, resolved_at = ?
       WHERE id = ?`,
      t, t, existing.id,
    );
    return get(existing.id);
  }

  function resolve(id) {
    const existing = get(id);
    if (!existing) return null;
    const t = now();
    // 对 pinned thread 点「已处理」先切为 waiting（等对方下一步）；对非 pin 提醒直接归档消单。
    if (existing.pinned && existing.status === 'needs_reply') {
      run('UPDATE thread_watches SET status = ?, snooze_until = NULL, updated_at = ? WHERE id = ?', 'waiting', t, existing.id);
    } else {
      run('UPDATE thread_watches SET status = ?, pinned = 0, snooze_until = NULL, updated_at = ?, resolved_at = ? WHERE id = ?', 'archived', t, t, existing.id);
    }
    return get(existing.id);
  }

  function archive(id) {
    const existing = get(id);
    if (!existing) return null;
    const t = now();
    run('UPDATE thread_watches SET status = ?, pinned = 0, snooze_until = NULL, updated_at = ?, resolved_at = ? WHERE id = ?', 'archived', t, t, existing.id);
    return get(existing.id);
  }

  function ignoreAsFyi(id) {
    const existing = get(id);
    if (!existing) return null;
    const t = now();
    run('UPDATE thread_watches SET status = ?, pinned = 0, snooze_until = NULL, updated_at = ? WHERE id = ?', 'fyi', t, existing.id);
    return get(existing.id);
  }

  function promoteToAction(id) {
    const existing = get(id);
    if (!existing) return null;
    const t = now();
    run('UPDATE thread_watches SET status = ?, snooze_until = NULL, updated_at = ?, resolved_at = NULL WHERE id = ?', 'needs_reply', t, existing.id);
    return get(existing.id);
  }

  function snooze(id, untilMs) {
    const existing = get(id);
    if (!existing || existing.status === 'archived') return null;
    const t = now();
    run('UPDATE thread_watches SET status = ?, snooze_until = ?, updated_at = ? WHERE id = ?', 'snoozed', untilMs, t, existing.id);
    return get(existing.id);
  }

  function unsnooze(id) {
    const existing = get(id);
    if (!existing || existing.status !== 'snoozed') return null;
    const t = now();
    run('UPDATE thread_watches SET status = ?, snooze_until = NULL, updated_at = ? WHERE id = ?', 'needs_reply', t, existing.id);
    return get(existing.id);
  }

  function wakeDueSnoozed(userId) {
    const t = now();
    const due = all(
      `SELECT id FROM thread_watches WHERE user_id = ? AND status = 'snoozed' AND snooze_until IS NOT NULL AND snooze_until <= ?`,
      userId, t,
    );
    if (!due.length) return [];
    for (const row of due) {
      run('UPDATE thread_watches SET status = ?, snooze_until = NULL, updated_at = ? WHERE id = ?', 'needs_reply', t, row.id);
    }
    return due.map((row) => get(row.id));
  }

  function listForUser(userId, { fyiSinceMs = now() - FYI_WINDOW_MS } = {}) {
    return all(
      `SELECT * FROM thread_watches
       WHERE user_id = ?
         AND (status IN ('needs_reply', 'waiting', 'snoozed') OR (status = 'fyi' AND updated_at >= ?))
       ORDER BY CASE WHEN ai_priority = 'high' THEN 0 ELSE 1 END, updated_at DESC`,
      userId, fyiSinceMs,
    );
  }

  function applyAiTriage(id, { action = 'keep', priority = 'normal', title = null, summary = null, reason = null, triagedTs = null } = {}) {
    const existing = get(id);
    if (!existing || existing.status === 'archived') return null;
    const t = now();
    // 尊重主人手动 :pushpin: 的长期追踪：AI 只更新摘要/优先级，不强行降级为 fyi。
    const nextStatus = action === 'fyi' && !existing.pinned ? 'fyi' : existing.status;
    const safeAiTitle = typeof title === 'string' && title.trim() && !findSecret(title) ? title.trim().slice(0, 60) : existing.ai_title;
    const safeAiSummary = typeof summary === 'string' && summary.trim() && !findSecret(summary) ? summary.trim().slice(0, 160) : existing.ai_summary;
    const safeAiReason = typeof reason === 'string' && reason.trim() && !findSecret(reason) ? reason.trim().slice(0, 50) : null;
    const safePriority = priority === 'high' ? 'high' : 'normal';
    run(
      `UPDATE thread_watches SET
        status = ?, ai_title = ?, ai_summary = ?, ai_priority = ?, ai_reason = ?, ai_triaged_ts = ?, updated_at = ?
       WHERE id = ?`,
      nextStatus, safeAiTitle || null, safeAiSummary || null, safePriority, safeAiReason, triagedTs || existing.latest_ts, t, existing.id,
    );
    return get(existing.id);
  }

  function listActiveForPoll(userId, limit = 30) {
    return all(
      `SELECT * FROM thread_watches
       WHERE user_id = ? AND status IN ('needs_reply', 'waiting', 'snoozed')
       ORDER BY updated_at DESC LIMIT ?`,
      userId, limit,
    );
  }

  function listClosedSince(userId, sinceMs, limit = 25) {
    return all(
      `SELECT * FROM thread_watches
       WHERE user_id = ? AND status = 'archived' AND resolved_at IS NOT NULL AND resolved_at >= ?
       ORDER BY resolved_at DESC LIMIT ?`,
      userId, sinceMs, limit,
    );
  }

  function fingerprint(userId) {
    const w = one(
      `SELECT COUNT(*) AS n, COALESCE(MAX(updated_at), 0) AS max_u
       FROM thread_watches WHERE user_id = ? AND status != 'archived'`,
      userId,
    );
    return `w:${w?.n || 0}:${w?.max_u || 0}`;
  }

  return {
    get, getByThread, findByPinMessage, recordBotMention, pinThread, unpinThread, recordThreadActivity,
    resolveByCheckReaction, resolve, archive, ignoreAsFyi, promoteToAction, snooze, unsnooze,
    wakeDueSnoozed, applyAiTriage, listForUser, listActiveForPoll, listClosedSince, fingerprint,
    closeDb: () => db.close(),
  };
}

// —— Block Kit 渲染 ——
function formatRelative(ms, nowMs) {
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return '刚刚';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m 前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h 前`;
  return `${Math.floor(hours / 24)}d 前`;
}

function formatShortTime(ms, timezone) {
  const p = localParts(ms, timezone);
  const hh = String(Math.floor(p.minutes / 60)).padStart(2, '0');
  const mm = String(p.minutes % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function escapeMrkdwn(text) {
  return String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function actionBtn(text, actionId, value, style = null) {
  const b = { type: 'button', text: { type: 'plain_text', text: String(text).slice(0, 75), emoji: true }, action_id: actionId, value: String(value) };
  if (style) b.style = style;
  return b;
}

function staticSelect(actionId, placeholder, options, initialValue = null) {
  const opts = options.map((o) => ({
    text: { type: 'plain_text', text: String(o.text).slice(0, 75), emoji: true },
    value: String(o.value),
  }));
  const el = {
    type: 'static_select',
    action_id: actionId,
    placeholder: { type: 'plain_text', text: String(placeholder).slice(0, 75), emoji: true },
    options: opts,
  };
  if (initialValue !== null) {
    const matched = opts.find((o) => o.value === String(initialValue));
    if (matched) el.initial_option = matched;
  }
  return el;
}

// 从 AI CLI 文本输出中提取拟稿 JSON（{"draft":"..."}）。
export function parseAiDraftJson(rawStdout) {
  const text = String(rawStdout || '').trim();
  if (!text) return null;
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  const candidates = fenced.length ? fenced.map((m) => m[1].trim()).reverse() : [];
  candidates.push(text);
  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand);
      if (parsed && typeof parsed.draft === 'string' && parsed.draft.trim()) return parsed.draft.trim();
    } catch {}
    const start = cand.indexOf('{');
    const end = cand.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(cand.slice(start, end + 1));
        if (parsed && typeof parsed.draft === 'string' && parsed.draft.trim()) return parsed.draft.trim();
      } catch {}
    }
  }
  return null;
}

// 从 AI CLI 文本输出中提取最后一个合法 JSON 对象/数组（容忍前后提示语或代码块包裹）。
export function parseAiTriageJson(rawStdout) {
  const text = String(rawStdout || '').trim();
  if (!text) return null;
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  const candidates = fenced.length ? fenced.map((m) => m[1].trim()).reverse() : [];
  candidates.push(text);
  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && Array.isArray(parsed.items)) return parsed.items;
    } catch {}
    const start = cand.indexOf('{');
    const end = cand.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(cand.slice(start, end + 1));
        if (parsed && Array.isArray(parsed.items)) return parsed.items;
      } catch {}
    }
    const aStart = cand.indexOf('[');
    const aEnd = cand.lastIndexOf(']');
    if (aStart >= 0 && aEnd > aStart) {
      try {
        const parsed = JSON.parse(cand.slice(aStart, aEnd + 1));
        if (Array.isArray(parsed)) return parsed;
      } catch {}
    }
  }
  return null;
}

function defaultRunTriageCli(bin, args, promptText, timeoutMs = 60000) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (res) => { if (!done) { done = true; clearTimeout(timer); resolve(res); } };
    let child;
    try {
      child = spawn(bin, [...args, promptText], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      return finish({ code: 1, stdout: '', stderr: err?.message || 'SPAWN_FAILED' });
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish({ code: null, stdout, stderr: 'TIMEOUT', timedOut: true });
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => finish({ code: 1, stdout, stderr: err?.message || 'SPAWN_ERROR' }));
    child.on('close', (code) => finish({ code, stdout, stderr }));
  });
}

function parseLinks(json) {
  try {
    const arr = JSON.parse(json || '[]');
    return Array.isArray(arr) ? arr.filter((l) => l && typeof l.url === 'string' && typeof l.label === 'string') : [];
  } catch {
    return [];
  }
}

// 把标准 Markdown 摘要转为 Slack mrkdwn，避免 [label](url) 露出原始长链接或截断在 URL 中间。
export function formatSummaryMrkdwn(rawText, { maxLen = 140, ownerName = null } = {}) {
  const src = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!src) return '';
  if (findSecret(src)) return WITHHELD_PREVIEW;
  // 先把 Markdown 链接提取为占位符，按可见文字长度安全截断，再还原为 Slack <url|label>。
  const tokens = [];
  let plainWithTokens = src
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
      if (findSecret(url)) return label;
      const idx = tokens.length;
      tokens.push({ label: label.trim(), url });
      return `\u0000L${idx}\u0000`;
    })
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1');
  if (ownerName) {
    plainWithTokens = plainWithTokens
      .replace(new RegExp(`\\s*@${ownerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b\\s*`, 'gi'), ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // 按可见字符数截断（链接占位符按其 label 长度计，绝不截断在链接中间）。
  let visible = 0;
  let out = '';
  let truncated = false;
  const parts = plainWithTokens.split(/(\u0000L\d+\u0000)/);
  for (const part of parts) {
    const m = part.match(/^\u0000L(\d+)\u0000$/);
    if (m) {
      const tok = tokens[Number(m[1])];
      if (visible + tok.label.length > maxLen) { truncated = true; break; }
      out += `<${tok.url}|${escapeMrkdwn(tok.label)}>`;
      visible += tok.label.length;
    } else if (part) {
      const remain = maxLen - visible;
      if (remain <= 0) { truncated = true; break; }
      if (part.length > remain) {
        out += escapeMrkdwn(part.slice(0, Math.max(0, remain - 1)).trimEnd());
        truncated = true;
        break;
      }
      out += escapeMrkdwn(part);
      visible += part.length;
    }
  }
  return truncated ? `${out}…` : out;
}

// 构造左竖线引用块（rich_text_quote），把最新发言或摘要与标题/元信息在视觉上清晰分离。
function buildQuoteBlock(rawText, { maxLen = 150, ownerName = null, isMarkdown = false } = {}) {
  const src = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!src) return null;
  if (findSecret(src)) {
    return { type: 'rich_text', elements: [{ type: 'rich_text_quote', elements: [{ type: 'text', text: WITHHELD_PREVIEW }] }] };
  }
  let text = src;
  if (ownerName) {
    text = text.replace(new RegExp(`\\s*@${ownerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b\\s*`, 'gi'), ' ').replace(/\s+/g, ' ').trim();
  }
  const elements = [];
  let visible = 0;
  let truncated = false;
  const pushText = (chunk) => {
    if (!chunk || truncated) return;
    const remain = maxLen - visible;
    if (remain <= 0) { truncated = true; return; }
    if (chunk.length > remain) {
      elements.push({ type: 'text', text: `${chunk.slice(0, Math.max(0, remain - 1)).trimEnd()}…` });
      visible = maxLen;
      truncated = true;
    } else {
      elements.push({ type: 'text', text: chunk });
      visible += chunk.length;
    }
  };

  if (isMarkdown) {
    const cleaned = text.replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/`([^`\n]+)`/g, '$1');
    const linkRe = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
    let last = 0;
    for (const m of cleaned.matchAll(linkRe)) {
      if (m.index > last) pushText(cleaned.slice(last, m.index));
      if (truncated) break;
      const label = m[1].trim();
      const url = m[2];
      if (visible + label.length > maxLen) {
        pushText('…');
        truncated = true;
        break;
      }
      if (!findSecret(url)) elements.push({ type: 'link', url, text: label });
      else elements.push({ type: 'text', text: label });
      visible += label.length;
      last = m.index + m[0].length;
    }
    if (!truncated && last < cleaned.length) pushText(cleaned.slice(last));
  } else {
    pushText(text);
  }
  if (!elements.length) return null;
  return {
    type: 'rich_text',
    elements: [{ type: 'rich_text_quote', elements }],
  };
}

// —— 交互弹窗（Modal）构造器 ——
export function buildAiDraftModal({ targetKind, targetId, channel, threadTs, title = 'AI 起草回复', recentMessages = [], userNames = new Map(), ownerId = null, ownerName = null, replyToBotUserId = null }) {
  const namesWithOwner = new Map(userNames);
  if (ownerId && ownerName && !namesWithOwner.has(ownerId)) namesWithOwner.set(ownerId, ownerName);

  const blocks = [];
  if (recentMessages.length) {
    // 使用原生 rich_text 结构化渲染上下文，彻底避免 Slack mrkdwn 下中文标点紧贴 *加粗* 露星号与反引号错位配对。
    const rtElements = [
      { type: 'rich_text_section', elements: [{ type: 'text', text: '最近上下文', style: { bold: true } }] },
    ];
    for (const m of recentMessages.slice(-4)) {
      const uid = m.user || m.bot_id || null;
      const isBot = Boolean(m.bot_id || m.subtype === 'bot_message');
      const who = uid && uid === ownerId && !isBot ? '你' : (uid && namesWithOwner.get(uid)) || (isBot ? 'Bot' : '同事');
      const cleaned = cleanPreviewText(m.text || '', { userNames: namesWithOwner, maxLen: 160 })
        .replace(/`/g, '')
        .trim() || '（附件/无纯文本）';
      rtElements.push({
        type: 'rich_text_quote',
        elements: [
          { type: 'text', text: `${who}：`, style: { bold: true } },
          { type: 'text', text: cleaned },
        ],
      });
    }
    blocks.push({ type: 'rich_text', elements: rtElements });
    blocks.push({ type: 'divider' });
  }
  blocks.push({
    type: 'input',
    block_id: 'guidance_block',
    optional: true,
    label: { type: 'plain_text', text: '你的方向或要点（可选，留空由 AI 按上下文自动拟稿）', emoji: true },
    element: {
      type: 'plain_text_input',
      action_id: 'guidance_input',
      multiline: true,
      placeholder: { type: 'plain_text', text: '例如：同意按方案 A 合并，顺手补一下单测' },
    },
  });
  blocks.push({
    type: 'context',
    elements: [{ type: 'mrkdwn', text: '草稿会直接写入原 thread 输入框（Slack 侧边栏「草稿」），你扫一眼按 Enter 即以本人身份发出，可正常唤醒所有 Bot。' }],
  });
  return {
    type: 'modal',
    callback_id: 'home_ai_draft_modal',
    private_metadata: JSON.stringify({
      targetKind, targetId: String(targetId), channel, threadTs,
      ...(replyToBotUserId ? { replyToBotUserId } : {}),
    }),
    title: { type: 'plain_text', text: String(title || 'AI 起草回复').slice(0, 24), emoji: true },
    submit: { type: 'plain_text', text: '生成草稿', emoji: true },
    close: { type: 'plain_text', text: '取消', emoji: true },
    blocks,
  };
}

export function buildQuickDispatchModal({ ownerName = 'Owner', assistantName = 'Assistant' } = {}) {
  return {
    type: 'modal',
    callback_id: 'home_quick_dispatch_modal',
    title: { type: 'plain_text', text: `交办给 ${assistantName}`.slice(0, 24), emoji: true },
    submit: { type: 'plain_text', text: '立即交办', emoji: true },
    close: { type: 'plain_text', text: '取消', emoji: true },
    blocks: [
      {
        type: 'input',
        block_id: 'topic_block',
        optional: true,
        label: { type: 'plain_text', text: '简短主题（可选）', emoji: true },
        element: {
          type: 'plain_text_input',
          action_id: 'topic_input',
          placeholder: { type: 'plain_text', text: '例如：排查某线上告警 / 准备周会纪要' },
        },
      },
      {
        type: 'input',
        block_id: 'body_block',
        label: { type: 'plain_text', text: `交办说明（记入 ${ownerName} 与 ${assistantName} 的私聊并唤醒）`, emoji: true },
        element: {
          type: 'plain_text_input',
          action_id: 'body_input',
          multiline: true,
          placeholder: { type: 'plain_text', text: '写清目标、链接或验收标准' },
        },
      },
    ],
  };
}

export function buildSettingsModal({ rawConfig = {} } = {}) {
  const home = rawConfig.home && typeof rawConfig.home === 'object' ? rawConfig.home : {};
  const watchAllBotsOn = home.watchAllBots === true;
  const watchBotsVal = Array.isArray(home.watchBots) ? home.watchBots.join(', ') : '';
  const snoozeVal = String(Number.isFinite(home.snoozeMinutes) && home.snoozeMinutes > 0 ? home.snoozeMinutes : DEFAULT_SNOOZE_MIN);
  const fyiVal = Array.isArray(home.fyiPatterns) ? home.fyiPatterns.join('\n') : '';
  const pausedVal = Array.isArray(rawConfig.pausedChannels) ? rawConfig.pausedChannels.join(', ') : '';
  const brainDirVal = typeof home.brainDir === 'string' ? home.brainDir : '';
  const aiNoteVal = typeof home.aiTriageNote === 'string' ? home.aiTriageNote : '';
  const watchAllOpt = {
    text: { type: 'plain_text', text: '自动静默入账所有外部 Bot 的 @提及（不再只限下方列表）', emoji: true },
    value: 'watch_all_bots',
  };

  return {
    type: 'modal',
    callback_id: 'home_settings_modal',
    title: { type: 'plain_text', text: '工作台设置', emoji: true },
    submit: { type: 'plain_text', text: '保存生效', emoji: true },
    close: { type: 'plain_text', text: '取消', emoji: true },
    blocks: [
      {
        type: 'input',
        block_id: 'watch_all_bots_block',
        optional: true,
        label: { type: 'plain_text', text: 'Layer 0 全 Bot 静默监听', emoji: true },
        element: {
          type: 'checkboxes',
          action_id: 'watch_all_bots_input',
          options: [watchAllOpt],
          ...(watchAllBotsOn ? { initial_options: [watchAllOpt] } : {}),
        },
      },
      {
        type: 'input',
        block_id: 'watch_bots_block',
        optional: true,
        label: { type: 'plain_text', text: '额外指定的 Bot IDs（逗号分隔，可选）', emoji: true },
        element: {
          type: 'plain_text_input',
          action_id: 'watch_bots_input',
          initial_value: watchBotsVal,
          placeholder: { type: 'plain_text', text: '例如：U00000000002' },
        },
      },
      {
        type: 'input',
        block_id: 'snooze_block',
        label: { type: 'plain_text', text: '「稍后再看」默认延后时长（分钟）', emoji: true },
        element: {
          type: 'plain_text_input',
          action_id: 'snooze_input',
          initial_value: snoozeVal,
        },
      },
      {
        type: 'input',
        block_id: 'fyi_block',
        optional: true,
        label: { type: 'plain_text', text: '自动归为 FYI 的正则（每行一条）', emoji: true },
        element: {
          type: 'plain_text_input',
          action_id: 'fyi_input',
          multiline: true,
          initial_value: fyiVal,
          placeholder: { type: 'plain_text', text: '\\bFYI\\b' },
        },
      },
      {
        type: 'input',
        block_id: 'ai_note_block',
        optional: true,
        label: { type: 'plain_text', text: 'AI 整理长期偏好（可选）', emoji: true },
        element: {
          type: 'plain_text_input',
          action_id: 'ai_note_input',
          multiline: true,
          initial_value: aiNoteVal,
          placeholder: { type: 'plain_text', text: '例如：release 频道纯进度同步归为 FYI，线上故障标高优' },
        },
      },
      {
        type: 'input',
        block_id: 'paused_block',
        optional: true,
        label: { type: 'plain_text', text: '静音的频道 IDs（pausedChannels，逗号分隔）', emoji: true },
        element: {
          type: 'plain_text_input',
          action_id: 'paused_input',
          initial_value: pausedVal,
          placeholder: { type: 'plain_text', text: '例如：C00000000001' },
        },
      },
      {
        type: 'input',
        block_id: 'brain_dir_block',
        optional: true,
        label: { type: 'plain_text', text: '本地 Brain 目录（用于「Brain 现场」Tab，可选）', emoji: true },
        element: {
          type: 'plain_text_input',
          action_id: 'brain_dir_input',
          initial_value: brainDirVal,
          placeholder: { type: 'plain_text', text: '/Users/<you>/Brain' },
        },
      },
    ],
  };
}

export function buildGuestHomeView({ ownerName = 'the owner', ownerId = null } = {}) {
  const mention = ownerId ? `<@${ownerId}>` : ownerName;
  return {
    type: 'home',
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: `${ownerName}'s Personal Assistant`, emoji: true } },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `This workspace Home tab is private to ${mention}. For team tasks, bugs, or releases, please mention the team bot in the relevant channel.`,
        },
      },
    ],
  };
}

// 统一渲染轨道 1（助理账本 items）与轨道 2（thread_watches）及今日已办、Brain 现场、系统健康灯。
// 严格保护每个视图最多 1 个原生 table block 且总 blocks <= MAX_HOME_BLOCKS。
export function buildHomeView({
  ownerName = 'Owner',
  assistantName = 'Assistant',
  ownerId = null,
  items = [],
  watches = [],
  closedItemsToday = [],
  closedWatchesToday = [],
  recentMeetings = [],
  brainData = { configured: false, scenes: [] },
  health = { indicators: [], hasAlert: false },
  triageStatus = null,
  draftStates = new Map(),
  channelNames = new Map(),
  userNames = new Map(),
  permalinks = new Map(),
  nowMs = Date.now(),
  timezone = 'Asia/Singapore',
  snoozeMinutes = DEFAULT_SNOOZE_MIN,
  filter = 'all',
} = {}) {
  const activeMode = VALID_FILTERS.has(filter) ? filter : 'all';
  const openItems = (items || []).filter((i) => !['done', 'stopped'].includes(i.status));
  const openItemByConv = new Map();
  for (const item of openItems) {
    const key = `${item.channel}:${item.thread_ts}`;
    if (!openItemByConv.has(key)) openItemByConv.set(key, item);
  }

  // 若同一 thread 同时在轨道 1 活跃，轨道 2 合并标注避免重复卡片；保留其 pinned 标记给轨道 1 标题。
  const pinnedConvs = new Set();
  const dedupedWatches = [];
  for (const w of watches || []) {
    const key = `${w.channel}:${w.thread_ts}`;
    if (w.pinned) pinnedConvs.add(key);
    if (openItemByConv.has(key) && w.status !== 'fyi') continue;
    dedupedWatches.push(w);
  }

  const allActionCount = openItems.filter((i) => ['awaiting_approval', 'awaiting_owner'].includes(i.status)).length
    + dedupedWatches.filter((w) => w.status === 'needs_reply').length;
  const allTrackingCount = openItems.filter((i) => ['in_progress', 'awaiting_requester', 'new'].includes(i.status)).length
    + dedupedWatches.filter((w) => ['waiting', 'snoozed'].includes(w.status)).length;
  const allWatchCount = dedupedWatches.filter((w) => ['needs_reply', 'waiting', 'snoozed'].includes(w.status)).length;
  const doneCount = (closedItemsToday || []).length + (closedWatchesToday || []).length;

  const blocks = [];
  const canFit = (n) => blocks.length + n <= MAX_HOME_BLOCKS;
  const pushAll = (list) => { for (const b of list) blocks.push(b); };
  const draftActionBtn = (draftKey, actionId, targetId, fallbackUrl = null) => {
    const ds = draftStates?.get?.(draftKey);
    if (ds?.state === 'loading') return actionBtn('起草中…', 'home_noop', draftKey);
    if (ds?.state === 'ready') {
      const targetUrl = ds.url || fallbackUrl;
      if (targetUrl) {
        return {
          type: 'button',
          text: { type: 'plain_text', text: '去发草稿 ↗', emoji: true },
          url: targetUrl,
          action_id: `link_draft_${String(draftKey).replace(/[^a-zA-Z0-9_]/g, '_')}`,
        };
      }
      return actionBtn('草稿已就绪', 'home_noop', draftKey);
    }
    if (ds?.state === 'conflict' || ds?.state === 'error') return actionBtn('重试起草', actionId, targetId);
    return actionBtn('AI 起草', actionId, targetId);
  };

  const chanLabel = (ch) => {
    const name = channelNames.get(ch);
    if (name) return name;
    return ch && ch.startsWith('D') ? '私聊' : `#${ch || 'unknown'}`;
  };
  const senderLabel = (uid, isBot) => {
    if (uid && uid === ownerId && !isBot) return '你';
    if (uid && userNames.has(uid)) return userNames.get(uid);
    return isBot ? 'Bot' : '同事';
  };
  const safeTitle = (text, fallback, max = 65) => {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    if (!s || findSecret(s)) return fallback;
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  };
  const linkedTitle = (label, url) => (url ? `*<${url}|${escapeMrkdwn(label)}>*` : `*${escapeMrkdwn(label)}*`);
  const mdLink = (label, url) => {
    const clean = String(label || '').replace(/[\[\]()]/g, '').trim() || '查看';
    return url && !findSecret(url) ? `[${clean}](${url})` : clean;
  };
  const perm = (ch, ts) => permalinks.get(`${ch}:${ts}`) || null;
  const pushFooterHealth = () => {
    if (!health?.indicators?.length || health.hasAlert || !canFit(2)) return;
    blocks.push({ type: 'divider' });
    blocks.push({
      type: 'context',
      elements: [{ type: 'mrkdwn', text: `运行状态：${health.indicators.join('  ·  ')}` }],
    });
  };

  // —— 极简顶部：1 个标题 + 1 行灰字概览 + 1 排紧凑工具栏（下拉选视图 + 4 个纯字按钮） ——
  blocks.push({
    type: 'header',
    text: { type: 'plain_text', text: `${ownerName} 的工作台`, emoji: true },
  });
  const statsParts = [
    `待处理 ${allActionCount}`,
    `跟进中 ${allTrackingCount}`,
    `今日已办 ${doneCount}`,
    `更新于 ${formatShortTime(nowMs, timezone)}`,
  ];
  if (triageStatus) statsParts.push(triageStatus);
  const alertLine = health?.hasAlert && health?.indicators?.length ? `\n⚠ ${health.indicators.join('  ·  ')}` : '';
  blocks.push({
    type: 'context',
    elements: [{ type: 'mrkdwn', text: `${statsParts.join('  ·  ')}${alertLine}` }],
  });
  blocks.push({
    type: 'actions',
    block_id: 'home_toolbar',
    elements: [
      staticSelect('home_filter_select', '切换视图', [
        { text: '视图：全部', value: 'all' },
        { text: `视图：待处理 (${allActionCount})`, value: 'action' },
        { text: `视图：Pin / Bot (${allWatchCount})`, value: 'watch' },
        { text: `视图：今日已办 (${doneCount})`, value: 'done' },
        { text: '视图：Brain 现场', value: 'brain' },
      ], activeMode),
      actionBtn('AI 整理', 'home_ai_triage', 'triage'),
      actionBtn(`交办 ${assistantName}`, 'home_quick_dispatch', 'dispatch'),
      actionBtn('设置', 'home_open_settings', 'settings'),
      actionBtn('刷新', 'home_refresh', 'refresh'),
    ],
  });
  blocks.push({ type: 'divider' });

  let omitted = 0;

  // —— 独立视图：Brain 活跃现场（原生宽表） ——
  if (activeMode === 'brain') {
    const scenes = brainData?.scenes || [];
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `*Brain 活跃现场${brainData?.total ? `（${brainData.total}）` : ''}*` },
    });
    if (!brainData?.configured) {
      blocks.push({
        type: 'context',
        elements: [{ type: 'mrkdwn', text: '尚未配置 Brain 目录。点击上方「设置」填写本地 Brain 绝对路径即可查看活跃现场。' }],
      });
    } else if (brainData.unavailable) {
      blocks.push({
        type: 'context',
        elements: [{ type: 'mrkdwn', text: '读取 Brain `scenes/` 目录失败，请点击「设置」检查路径。' }],
      });
    } else if (!scenes.length) {
      blocks.push({
        type: 'context',
        elements: [{ type: 'mrkdwn', text: '当前没有 `status: active` 的活跃现场。' }],
      });
    } else {
      const tableRows = scenes.slice(0, 25).map((sc) => [
        safeTitle(sc.title, sc.slug, 34),
        sc.attention || '—',
        safeTitle(sc.summary || '—', '—', 70),
        sc.lastEvidenceAt || '—',
      ]);
      const built = buildTableBlock({
        headers: ['现场', '关注', '现状摘要', '最近证据'],
        rows: tableRows,
        align: ['left', 'left', 'left', 'right'],
      }, { blockId: 'home_brain_table' });
      if (built.block && canFit(1)) blocks.push(built.block);
      if (brainData.total > tableRows.length) {
        blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `展示前 ${tableRows.length} 条，共 ${brainData.total} 条活跃现场。` }] });
      }
    }
    pushFooterHealth();
    return { type: 'home', blocks };
  }

  // —— 独立视图：今日已办 + 飞书会议自动总结（原生宽表） ——
  if (activeMode === 'done') {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `*今日已闭环（${doneCount}）*` },
    });
    const combinedRows = [];
    for (const item of (closedItemsToday || []).slice(0, 20)) {
      const url = perm(item.channel, item.message_ts);
      const title = safeTitle(item.topic, `事项 #${item.id}`, 32);
      const kindLabel = item.outcome === 'fyi' ? `${assistantName} 知会`
        : item.closed_by === 'rule' ? '规则自动结单'
          : item.approved_at != null ? '批准执行'
            : item.outcome === 'auto' ? `${assistantName} 自动办完` : '已办完';
      const detail = safeTitle(item.evidence || item.summary || '—', '—', 55);
      combinedRows.push([
        mdLink(title, url),
        kindLabel,
        chanLabel(item.channel),
        detail,
        item.closed_at ? formatShortTime(item.closed_at, timezone) : '—',
      ]);
    }
    for (const w of (closedWatchesToday || []).slice(0, 15)) {
      const url = perm(w.channel, w.latest_ts) || perm(w.channel, w.thread_ts);
      const title = safeTitle(w.ai_title || w.title || chanLabel(w.channel), chanLabel(w.channel), 32);
      const detail = w.ai_summary || cleanPreviewText(w.latest_text || '', { userNames, ownerId, ownerName, maxLen: 55 }) || '已处理';
      combinedRows.push([
        mdLink(title, url),
        w.source === 'pin' ? 'Pin 已归档' : 'Bot 已消单',
        chanLabel(w.channel),
        detail,
        w.resolved_at ? formatShortTime(w.resolved_at, timezone) : '—',
      ]);
    }

    if (!combinedRows.length) {
      blocks.push({
        type: 'context',
        elements: [{ type: 'mrkdwn', text: '今天还没有已闭环记录。' }],
      });
    } else {
      const built = buildTableBlock({
        headers: ['事项', '方式', '频道', '结果 / 摘要', '时间'],
        rows: combinedRows.slice(0, 30),
        align: ['left', 'left', 'left', 'left', 'right'],
      }, { blockId: 'home_done_table' });
      if (built.block && canFit(1)) blocks.push(built.block);
    }

    if ((recentMeetings || []).length && canFit(3)) {
      blocks.push({ type: 'divider' });
      blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `*近期飞书会议自动总结（${recentMeetings.length}）*` } });
      for (const m of recentMeetings.slice(0, 5)) {
        if (!canFit(1)) break;
        const label = m.url ? `<${m.url}|${escapeMrkdwn(m.topic)}>` : escapeMrkdwn(m.topic);
        blocks.push({
          type: 'context',
          elements: [{ type: 'mrkdwn', text: `${label}${m.at ? `  ·  ${escapeMrkdwn(m.at.slice(0, 16).replace('T', ' '))}` : ''}` }],
        });
      }
    }
    pushFooterHealth();
    return { type: 'home', blocks };
  }

  // —— 主工作台视图：all / action / watch ——
  const approvalItems = activeMode === 'watch' ? [] : openItems.filter((i) => i.status === 'awaiting_approval');
  const ownerItems = activeMode === 'watch' ? [] : openItems.filter((i) => i.status === 'awaiting_owner');
  const progressItems = activeMode === 'all' ? openItems.filter((i) => ['in_progress', 'awaiting_requester', 'new'].includes(i.status)) : [];

  const needsReplyWatches = dedupedWatches.filter((w) => w.status === 'needs_reply');
  const waitingWatches = activeMode === 'action' ? [] : dedupedWatches.filter((w) => w.status === 'waiting');
  const snoozedWatches = activeMode === 'action' ? [] : dedupedWatches.filter((w) => w.status === 'snoozed');
  const fyiWatches = activeMode === 'action' ? [] : dedupedWatches.filter((w) => w.status === 'fyi');

  const actionTotal = approvalItems.length + ownerItems.length + needsReplyWatches.length;
  const trackingTotal = progressItems.length + waitingWatches.length + snoozedWatches.length;

  // —— 区块 1：待处理（纯字精简按钮 + 安静的「更多」下拉） ——
  blocks.push({
    type: 'section',
    text: { type: 'mrkdwn', text: `*待处理（${actionTotal}）*` },
  });

  if (actionTotal === 0) {
    blocks.push({
      type: 'context',
      elements: [{ type: 'mrkdwn', text: '当前视图没有等你处理或审批的事项。对任意消息点 `:pushpin:` 可将整个 thread 钉到这里追踪最新进展。' }],
    });
  } else {
    let renderedActions = 0;
    const addActionCard = (cardBlocks) => {
      const needDivider = renderedActions > 0;
      const needed = cardBlocks.length + (needDivider ? 1 : 0);
      if (!canFit(needed)) { omitted++; return; }
      if (needDivider) blocks.push({ type: 'divider' });
      pushAll(cardBlocks);
      renderedActions++;
    };

    // 1a. 助理待审批（轨道 1）
    for (const item of approvalItems) {
      const pinPrefix = pinnedConvs.has(`${item.channel}:${item.thread_ts}`) ? 'Pin · ' : '';
      const titleText = safeTitle(item.topic, `事项 #${item.id}`);
      const url = perm(item.channel, item.message_ts);
      const quote = buildQuoteBlock(item.summary, { maxLen: 150, ownerName, isMarkdown: true });
      const meta = `${pinPrefix}待确认  ·  ${escapeMrkdwn(chanLabel(item.channel))}  ·  ${formatRelative(item.arrived_at, nowMs)}`;
      const card = [{ type: 'section', text: { type: 'mrkdwn', text: linkedTitle(titleText, url) } }];
      if (quote) card.push(quote);
      card.push({ type: 'context', elements: [{ type: 'mrkdwn', text: meta }] });
      card.push({
        type: 'actions',
        block_id: `home_item_${item.id}`,
        elements: [
          actionBtn('按方案执行', 'item_approve', item.id, 'primary'),
          actionBtn('改指令', 'item_revise', item.id),
          actionBtn('不执行', 'item_reject', item.id, 'danger'),
          staticSelect('item_more', '更多', [
            { text: '我自己来', value: `takeover:${item.id}` },
            { text: '一键 AI 起草', value: `ai_draft:${item.id}` },
            { text: '带意图起草', value: `ai_draft_guided:${item.id}` },
          ]),
        ],
      });
      addActionCard(card);
    }

    // 1b. 助理待主人手动处理（轨道 1）
    for (const item of ownerItems) {
      const pinPrefix = pinnedConvs.has(`${item.channel}:${item.thread_ts}`) ? 'Pin · ' : '';
      const titleText = safeTitle(item.topic, `事项 #${item.id}`);
      const url = perm(item.channel, item.message_ts);
      const quote = buildQuoteBlock(item.summary, { maxLen: 150, ownerName, isMarkdown: true });
      const meta = `${pinPrefix}手动处理  ·  ${escapeMrkdwn(chanLabel(item.channel))}  ·  ${formatRelative(item.arrived_at, nowMs)}`;
      const card = [{ type: 'section', text: { type: 'mrkdwn', text: linkedTitle(titleText, url) } }];
      if (quote) card.push(quote);
      card.push({ type: 'context', elements: [{ type: 'mrkdwn', text: meta }] });
      card.push({
        type: 'actions',
        block_id: `home_item_${item.id}`,
        elements: [
          actionBtn('已办完', 'item_resolve', item.id, 'primary'),
          draftActionBtn(`item:${item.id}`, 'item_ai_draft', item.id, url),
          actionBtn('忽略', 'item_stop', item.id),
          staticSelect('item_more', '更多', [
            { text: '带意图起草', value: `ai_draft_guided:${item.id}` },
            { text: `让 ${assistantName} 办`, value: `delegate:${item.id}` },
            { text: `写指示给 ${assistantName}`, value: `revise:${item.id}` },
          ]),
        ],
      });
      addActionCard(card);
    }

    // 1c. 轨道 2：Bot @你 与 手动 :pushpin: 轮到你回复
    for (const w of needsReplyWatches) {
      const tag = w.pinned ? 'Pin' : 'Bot';
      const priPrefix = w.ai_priority === 'high' ? '*高优* · ' : '';
      const who = senderLabel(w.latest_user, Boolean(w.latest_is_bot));
      const preview = w.ai_summary || cleanPreviewText(w.latest_text, { userNames, ownerId, ownerName, maxLen: 150 });
      const quote = buildQuoteBlock(preview, { maxLen: 150 });
      const latestUrl = perm(w.channel, w.latest_ts) || perm(w.channel, w.thread_ts);
      const titleText = w.ai_title
        ? w.ai_title
        : w.title
          ? `${w.title} · ${chanLabel(w.channel)}`
          : `${chanLabel(w.channel)} · ${who} 的新消息`;
      const extLinks = parseLinks(w.links_json)
        .slice(0, 2)
        .map((l) => `<${l.url}|${escapeMrkdwn(l.label)}>`)
        .join(' · ');
      const meta = `${priPrefix}${tag}  ·  ${escapeMrkdwn(chanLabel(w.channel))}  ·  ${escapeMrkdwn(who)} ${formatRelative(w.updated_at, nowMs)}${extLinks ? `  ·  ${extLinks}` : ''}`;
      const snoozeLabel = snoozeMinutes % 60 === 0 ? `${snoozeMinutes / 60}h 后再看` : `${snoozeMinutes}m 后再看`;
      const moreOpts = [
        { text: '带意图起草', value: `ai_draft_guided:${w.id}` },
        { text: snoozeLabel, value: `snooze:${w.id}` },
        { text: `交给 ${assistantName} 办`, value: `delegate:${w.id}` },
      ];
      if (w.pinned) moreOpts.push({ text: '彻底归档', value: `archive:${w.id}` });
      const card = [{ type: 'section', text: { type: 'mrkdwn', text: linkedTitle(titleText, latestUrl) } }];
      if (quote) card.push(quote);
      card.push({ type: 'context', elements: [{ type: 'mrkdwn', text: meta }] });
      card.push({
        type: 'actions',
        block_id: `home_watch_${w.id}`,
        elements: [
          actionBtn(w.pinned ? '已看' : '已处理', 'watch_resolve', w.id, 'primary'),
          draftActionBtn(`watch:${w.id}`, 'watch_ai_draft', w.id, latestUrl),
          actionBtn('忽略', 'watch_archive', w.id),
          staticSelect('watch_more', '更多', moreOpts),
        ],
      });
      addActionCard(card);
    }
  }

  // —— 区块 2：进行中与跟进 ——
  if (trackingTotal > 0 && canFit(3)) {
    blocks.push({ type: 'divider' });
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `*进行中与跟进（${trackingTotal}）*` },
    });

    if (activeMode === 'all') {
      const rows = [];
      for (const item of progressItems) {
        const tag = item.status === 'awaiting_requester' ? '等对方回复' : item.status === 'new' ? '已入账' : `${assistantName} 在办`;
        const titleText = safeTitle(item.topic, `事项 #${item.id}`, 34);
        const url = perm(item.channel, item.message_ts);
        const detail = safeTitle(item.status === 'awaiting_requester' ? item.question : item.summary, '—', 55);
        rows.push([mdLink(titleText, url), tag, chanLabel(item.channel), detail, formatRelative(item.arrived_at, nowMs)]);
      }
      for (const w of waitingWatches) {
        const latestUrl = perm(w.channel, w.latest_ts) || perm(w.channel, w.thread_ts);
        const titleText = safeTitle(w.ai_title || w.title || chanLabel(w.channel), chanLabel(w.channel), 34);
        const preview = w.ai_summary || cleanPreviewText(w.latest_text, { userNames, ownerId, ownerName, maxLen: 55 }) || '你已回复';
        rows.push([mdLink(titleText, latestUrl), 'Pin 跟进中', chanLabel(w.channel), preview, formatRelative(w.updated_at, nowMs)]);
      }
      for (const w of snoozedWatches) {
        const untilLabel = w.snooze_until ? formatShortTime(w.snooze_until, timezone) : '稍后';
        const latestUrl = perm(w.channel, w.latest_ts) || perm(w.channel, w.thread_ts);
        const titleText = safeTitle(w.ai_title || w.title || chanLabel(w.channel), chanLabel(w.channel), 34);
        const preview = w.ai_summary || cleanPreviewText(w.latest_text, { userNames, ownerId, ownerName, maxLen: 55 }) || '—';
        rows.push([mdLink(titleText, latestUrl), `延后至 ${untilLabel}`, chanLabel(w.channel), preview, formatRelative(w.updated_at, nowMs)]);
      }
      const built = buildTableBlock({
        headers: ['事项', '状态', '频道', '最新动态', '时间'],
        rows: rows.slice(0, 25),
        align: ['left', 'left', 'left', 'left', 'right'],
      }, { blockId: 'home_tracking_table' });
      if (built.block && canFit(1)) blocks.push(built.block);
    } else {
      for (const w of waitingWatches) {
        if (!canFit(4)) { omitted++; continue; }
        const latestUrl = perm(w.channel, w.latest_ts) || perm(w.channel, w.thread_ts);
        const titleText = w.ai_title || (w.title ? `${w.title} · ${chanLabel(w.channel)}` : `${chanLabel(w.channel)} · 跟进中`);
        const preview = w.ai_summary || cleanPreviewText(w.latest_text, { userNames, ownerId, ownerName, maxLen: 120 });
        const quote = buildQuoteBlock(preview, { maxLen: 120 });
        const meta = `Pin 跟进中  ·  你 ${formatRelative(w.updated_at, nowMs)} 已回`;
        const card = [{ type: 'section', text: { type: 'mrkdwn', text: linkedTitle(titleText, latestUrl) } }];
        if (quote) card.push(quote);
        card.push({ type: 'context', elements: [{ type: 'mrkdwn', text: meta }] });
        card.push({
          type: 'actions',
          block_id: `home_wait_${w.id}`,
          elements: [draftActionBtn(`watch:${w.id}`, 'watch_ai_draft', w.id, latestUrl), actionBtn('归档', 'watch_archive', w.id)],
        });
        pushAll(card);
      }

      for (const w of snoozedWatches) {
        if (!canFit(4)) { omitted++; continue; }
        const untilLabel = w.snooze_until ? formatShortTime(w.snooze_until, timezone) : '稍后';
        const latestUrl = perm(w.channel, w.latest_ts) || perm(w.channel, w.thread_ts);
        const titleText = w.ai_title || (w.title ? `${w.title} · ${chanLabel(w.channel)}` : `${chanLabel(w.channel)} · 已延后`);
        const preview = w.ai_summary || cleanPreviewText(w.latest_text, { userNames, ownerId, ownerName, maxLen: 120 });
        const quote = buildQuoteBlock(preview, { maxLen: 120 });
        const meta = `延后至 ${untilLabel}  ·  ${escapeMrkdwn(chanLabel(w.channel))}`;
        const card = [{ type: 'section', text: { type: 'mrkdwn', text: linkedTitle(titleText, latestUrl) } }];
        if (quote) card.push(quote);
        card.push({ type: 'context', elements: [{ type: 'mrkdwn', text: meta }] });
        card.push({
          type: 'actions',
          block_id: `home_snz_${w.id}`,
          elements: [actionBtn('立即恢复', 'watch_unsnooze', w.id, 'primary'), actionBtn('忽略', 'watch_archive', w.id)],
        });
        pushAll(card);
      }
    }
  }

  // —— 区块 3：近 24h 自动过滤的 FYI（规则与 AI 自动分拣下来的条目，可一键捞回防误杀） ——
  if (fyiWatches.length > 0 && canFit(3)) {
    blocks.push({ type: 'divider' });
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `*近 24h 自动过滤的 FYI（${fyiWatches.length}）*` },
    });
    for (const w of fyiWatches.slice(0, 5)) {
      if (!canFit(2)) { omitted++; continue; }
      const preview = w.ai_summary || cleanPreviewText(w.latest_text, { userNames, ownerId, ownerName, maxLen: 95 });
      const latestUrl = perm(w.channel, w.latest_ts) || perm(w.channel, w.thread_ts);
      const head = latestUrl ? `<${latestUrl}|${escapeMrkdwn(chanLabel(w.channel))}>` : escapeMrkdwn(chanLabel(w.channel));
      const reasonPart = w.ai_reason ? ` · AI：${escapeMrkdwn(w.ai_reason)}` : '';
      pushAll([
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `${head} · ${escapeMrkdwn(preview || '纯通知')}`,
          },
        },
        {
          type: 'actions',
          block_id: `home_fyi_${w.id}`,
          elements: [actionBtn('捞回待办', 'watch_promote', w.id)],
        },
      ]);
      if (reasonPart && canFit(1)) {
        blocks.splice(blocks.length - 1, 0, {
          type: 'context',
          elements: [{ type: 'mrkdwn', text: `${formatRelative(w.updated_at, nowMs)}${reasonPart}` }],
        });
      }
    }
    if (fyiWatches.length > 5) omitted += fyiWatches.length - 5;
  }

  if (omitted > 0 && blocks.length < 100) {
    blocks.push({
      type: 'context',
      elements: [{ type: 'mrkdwn', text: `…另有 ${omitted} 条未展开` }],
    });
  }

  pushFooterHealth();
  return { type: 'home', blocks };
}

// Home 页运行时控制器：负责元数据缓存、views.publish、防抖刷新、非主人隔离、Modal 弹窗与 User Token 兜底补扫。
export function createHomeController({
  fetch,
  botToken,
  userToken,
  ownerId,
  ownerName = 'Owner',
  assistantName = 'Assistant',
  assistantBotUserId = null,
  baseDir = null,
  getRawConfig = () => ({}),
  getItemsStore,
  getWatchStore,
  getHomeConfig,
  getLedgerConfig,
  isPausedChannel = () => false,
  selfDmChannels = new Set(),
  notifyOwner = null,
  runTriageCli = defaultRunTriageCli,
  sendDraftImpl = sendSlackDraft,
  now = () => Date.now(),
  logger = globalThis.console,
}) {
  const channelNames = new Map();
  const userNames = new Map();
  const permalinks = new Map();
  const guestPublishedAt = new Map();
  const draftStates = new Map(); // key: `${targetKind}:${targetId}` -> { state: 'loading'|'ready'|'conflict'|'error', url, updatedAt }
  let debounceTimer = null;
  let lastFallbackPollAt = 0;
  let lastFingerprint = null;
  let fallbackRunning = false;
  let triageRunning = false;
  let triageStatus = null;
  let activeFilter = 'all';

  const enabled = () => Boolean(botToken) && Boolean(getHomeConfig().enabled);
  const setFilter = (next) => {
    if (VALID_FILTERS.has(next)) activeFilter = next;
    return activeFilter;
  };

  async function apiJson(token, method, body) {
    if (!token) return { ok: false, error: 'TOKEN_MISSING' };
    const res = await fetch(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
    });
    return res.json();
  }

  async function apiForm(token, method, params) {
    if (!token) return { ok: false, error: 'TOKEN_MISSING' };
    const res = await fetch(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
      body: new URLSearchParams(params).toString(),
    });
    return res.json();
  }

  async function resolveChannelName(channel) {
    if (!channel) return null;
    if (channel.startsWith('D')) return '私聊';
    if (channelNames.has(channel)) return channelNames.get(channel);
    for (const token of [botToken, userToken]) {
      if (!token) continue;
      try {
        const res = await apiForm(token, 'conversations.info', { channel });
        const c = res.ok && res.channel;
        if (c) {
          const label = c.is_mpim ? '多人私聊' : c.name ? `#${c.name}` : `#${channel}`;
          channelNames.set(channel, label);
          if (channelNames.size > 500) channelNames.delete(channelNames.keys().next().value);
          return label;
        }
      } catch {}
    }
    return `#${channel}`;
  }

  async function resolveUserName(userId) {
    if (!userId) return null;
    if (userId === ownerId) return ownerName;
    if (userNames.has(userId)) return userNames.get(userId);
    const token = userToken || botToken;
    if (!token) return null;
    try {
      const res = await apiForm(token, 'users.info', { user: userId });
      const u = res.ok && res.user;
      const name = u ? (u.profile?.display_name || u.real_name || u.name || null) : null;
      if (name) {
        userNames.set(userId, name);
        if (userNames.size > 1000) userNames.delete(userNames.keys().next().value);
      }
      return name;
    } catch {
      return null;
    }
  }

  async function resolvePermalink(channel, ts) {
    if (!channel || !ts) return null;
    const key = `${channel}:${ts}`;
    if (permalinks.has(key)) return permalinks.get(key);
    for (const token of [userToken, botToken]) {
      if (!token) continue;
      try {
        const res = await apiForm(token, 'chat.getPermalink', { channel, message_ts: ts });
        if (res.ok && res.permalink) {
          permalinks.set(key, res.permalink);
          if (permalinks.size > 2000) permalinks.delete(permalinks.keys().next().value);
          return res.permalink;
        }
      } catch {}
    }
    return null;
  }

  function currentFingerprint() {
    const itemsStore = getItemsStore();
    const watchStore = getWatchStore();
    const open = itemsStore ? itemsStore.list({ open: true }) : [];
    const itemSig = open.map((i) => `${i.id}:${i.status}:${i.outcome || ''}:${i.approved_at || ''}:${i.topic || ''}:${i.summary || ''}:${i.question || ''}`).join('|');
    const watchSig = watchStore ? watchStore.fingerprint(ownerId) : 'w:0:0';
    return `${itemSig}#${watchSig}`;
  }

  async function publishForUser(userId) {
    if (!enabled()) return { published: false, reason: 'off' };
    if (userId !== ownerId) {
      const last = guestPublishedAt.get(userId) || 0;
      if (now() - last < GUEST_THROTTLE_MS) return { published: false, reason: 'guest_throttled' };
      try {
        const res = await apiJson(botToken, 'views.publish', { user_id: userId, view: buildGuestHomeView({ ownerName, ownerId }) });
        if (res.ok) guestPublishedAt.set(userId, now());
        return res.ok ? { published: true, guest: true } : { published: false, reason: res.error || 'VIEWS_PUBLISH_FAILED' };
      } catch {
        return { published: false, reason: 'VIEWS_PUBLISH_FAILED' };
      }
    }

    const itemsStore = getItemsStore();
    const watchStore = getWatchStore();
    const homeCfg = getHomeConfig();
    const ledgerCfg = getLedgerConfig();
    const items = itemsStore ? itemsStore.list({ open: true }) : [];
    const watches = watchStore ? watchStore.listForUser(ownerId) : [];

    // 并发预热缺失的频道名、发言人名与直达最新楼层的 permalink。
    const lookups = [];
    const seenCh = new Set();
    const seenU = new Set();
    const seenPerm = new Set();
    const queueCh = (ch) => { if (ch && !seenCh.has(ch) && !channelNames.has(ch)) { seenCh.add(ch); lookups.push(resolveChannelName(ch)); } };
    const queueU = (u) => { if (u && !seenU.has(u) && !userNames.has(u)) { seenU.add(u); lookups.push(resolveUserName(u)); } };
    const queuePerm = (ch, ts) => {
      const k = `${ch}:${ts}`;
      if (ch && ts && !seenPerm.has(k) && !permalinks.has(k)) { seenPerm.add(k); lookups.push(resolvePermalink(ch, ts)); }
    };

    const rawConfig = getRawConfig();
    const sinceMs = now() - FYI_WINDOW_MS;
    const closedItemsToday = [];
    if (itemsStore && typeof itemsStore.brief === 'function') {
      const b = itemsStore.brief(sinceMs, now() + 1);
      const seenClosed = new Set();
      for (const list of [b.approved, b.autoDone, b.resolved, b.fyi]) {
        for (const it of list || []) {
          if (!seenClosed.has(it.id)) { seenClosed.add(it.id); closedItemsToday.push(it); }
        }
      }
      closedItemsToday.sort((a, bItem) => (bItem.closed_at || 0) - (a.closed_at || 0));
    }
    const closedWatchesToday = watchStore ? watchStore.listClosedSince(ownerId, sinceMs, 20) : [];
    const recentMeetings = activeFilter === 'done' ? readRecentFeishuMeetings(baseDir, rawConfig, { limit: 5 }) : [];
    const brainData = activeFilter === 'brain' ? readActiveBrainScenes(homeCfg.brainDir, { limit: 25 }) : { configured: Boolean(homeCfg.brainDir), scenes: [] };
    const health = readSystemHealth({ baseDir, rawConfig, itemsStore, nowMs: now(), timezone: ledgerCfg.workHours.timezone });

    for (const item of items.slice(0, 30)) {
      queueCh(item.channel);
      queuePerm(item.channel, item.message_ts);
    }
    for (const w of watches.slice(0, 30)) {
      queueCh(w.channel);
      queueU(w.latest_user);
      queuePerm(w.channel, w.latest_ts);
      // 顺手提取 preview 文本里提到的前几个用户 ID 做展示名解析
      for (const m of String(w.latest_text || '').matchAll(/<@([UW][A-Z0-9]+)>/g)) queueU(m[1]);
    }
    if (activeFilter === 'done') {
      for (const item of closedItemsToday.slice(0, 20)) {
        queueCh(item.channel);
        queuePerm(item.channel, item.message_ts);
      }
      for (const w of closedWatchesToday.slice(0, 15)) {
        queueCh(w.channel);
        queuePerm(w.channel, w.latest_ts);
      }
    }
    if (lookups.length) await Promise.allSettled(lookups);

    // 清理超过 15 分钟的非 loading 按钮态，避免旧卡片状态长期残留。
    const draftExpireAt = now() - 15 * 60000;
    for (const [k, v] of draftStates.entries()) {
      if (v.state !== 'loading' && (v.updatedAt || 0) < draftExpireAt) draftStates.delete(k);
    }

    const view = buildHomeView({
      ownerName, assistantName, ownerId, items, watches, closedItemsToday, closedWatchesToday, recentMeetings, brainData, health,
      triageStatus, draftStates, channelNames, userNames, permalinks,
      nowMs: now(), timezone: ledgerCfg.workHours.timezone, snoozeMinutes: homeCfg.snoozeMinutes,
      filter: activeFilter,
    });
    try {
      const res = await apiJson(botToken, 'views.publish', { user_id: ownerId, view });
      if (res.ok) lastFingerprint = currentFingerprint();
      return res.ok ? { published: true, blocks: view.blocks.length } : { published: false, reason: res.error || 'VIEWS_PUBLISH_FAILED' };
    } catch {
      return { published: false, reason: 'VIEWS_PUBLISH_FAILED' };
    }
  }

  async function openAiDraftModal(triggerId, { targetKind, targetId, channel, threadTs, title, replyToBotUserId = null }) {
    if (!enabled() || !triggerId) return { ok: false, error: 'UNAVAILABLE' };
    let recentMessages = [];
    if (userToken && channel && threadTs) {
      const res = await apiForm(userToken, 'conversations.replies', { channel, ts: threadTs, limit: '20' }).catch(() => null);
      if (res?.ok && Array.isArray(res.messages)) {
        recentMessages = res.messages.slice(-4);
        const lookups = [];
        const seen = new Set();
        const queue = (uid) => { if (uid && !seen.has(uid) && !userNames.has(uid)) { seen.add(uid); lookups.push(resolveUserName(uid)); } };
        for (const m of recentMessages) {
          queue(m.user);
          for (const match of String(m.text || '').matchAll(/<@([UW][A-Z0-9]+)>/g)) queue(match[1]);
        }
        if (lookups.length) await Promise.allSettled(lookups);
      }
    }
    const view = buildAiDraftModal({
      targetKind, targetId, channel, threadTs, title, recentMessages, userNames, ownerId, ownerName, replyToBotUserId,
    });
    try {
      const res = await apiJson(botToken, 'views.open', { trigger_id: triggerId, view });
      return res.ok ? { ok: true } : { ok: false, error: res.error || 'VIEWS_OPEN_FAILED' };
    } catch {
      return { ok: false, error: 'VIEWS_OPEN_FAILED' };
    }
  }

  // 读取原 thread 上下文 → 调用只读 AI CLI 生成回复草稿 → 经官方 Slack MCP 写入原生客户端草稿框；
  // 原地切当前卡片按钮为「起草中…」→「去发草稿 ↗」（成功时不发私聊打扰）；
  // 仅撞上同频道已有草稿占位（ATTACHED_DRAFT_EXISTS）或写入失败时，才把拟好文案与原 thread 链接回发主人私聊兜底。
  async function runAiDraft({ targetKind = null, targetId = null, channel, threadTs, guidance = '', replyToBotUserId = null }) {
    if (!enabled()) return { ok: false, error: 'UNAVAILABLE' };
    if (!channel) return { ok: false, error: 'CHANNEL_REQUIRED' };
    const cleanGuidance = String(guidance || '').trim();
    if (cleanGuidance && findSecret(cleanGuidance)) return { ok: false, error: 'SECRET_PATTERN' };
    if (!userToken) return { ok: false, error: 'USER_TOKEN_MISSING' };

    const draftKey = targetKind && targetId != null ? `${targetKind}:${targetId}` : null;
    if (draftKey && draftStates.get(draftKey)?.state === 'loading') {
      return { ok: false, error: 'ALREADY_DRAFTING' };
    }

    const homeCfg = getHomeConfig();
    if (draftKey) draftStates.set(draftKey, { state: 'loading', url: null, updatedAt: now() });
    await publishForUser(ownerId).catch(() => null);

    try {
      const chName = await resolveChannelName(channel);
      const permalink = await resolvePermalink(channel, threadTs);
      let recent = [];
      let detectedBotUser = replyToBotUserId || null;
      if (threadTs) {
        const rep = await apiForm(userToken, 'conversations.replies', { channel, ts: threadTs, limit: '20' }).catch(() => null);
        if (rep?.ok && Array.isArray(rep.messages) && rep.messages.length) {
          const slice = rep.messages.slice(-8);
          const lookups = [];
          const seen = new Set();
          for (const m of slice) {
            if (m.user && !seen.has(m.user) && !userNames.has(m.user)) { seen.add(m.user); lookups.push(resolveUserName(m.user)); }
          }
          if (lookups.length) await Promise.allSettled(lookups);
          for (let i = slice.length - 1; i >= 0; i--) {
            const m = slice[i];
            if (m.user && m.user !== ownerId && (m.bot_id || m.subtype === 'bot_message')) {
              detectedBotUser = m.user;
              break;
            }
          }
          recent = slice.map((m) => {
            const isBot = Boolean(m.bot_id || m.subtype === 'bot_message');
            const who = m.user === ownerId && !isBot ? ownerName : (userNames.get(m.user) || (isBot ? 'Bot' : '同事'));
            const txt = cleanPreviewText(m.text || '', { userNames, ownerId, ownerName, maxLen: 400 });
            return `${who}: ${txt || '（附件/无纯文本）'}`;
          });
        }
      }

      const prefLine = homeCfg.aiTriageNote ? `长期偏好：${homeCfg.aiTriageNote}` : '';
      const botHint = detectedBotUser
        ? `当前对象是 Slack Bot（用户 ID: ${detectedBotUser}），请在回复开头自然加上 <@${detectedBotUser}> 以便主人按 Enter 发出时准确唤醒它。`
        : '';
      const guidanceLine = cleanGuidance
        ? `主人给出的回复意图/要点（请严格按此意思组织）：${cleanGuidance}`
        : '主人未给额外提示，请结合最新上下文直接拟一条简洁、得体、可确认或推进的回复。';
      const prompt = [
        `请以 ${ownerName} 本人的口吻，帮他在 Slack thread（频道：${chName || channel}）里起草一条直接可发送的回复草稿。`,
        guidanceLine,
        botHint,
        prefLine,
        '要求：1）简洁自然、直接切中重点，不要套话，不要自称 AI 或加任何助理签名；2）保持与上下文一致的语言（中文 thread 用中文，英文 thread 用英文）；3）绝不包含密钥或凭据。',
        '严格只输出合法 JSON 对象：{"draft":"..."}，不要输出任何额外解释。',
        '',
        '最近上下文：',
        ...(recent.length ? recent : ['（暂无更多上下文）']),
      ].filter(Boolean).join('\n');

      const aiRes = await runTriageCli(homeCfg.aiTriageCli, homeCfg.aiTriageArgs, prompt, 60000);
      const draft = aiRes?.code === 0 ? parseAiDraftJson(aiRes.stdout) : null;
      if (!draft) {
        const reason = aiRes?.timedOut ? 'TIMEOUT' : 'DRAFT_PARSE_FAILED';
        if (draftKey) draftStates.set(draftKey, { state: 'error', url: null, updatedAt: now() });
        await publishForUser(ownerId).catch(() => null);
        return { ok: false, error: reason };
      }
      if (findSecret(draft)) {
        if (draftKey) draftStates.set(draftKey, { state: 'error', url: null, updatedAt: now() });
        await publishForUser(ownerId).catch(() => null);
        return { ok: false, error: 'SECRET_PATTERN' };
      }

      const targetThreadTs = channel.startsWith('D') ? null : threadTs;
      const sent = await sendDraftImpl({ fetch, userToken, channel, threadTs: targetThreadTs, message: draft });
      const jumpUrl = permalink || sent.channel_link || null;
      const linkMd = permalink ? `[打开原 thread](${permalink})` : (sent.channel_link ? `[打开频道](${sent.channel_link})` : (chName || channel));

      if (sent.ok) {
        if (draftKey) draftStates.set(draftKey, { state: 'ready', url: jumpUrl, updatedAt: now() });
        await publishForUser(ownerId).catch(() => null);
        return { ok: true, draft, channel, thread_ts: targetThreadTs, channel_link: sent.channel_link || null };
      }

      if (sent.error === 'ATTACHED_DRAFT_EXISTS') {
        if (draftKey) draftStates.set(draftKey, { state: 'conflict', url: jumpUrl, updatedAt: now() });
        await publishForUser(ownerId).catch(() => null);
        if (typeof notifyOwner === 'function') {
          await notifyOwner(`📝 **AI 草稿已拟好**（${chName || channel} 已有旧草稿占位，Slack 不允许 API 覆盖）\n\n**直达**：${linkMd}\n\n\`\`\`\n${draft}\n\`\`\`\n\n可直接复制粘贴，或清掉该频道旧草稿后再试。`).catch(() => null);
        }
        return { ok: false, error: 'ATTACHED_DRAFT_EXISTS', draft, channel, thread_ts: targetThreadTs };
      }

      if (draftKey) draftStates.set(draftKey, { state: 'error', url: jumpUrl, updatedAt: now() });
      await publishForUser(ownerId).catch(() => null);
      if (typeof notifyOwner === 'function') {
        await notifyOwner(`⚠️ **AI 草稿写入 Slack 失败（${sent.error}）**，已为你保留文案（${linkMd}）：\n\n\`\`\`\n${draft}\n\`\`\``).catch(() => null);
      }
      return { ok: false, error: sent.error, draft };
    } catch (err) {
      logger.error('[bridge] AI draft error:', err?.message || 'AI_DRAFT_FAILED');
      if (draftKey) draftStates.set(draftKey, { state: 'error', url: null, updatedAt: now() });
      await publishForUser(ownerId).catch(() => null);
      return { ok: false, error: 'AI_DRAFT_FAILED' };
    }
  }

  async function openQuickDispatchModal(triggerId) {
    if (!enabled() || !triggerId) return { ok: false, error: 'UNAVAILABLE' };
    const view = buildQuickDispatchModal({ ownerName, assistantName });
    try {
      const res = await apiJson(botToken, 'views.open', { trigger_id: triggerId, view });
      return res.ok ? { ok: true } : { ok: false, error: res.error || 'VIEWS_OPEN_FAILED' };
    } catch {
      return { ok: false, error: 'VIEWS_OPEN_FAILED' };
    }
  }

  async function openSettingsModal(triggerId) {
    if (!enabled() || !triggerId) return { ok: false, error: 'UNAVAILABLE' };
    const view = buildSettingsModal({ rawConfig: getRawConfig() });
    try {
      const res = await apiJson(botToken, 'views.open', { trigger_id: triggerId, view });
      return res.ok ? { ok: true } : { ok: false, error: res.error || 'VIEWS_OPEN_FAILED' };
    } catch {
      return { ok: false, error: 'VIEWS_OPEN_FAILED' };
    }
  }

  function scheduleRefresh(delayMs = 2000) {
    if (!enabled()) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      publishForUser(ownerId).catch((err) => logger.error('[bridge] Home publish error:', err?.message || 'HOME_PUBLISH_FAILED'));
    }, delayMs);
    if (typeof debounceTimer.unref === 'function') debounceTimer.unref();
  }

  // 每分钟巡检：唤醒到期 snooze，并检测外部 CLI（item-cli）改了 items 后的状态漂移。
  async function scanTick() {
    if (!enabled()) return;
    const watchStore = getWatchStore();
    let changed = false;
    if (watchStore) {
      const woke = watchStore.wakeDueSnoozed(ownerId);
      if (woke.length) changed = true;
    }
    const homeCfg = getHomeConfig();
    if (userToken && now() - lastFallbackPollAt >= homeCfg.fallbackPollMinutes * 60000) {
      const synced = await syncFallback();
      if (synced.updated > 0) changed = true;
    }
    const fp = currentFingerprint();
    if (changed || (lastFingerprint !== null && fp !== lastFingerprint)) {
      await publishForUser(ownerId);
    }
  }

  // User Token 兜底补扫：同步活跃追踪 thread 的最新楼层，并用 search.messages 补扫遗漏的 watchBots @owner 消息。
  async function syncFallback() {
    if (!enabled() || !userToken || fallbackRunning) return { updated: 0 };
    fallbackRunning = true;
    lastFallbackPollAt = now();
    let updated = 0;
    try {
      const watchStore = getWatchStore();
      if (!watchStore) return { updated: 0 };
      const homeCfg = getHomeConfig();
      const ledgerCfg = getLedgerConfig();

      // 1. 刷新活跃 thread_watches 的最新回复，防止断连期间漏掉回复或最新楼层变化。
      const active = watchStore.listActiveForPoll(ownerId, 25);
      for (const w of active) {
        if (isPausedChannel(w.channel) || selfDmChannels.has(w.channel)) continue;
        const res = await apiForm(userToken, 'conversations.replies', { channel: w.channel, ts: w.thread_ts, limit: '200' }).catch(() => null);
        const msgs = res?.ok && Array.isArray(res.messages) ? res.messages : null;
        if (!msgs || !msgs.length) continue;
        const latest = msgs[msgs.length - 1];
        if (!latest?.ts || !tsGreater(latest.ts, w.latest_ts)) continue;
        const links = extractThreadLinks(latest.text, latest.blocks);
        const autoRes = isFyiMessage(latest.text, { autoResolve: ledgerCfg.autoResolve });
        const resRow = watchStore.recordThreadActivity(ownerId, {
          channel: w.channel,
          threadTs: w.thread_ts,
          messageTs: latest.ts,
          senderId: latest.user || latest.bot_id || null,
          isBot: Boolean(latest.bot_id || latest.subtype === 'bot_message'),
          text: latest.text || '',
          links,
          title: extractTicketHint(latest.text),
          isAutoResolved: autoRes,
        });
        if (resRow) updated++;
      }

      // 2. 用 Slack Real-Time Search API（assistant.search.context，细粒度 search:read.public/private）
      // 补扫近 24h 内 watchBots（或开启 watchAllBots 时的所有外部 Bot）提及主人的频道消息，显式排除私聊与自 DM。
      if (homeCfg.watchAllBots || homeCfg.watchBots.length) {
        const res = await apiJson(userToken, 'assistant.search.context', {
          query: `<@${ownerId}>`,
          channel_types: ['public_channel', 'private_channel'],
          content_types: ['messages'],
          sort: 'timestamp',
          sort_dir: 'desc',
          limit: 20,
        }).catch(() => null);
        const matches = res?.ok && Array.isArray(res.results?.messages) ? res.results.messages : [];
        const cutoffSec = (now() - FYI_WINDOW_MS) / 1000;
        for (const m of matches) {
          const ch = m.channel_id;
          const ts = m.message_ts;
          if (!ch || !ts || Number(ts) < cutoffSec) continue;
          if (isPausedChannel(ch) || selfDmChannels.has(ch) || ch.startsWith('D')) continue;
          const sender = m.author_user_id || null;
          if (!sender || sender === ownerId || sender === assistantBotUserId || sender === 'USLACKBOT') continue;
          const isTrackedBot = homeCfg.watchBots.includes(sender) || (homeCfg.watchAllBots && m.is_author_bot === true);
          if (!isTrackedBot) continue;
          if (m.channel_name && !channelNames.has(ch)) channelNames.set(ch, `#${m.channel_name}`);
          if (m.author_name && !userNames.has(sender)) userNames.set(sender, m.author_name);
          if (m.permalink && !permalinks.has(`${ch}:${ts}`)) permalinks.set(`${ch}:${ts}`, m.permalink);
          const threadMatch = String(m.permalink || '').match(/[?&]thread_ts=([0-9.]+)/);
          const threadTs = threadMatch ? threadMatch[1] : ts;
          const existing = watchStore.getByThread(ownerId, ch, threadTs);
          if (existing && tsGreaterOrEqual(existing.latest_ts, ts)) continue;
          // 若 thread 里主人后来已经回复过，跳过不重提。
          let ownerAlreadyReplied = false;
          if (threadMatch) {
            const rep = await apiForm(userToken, 'conversations.replies', { channel: ch, ts: threadTs, limit: '200' }).catch(() => null);
            const msgs = rep?.ok && Array.isArray(rep.messages) ? rep.messages : [];
            ownerAlreadyReplied = msgs.some((x) => tsGreater(x.ts, ts) && x.user === ownerId && !x.bot_id);
          }
          if (ownerAlreadyReplied) continue;
          const content = m.content || '';
          watchStore.recordBotMention(ownerId, {
            channel: ch,
            threadTs,
            messageTs: ts,
            senderId: sender,
            text: content,
            links: extractThreadLinks(content),
            title: extractTicketHint(content),
            isFyi: isFyiMessage(content, { fyiPatterns: homeCfg.fyiPatterns, autoResolve: ledgerCfg.autoResolve }),
          });
          updated++;
        }
      }
    } finally {
      fallbackRunning = false;
    }
    return { updated };
  }

  // 按需 AI 整理：只读沙箱批量整理当前待处理的 Bot / Pin 条目，提炼人话标题与行动摘要、标高优、分拣纯 FYI。
  async function runAiTriage() {
    if (!enabled()) return { ok: false, reason: 'off' };
    if (triageRunning) return { ok: false, reason: 'already_running' };
    const watchStore = getWatchStore();
    if (!watchStore) return { ok: false, reason: 'WATCH_STORE_UNAVAILABLE' };
    const homeCfg = getHomeConfig();
    const ledgerCfg = getLedgerConfig();
    const targets = watchStore.listForUser(ownerId).filter((w) => w.status === 'needs_reply').slice(0, 15);
    if (!targets.length) {
      triageStatus = `AI ${formatShortTime(now(), ledgerCfg.workHours.timezone)}：当前无待整理项`;
      await publishForUser(ownerId).catch(() => null);
      return { ok: true, count: 0 };
    }

    triageRunning = true;
    triageStatus = 'AI 正在整理中…';
    await publishForUser(ownerId).catch(() => null);

    try {
      // 收集每条的频道名与最近 3 条脱敏上下文（跳过含密钥的正文）。
      const payloadItems = [];
      for (const w of targets) {
        const chName = await resolveChannelName(w.channel);
        let recent = [];
        if (userToken) {
          const rep = await apiForm(userToken, 'conversations.replies', { channel: w.channel, ts: w.thread_ts, limit: '12' }).catch(() => null);
          if (rep?.ok && Array.isArray(rep.messages)) {
            recent = rep.messages.slice(-3).map((m) => {
              const who = m.user === ownerId && !m.bot_id ? ownerName : (userNames.get(m.user) || (m.bot_id ? 'Bot' : '同事'));
              const txt = cleanPreviewText(m.text || '', { userNames, ownerId, ownerName, maxLen: 220 });
              return `${who}: ${txt}`;
            });
          }
        }
        if (!recent.length) {
          recent = [cleanPreviewText(w.latest_text || '', { userNames, ownerId, ownerName, maxLen: 220 })];
        }
        payloadItems.push({
          id: w.id,
          channel: chName || w.channel,
          pinned: Boolean(w.pinned),
          existing_title: w.title || null,
          messages: recent,
        });
      }

      const prefLine = homeCfg.aiTriageNote ? `\n用户长期偏好：${homeCfg.aiTriageNote}\n` : '';
      const prompt = [
        `你是 ${ownerName} 的 Slack 工作台整理助手。请分析下面这批待处理 Slack thread，逐条判断：`,
        '1. action: "keep"（确实需要主人回复、确认、拍板、审批或跟进）或 "fyi"（纯进度播报、纯通知、已合并/上线汇报、仅抄送无需行动；注意 pinned=true 的条目也请如实写摘要）。',
        '2. priority: "high"（线上故障、紧急阻塞、发版审批）或 "normal"。',
        '3. title: 极简中文短标题（<=24字，带单号如 PROJ-123 更好）。',
        '4. summary: 一句话说明需要主人做什么或当前核心结论（<=60字，说人话，不要复读原始链接或 @人）。',
        '5. reason: 当 action="fyi" 时给一句 <=15 字的归因理由；否则 null。',
        prefLine,
        '严格只输出合法 JSON 对象：{"items":[{"id":1,"action":"keep","priority":"normal","title":"...","summary":"...","reason":null}]}，不要输出任何额外解释。',
        '',
        JSON.stringify(payloadItems),
      ].join('\n');

      const res = await runTriageCli(homeCfg.aiTriageCli, homeCfg.aiTriageArgs, prompt, 60000);
      const parsed = res?.code === 0 ? parseAiTriageJson(res.stdout) : null;
      if (!parsed || !parsed.length) {
        triageStatus = `AI 整理失败（${res?.timedOut ? '超时' : '解析失败'}）`;
        await publishForUser(ownerId).catch(() => null);
        return { ok: false, reason: res?.timedOut ? 'TIMEOUT' : 'PARSE_FAILED' };
      }

      const validIds = new Set(targets.map((w) => Number(w.id)));
      let highCount = 0;
      let fyiCount = 0;
      let updatedCount = 0;
      for (const entry of parsed) {
        const id = Number(entry?.id);
        if (!validIds.has(id)) continue;
        const row = watchStore.applyAiTriage(id, {
          action: entry.action === 'fyi' ? 'fyi' : 'keep',
          priority: entry.priority === 'high' ? 'high' : 'normal',
          title: entry.title,
          summary: entry.summary,
          reason: entry.reason,
        });
        if (!row) continue;
        updatedCount++;
        if (row.status === 'fyi') fyiCount++;
        else if (row.ai_priority === 'high') highCount++;
      }

      const tsLabel = formatShortTime(now(), ledgerCfg.workHours.timezone);
      const summaryParts = [];
      if (highCount) summaryParts.push(`高优 ${highCount}`);
      if (fyiCount) summaryParts.push(`归 FYI ${fyiCount}`);
      summaryParts.push(`整理 ${updatedCount} 条`);
      triageStatus = `AI ${tsLabel} 已整理（${summaryParts.join(' / ')}）`;
      await publishForUser(ownerId).catch(() => null);
      return { ok: true, updated: updatedCount, high: highCount, fyi: fyiCount };
    } catch (err) {
      logger.error('[bridge] AI triage error:', err?.message || 'TRIAGE_FAILED');
      triageStatus = 'AI 整理出错，已保留原列表';
      await publishForUser(ownerId).catch(() => null);
      return { ok: false, reason: 'TRIAGE_FAILED' };
    } finally {
      triageRunning = false;
    }
  }

  async function handleAppHomeOpened(ev) {
    if (!enabled() || ev?.tab !== 'home' || !ev.user) return { handled: false };
    const res = await publishForUser(ev.user);
    if (ev.user === ownerId && userToken && now() - lastFallbackPollAt >= OPEN_FALLBACK_STALE_MS) {
      syncFallback().then((r) => {
        if (r.updated > 0) return publishForUser(ownerId);
      }).catch(() => null);
    }
    return { handled: true, ...res };
  }

  function stop() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  return {
    enabled, setFilter, publishForUser, scheduleRefresh, scanTick, syncFallback, runAiTriage, handleAppHomeOpened, stop,
    openAiDraftModal, runAiDraft, openQuickDispatchModal, openSettingsModal,
    resolveChannelName, resolveUserName, resolvePermalink,
  };
}
