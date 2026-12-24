// 飞书会议与录音自动总结触发器（实时事件 + 定时轮询兜底）。
// 实时层：通过 `lark-cli event consume <EventKey> --as user` 长连接监听智能纪要（主）与妙记（可选兜底）生成事件（涵盖视频会议与非会议手机录音/本地上传）；
// 兜底层：按间隔（及休眠唤醒后）通过 `lark-cli vc +search` + `vc +detail` 补扫会议，并通过 `lark-cli minutes +search --owner-ids me` + `minutes +detail` 补扫本人名下的非会议录音/独立妙记；
// 以智能纪要/逐字稿（note_id）为主触发源，仅存在录制妙记（minute_token）时先等待宽限期再兜底，避免无权妙记抢跑并吞掉随后生成的 note_id。
// 跨 meeting_id / note_id / minute_token 去重后，为每场有产物的会议或录音创建一条 Multica 任务，由助理拉取纪要/逐字稿总结后通过 `slack-cli.mjs tell-owner` 发到主人私聊。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMulticaConfig, createMultica } from './multica.mjs';

export const DEFAULT_EVENTS = ['vc.note.generated_v1', 'minutes.minute.generated_v1'];
const DEFAULT_POLL_MINUTES = 30;
const DEFAULT_LOOKBACK_DAYS = 1;
const DEFAULT_MINUTE_GRACE_MINUTES = 15;
const DEFAULT_TIMEZONE = 'Asia/Singapore';
const DEFAULT_STATE_FILE = 'feishu-meetings.json';
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DETAIL_BATCH_SIZE = 50;
const MAX_SEARCH_PAGES = 10;
const MIN_BACKOFF_MS = 5000;
const MAX_BACKOFF_MS = 120000;
const STOP_WAIT_MS = 3000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const nonEmpty = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

export function readFeishuMeetingConfig(config, baseDir = process.cwd()) {
  const raw = config && typeof config.feishuMeeting === 'object' && config.feishuMeeting !== null
    ? config.feishuMeeting
    : null;
  if (!raw || raw.enabled !== true) return null;
  const events = Array.isArray(raw.events)
    ? [...new Set(raw.events.map(nonEmpty).filter(Boolean))]
    : [...DEFAULT_EVENTS];
  const pollMinutes = Number.isFinite(Number(raw.pollIntervalMinutes))
    ? Math.max(0, Math.floor(Number(raw.pollIntervalMinutes)))
    : DEFAULT_POLL_MINUTES;
  const lookbackDays = Number.isFinite(Number(raw.lookbackDays))
    ? Math.max(0, Math.min(30, Math.floor(Number(raw.lookbackDays))))
    : DEFAULT_LOOKBACK_DAYS;
  const minuteFallbackGraceMinutes = Number.isFinite(Number(raw.minuteFallbackGraceMinutes))
    ? Math.max(0, Math.min(180, Math.floor(Number(raw.minuteFallbackGraceMinutes))))
    : DEFAULT_MINUTE_GRACE_MINUTES;
  const timezone = nonEmpty(raw.timezone)
    || nonEmpty(config?.ledger?.workHours?.timezone)
    || DEFAULT_TIMEZONE;
  const stateFileRaw = nonEmpty(raw.stateFile) || DEFAULT_STATE_FILE;
  const stateFile = path.isAbsolute(stateFileRaw) ? stateFileRaw : path.join(baseDir, stateFileRaw);
  const agentId = nonEmpty(raw.agentId);
  const agentName = nonEmpty(raw.agentName);
  return {
    enabled: true,
    larkCli: nonEmpty(raw.larkCli) || 'lark-cli',
    events,
    pollIntervalMinutes: pollMinutes,
    lookbackDays,
    minuteFallbackGraceMinutes,
    timezone,
    stateFile,
    agentId: agentId && UUID.test(agentId) ? agentId : null,
    agentName,
  };
}

// 命令行有时在 JSON 前打印进度行，取第一个 { 开始解析。
export function parseCliJson(stdout) {
  if (typeof stdout !== 'string') return null;
  const start = stdout.indexOf('{');
  if (start < 0) return null;
  try { return JSON.parse(stdout.slice(start)); } catch { return null; }
}

// 按指定时区格式化 YYYY-MM-DD（供 `vc +search --start/--end` 使用）。
export function formatDateInZone(tsMs, timeZone = DEFAULT_TIMEZONE) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(tsMs));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

// 解析 `vc +detail` 返回的本地时间字符串（如 `2026-12-18 18:28`）或带时区的 ISO 时间。
export function parseMeetingTimeMs(timeStr, timeZone = DEFAULT_TIMEZONE) {
  const trimmed = nonEmpty(timeStr);
  if (!trimmed) return null;
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s = '00'] = m;
  const utcGuess = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(utcGuess));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const zonedAsUtc = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    Number(map.hour),
    Number(map.minute),
    Number(map.second),
  );
  const result = utcGuess - (zonedAsUtc - utcGuess);
  return Number.isFinite(result) ? result : null;
}

// 从 `minutes +search` 的 description / display_info 提取开始时间（YYYY-MM-DD HH:MM），仅作标题展示。
export function parseMinuteStartTime(item) {
  const text = nonEmpty(item?.meta_data?.description) || nonEmpty(item?.display_info);
  if (!text) return null;
  const m = text.match(/(\d{4})[.\-/](\d{2})[.\-/](\d{2})\s+(\d{2}):(\d{2})/);
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}`;
}

export function getRecordKey(record) {
  const meetingId = nonEmpty(record?.meetingId);
  if (meetingId) return meetingId;
  const noteId = nonEmpty(record?.noteId);
  if (noteId) return `note:${noteId}`;
  const minuteToken = nonEmpty(record?.minuteToken);
  if (minuteToken) return `minute:${minuteToken}`;
  return null;
}

function getIdentityKeys(recordOrId) {
  if (typeof recordOrId === 'string') {
    const id = nonEmpty(recordOrId);
    return id ? [id] : [];
  }
  const keys = [];
  const meetingId = nonEmpty(recordOrId?.meetingId);
  const noteId = nonEmpty(recordOrId?.noteId);
  const minuteToken = nonEmpty(recordOrId?.minuteToken);
  if (meetingId) keys.push(meetingId);
  if (noteId) keys.push(`note:${noteId}`);
  if (minuteToken) keys.push(`minute:${minuteToken}`);
  return keys;
}

// 解析 `lark-cli event consume` 输出的一行 NDJSON，支持视频会议与非会议录音/上传的纪要与妙记事件。
export function parseFeishuEvent(eventKey, rawLine) {
  const line = typeof rawLine === 'string' ? rawLine.trim() : '';
  if (!line || !line.startsWith('{')) return null;
  let payload;
  try { payload = JSON.parse(line); } catch { return null; }
  if (!payload || typeof payload !== 'object') return null;
  const type = nonEmpty(payload.type) || eventKey;
  if (type === 'vc.note.generated_v1') {
    const noteId = nonEmpty(payload.note_id);
    if (!noteId) return null;
    const src = payload.note_source;
    const meetingId = src && src.source_type === 'meeting' ? nonEmpty(src.source_entity_id) : null;
    return {
      meetingId,
      noteId,
      noteToken: nonEmpty(payload.note_token),
      verbatimToken: nonEmpty(payload.verbatim_token),
      minuteToken: null,
      minuteUrl: null,
      topic: null,
      startTime: null,
      endTime: null,
      eventId: nonEmpty(payload.event_id),
      trigger: `event:${type}`,
    };
  }
  if (type === 'minutes.minute.generated_v1') {
    const minuteToken = nonEmpty(payload.minute_token);
    if (!minuteToken) return null;
    const src = payload.minute_source;
    const meetingId = src && src.source_type === 'meeting' ? nonEmpty(src.source_entity_id) : null;
    return {
      meetingId,
      noteId: null,
      noteToken: null,
      verbatimToken: null,
      minuteToken,
      minuteUrl: null,
      topic: nonEmpty(payload.title),
      startTime: null,
      endTime: null,
      eventId: nonEmpty(payload.event_id),
      trigger: `event:${type}`,
    };
  }
  return null;
}

export function buildMeetingSummaryTask(meeting) {
  const isMeeting = Boolean(nonEmpty(meeting?.meetingId));
  if (!isMeeting) {
    const baseTopic = meeting.topic
      || (meeting.noteId ? `纪要 ${meeting.noteId}` : `妙记 ${meeting.minuteToken}`);
    const displayTopic = meeting.topic && meeting.startTime ? `${meeting.topic} (${meeting.startTime})` : baseTopic;
    const title = `飞书录音自动总结 · ${displayTopic}`;
    const metaLines = [
      '- 类型：非会议录音 / 独立妙记（无 `meeting_id`）',
      meeting.topic ? `- 主题：${meeting.topic}` : null,
      meeting.startTime ? `- 时间：${meeting.startTime}${meeting.endTime ? ` ~ ${meeting.endTime}` : ''}` : null,
      meeting.noteId ? `- note_id: \`${meeting.noteId}\`` : null,
      meeting.noteToken ? `- note_doc_token: \`${meeting.noteToken}\`` : null,
      meeting.verbatimToken ? `- verbatim_doc_token: \`${meeting.verbatimToken}\`` : null,
      meeting.minuteToken ? `- minute_token: \`${meeting.minuteToken}\`` : null,
      meeting.minuteUrl ? `- 妙记链接：${meeting.minuteUrl}` : null,
      `- 触发来源：\`${meeting.trigger}\``,
    ].filter(Boolean);

    const fetchStep = meeting.noteId
      ? [
          `   - 这是非会议录音/独立妙记，**无 \`meeting_id\`，不要调用 \`vc +detail\`**。`,
          `   - 直接运行 \`lark-cli note +detail --note-id "${meeting.noteId}" --as user --format json\` 获取 \`note_doc_token\`、\`verbatim_doc_token\` 与 \`note_display_type\`，再用 \`lark-cli docs +fetch --doc "<note_doc_token>" --doc-format markdown --as user\` 读智能纪要正文（必要时按 \`note_display_type\` 读逐字稿）。`,
        ]
      : [
          `   - 这是非会议录音/独立妙记，**无 \`meeting_id\`，不要调用 \`vc +detail\`**。`,
          `   - 先运行 \`lark-cli minutes +detail --minute-tokens "${meeting.minuteToken}" --as user --format json\` 核查是否已补出 \`note_id\`；若有则走 \`note +detail\` → \`docs +fetch\` 链路；若确实无 \`note_id\` 再运行 \`lark-cli minutes +detail --minute-tokens "${meeting.minuteToken}" --summary --todo --transcript --output-dir ./transcripts --as user\` 拉取文字记录，不下载原始音视频。`,
        ];

    const description = [
      '这是飞书会议与录音自动总结触发器（`feishu-meeting`）自动创建的任务，**不是 Slack bridge 对话任务**：无需运行 `item-cli.mjs`，也不要调用 `slack-cli.mjs reply-item`。',
      '',
      '## 录音信息',
      ...metaLines,
      '',
      '## 执行步骤',
      '1. 按 `lark-meeting` skill 使用 `--as user` 拉取本段录音的完整纪要/文字记录：',
      ...fetchStep,
      '   - 用 `lark-cli drive metas batch_query` 拿到纪要文档链接（有则与妙记链接一并附在总结末尾）。',
      '2. 基于录音内容提炼结构化中文总结，包含：',
      '   - **核心结论与决定**',
      '   - **Action Items**（负责人 + 事项 + 截止时间，没有则写“无明确行动项”）',
      '   - **关键讨论与待确认/风险**',
      '   - 原纪要 / 妙记链接',
      '3. 通过 `$NODE $ASSISTANT_HOME/slack-cli.mjs tell-owner --topic "录音总结｜<主题>" --summary "<1-2 句核心结论>" --rich-text --body-stdin <<\'EOF\' ... EOF` 把总结发到 主人的助理 Bot 私聊（主楼展示摘要，完整正文自动沉进 thread，避免刷屏）。',
      '4. 若讨论结论直接涉及 `~/Brain` 中已有的活跃现场，可按 Brain 规则顺带更新；无关则不强行新建现场。',
      '5. 在本任务下回复已完成并附上简短结果，将本任务状态设为 `done`。',
    ].join('\n');

    return { title, description };
  }

  const baseTopic = meeting.topic || `会议 ${meeting.meetingId}`;
  const displayTopic = meeting.topic && meeting.startTime ? `${meeting.topic} (${meeting.startTime})` : baseTopic;
  const title = `飞书会议自动总结 · ${displayTopic}`;
  const metaLines = [
    `- meeting_id: \`${meeting.meetingId}\``,
    meeting.topic ? `- 主题：${meeting.topic}` : null,
    meeting.startTime ? `- 时间：${meeting.startTime}${meeting.endTime ? ` ~ ${meeting.endTime}` : ''}` : null,
    meeting.noteId ? `- note_id: \`${meeting.noteId}\`` : null,
    meeting.noteToken ? `- note_doc_token: \`${meeting.noteToken}\`` : null,
    meeting.verbatimToken ? `- verbatim_doc_token: \`${meeting.verbatimToken}\`` : null,
    meeting.minuteToken ? `- minute_token: \`${meeting.minuteToken}\`` : null,
    `- 触发来源：\`${meeting.trigger}\``,
  ].filter(Boolean);

  const description = [
    '这是飞书会议自动总结触发器（`feishu-meeting`）自动创建的任务，**不是 Slack bridge 对话任务**：无需运行 `item-cli.mjs`，也不要调用 `slack-cli.mjs reply-item`。',
    '',
    '## 会议信息',
    ...metaLines,
    '',
    '## 执行步骤',
    '1. 按 `lark-meeting` skill 使用 `--as user` 拉取本场会议的完整信息与产物：',
    `   - 先运行 \`lark-cli vc +detail --meeting-ids "${meeting.meetingId}" --as user --format json\` 获取最新主题、时间、\`note_id\` 与 \`minute_token\`。`,
    '   - 以智能纪要和逐字稿为主来源（`note +detail` → `docs +fetch` 读 `note_doc_token`，必要时按 `note_display_type` 读逐字稿）；录制妙记（`minute_token`）仅作可选兜底——只有当 `vc +detail` 确实无 `note_id` 时才尝试 `lark-cli minutes +detail --minute-tokens "<minute_token>" --transcript --output-dir ./transcripts --as user` 拉取文字记录，不下载原始音视频。',
    '   - 用 `lark-cli drive metas batch_query` 拿到纪要文档链接（有则附在总结末尾）。',
    '2. 基于会议内容提炼结构化中文总结，包含：',
    '   - **核心结论与决定**',
    '   - **Action Items**（负责人 + 事项 + 截止时间，没有则写“无明确行动项”）',
    '   - **关键讨论与待确认/风险**',
    '   - 原纪要 / 妙记链接',
    '3. 通过 `$NODE $ASSISTANT_HOME/slack-cli.mjs tell-owner --topic "会议总结｜<会议主题>" --summary "<1-2 句核心结论>" --rich-text --body-stdin <<\'EOF\' ... EOF` 把总结发到 主人的助理 Bot 私聊（主楼展示摘要，完整正文自动沉进 thread，避免刷屏）。',
    '4. 若会议结论直接涉及 `~/Brain` 中已有的活跃现场，可按 Brain 规则顺带更新；无关则不强行新建现场。',
    '5. 在本任务下回复已完成并附上简短结果，将本任务状态设为 `done`。',
  ].join('\n');

  return { title, description };
}

function loadState(stateFile) {
  if (!fs.existsSync(stateFile)) return { exists: false, data: { version: 1, seededAt: null, processed: {} } };
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.processed && typeof parsed.processed === 'object') {
      return { exists: true, data: { version: 1, seededAt: parsed.seededAt || null, processed: parsed.processed } };
    }
  } catch {}
  return { exists: true, data: { version: 1, seededAt: null, processed: {} } };
}

function saveState(stateFile, data, nowMs) {
  const cutoff = nowMs - RETENTION_MS;
  const pruned = {};
  for (const [id, entry] of Object.entries(data.processed || {})) {
    const ts = Date.parse(entry?.triggeredAt || entry?.seededAt || '');
    if (!Number.isFinite(ts) || ts >= cutoff) pruned[id] = entry;
  }
  const payload = JSON.stringify({ version: 1, seededAt: data.seededAt || null, processed: pruned }, null, 2) + '\n';
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, payload, { mode: 0o600 });
  fs.renameSync(tmp, stateFile);
}

function buildChildEnv(larkCli) {
  const dirs = [path.dirname(process.execPath)];
  if (path.isAbsolute(larkCli)) dirs.push(path.dirname(larkCli));
  const current = process.env.PATH || '/usr/bin:/bin';
  const merged = [...new Set([...dirs, ...current.split(':').filter(Boolean)])].join(':');
  return { ...process.env, PATH: merged };
}

function spawnLarkCli(file, args, env) {
  return new Promise((resolve) => {
    let stdout = '', stderr = '', done = false;
    const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], env });
    const finish = (result) => { if (!done) { done = true; clearTimeout(timer); resolve(result); } };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} finish({ code: null, stdout, stderr, timedOut: true }); }, 30000);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', () => finish({ code: null, stdout, stderr, spawnFailed: true }));
    child.on('close', (code) => finish({ code, stdout, stderr }));
    try { child.stdin.end(); } catch {}
  });
}

export function createFeishuMeetingWatcher(options) {
  const {
    settings,
    multica,
    spawnFn = spawn,
    runCli = null,
    now = () => Date.now(),
    logger = globalThis.console,
  } = options;

  const childEnv = buildChildEnv(settings.larkCli);
  const execLark = runCli
    ? (args) => runCli(settings.larkCli, args)
    : (args) => spawnLarkCli(settings.larkCli, args, childEnv);

  let stopped = false;
  let pollTimer = null;
  let polling = false;
  const children = new Map();
  const retryTimers = new Map();
  const minuteFallbackTimers = new Map();
  const minuteOnlyFirstSeen = new Map();
  const inFlight = new Set();

  let { exists: stateExisted, data: state } = loadState(settings.stateFile);

  function getMinuteGraceMs() {
    const mins = Number.isFinite(Number(settings.minuteFallbackGraceMinutes))
      ? Math.max(0, Number(settings.minuteFallbackGraceMinutes))
      : DEFAULT_MINUTE_GRACE_MINUTES;
    return mins * 60 * 1000;
  }

  function findProcessedEntry(recordOrId) {
    if (typeof recordOrId === 'string') {
      const id = nonEmpty(recordOrId);
      if (!id) return null;
      return state.processed[id] ? { key: id, entry: state.processed[id] } : null;
    }
    const meetingId = nonEmpty(recordOrId?.meetingId);
    const noteId = nonEmpty(recordOrId?.noteId);
    const minuteToken = nonEmpty(recordOrId?.minuteToken);
    if (meetingId && state.processed[meetingId]) {
      return { key: meetingId, entry: state.processed[meetingId] };
    }
    if (noteId && state.processed[`note:${noteId}`]) {
      return { key: `note:${noteId}`, entry: state.processed[`note:${noteId}`] };
    }
    if (minuteToken && state.processed[`minute:${minuteToken}`]) {
      return { key: `minute:${minuteToken}`, entry: state.processed[`minute:${minuteToken}`] };
    }
    for (const [key, entry] of Object.entries(state.processed)) {
      if (!entry || typeof entry !== 'object') continue;
      if (meetingId && key === meetingId) return { key, entry };
      if (noteId && entry.noteId === noteId) return { key, entry };
      if (minuteToken && entry.minuteToken === minuteToken) return { key, entry };
    }
    return null;
  }

  function isInFlight(recordOrId) {
    return getIdentityKeys(recordOrId).some((k) => inFlight.has(k));
  }

  function isProcessed(recordOrId, { hasNote = false } = {}) {
    if (isInFlight(recordOrId)) return true;
    const found = findProcessedEntry(recordOrId);
    if (!found) return false;
    const { entry } = found;
    if (entry.seeded === true) return true;
    if (nonEmpty(entry.noteId)) return true;
    // 此前仅靠 minute_token 兜底触发过：若现在拿到 note_id，允许升级补跑一次；否则不重复兜底。
    return !hasNote;
  }

  function shouldInspectInPoll(meetingId) {
    if (inFlight.has(meetingId)) return false;
    const entry = state.processed[meetingId];
    if (!entry) return true;
    // 仅靠 minute_token 兜底触发过的会议，仍在窗口内继续检查是否补出了 note_id。
    return entry.seeded !== true && !nonEmpty(entry.noteId);
  }

  function shouldInspectMinuteInPoll(minuteToken) {
    if (inFlight.has(`minute:${minuteToken}`)) return false;
    const found = findProcessedEntry({ minuteToken });
    if (!found) return true;
    return found.entry.seeded !== true && !nonEmpty(found.entry.noteId);
  }

  function cancelMinuteFallback(recordOrId) {
    for (const key of getIdentityKeys(recordOrId)) {
      const timer = minuteFallbackTimers.get(key);
      if (timer) {
        clearTimeout(timer);
        minuteFallbackTimers.delete(key);
      }
    }
  }

  function clearFirstSeen(recordOrId) {
    for (const key of getIdentityKeys(recordOrId)) {
      minuteOnlyFirstSeen.delete(key);
    }
  }

  function isMinuteFallbackReady(record, nowMs) {
    const graceMs = getMinuteGraceMs();
    if (graceMs <= 0) return true;
    const endMs = parseMeetingTimeMs(record?.end_time ?? record?.endTime, settings.timezone);
    if (endMs !== null) {
      return nowMs - endMs >= graceMs;
    }
    const id = nonEmpty(record?.meeting_id) || getRecordKey(record);
    if (!id) return false;
    if (!minuteOnlyFirstSeen.has(id)) {
      minuteOnlyFirstSeen.set(id, nowMs);
      return false;
    }
    return nowMs - minuteOnlyFirstSeen.get(id) >= graceMs;
  }

  async function dispatchMeeting(meeting) {
    const recordKey = getRecordKey(meeting);
    const hasNote = Boolean(nonEmpty(meeting?.noteId));
    if (!recordKey || isProcessed(meeting, { hasNote })) return { skipped: true };
    cancelMinuteFallback(meeting);
    clearFirstSeen(meeting);
    const lockKeys = getIdentityKeys(meeting);
    for (const k of lockKeys) inFlight.add(k);
    try {
      const existing = findProcessedEntry(meeting);
      const storageKey = existing?.key || recordKey;
      const prev = existing?.entry || null;
      const { title, description } = buildMeetingSummaryTask(meeting);
      const created = await multica.createTask(title, description, { allowDuplicate: true });
      state.processed[storageKey] = {
        triggeredAt: new Date(now()).toISOString(),
        source: meeting.trigger,
        ...(nonEmpty(meeting.meetingId) ? {} : { kind: 'recording' }),
        topic: meeting.topic || prev?.topic || null,
        noteId: meeting.noteId || null,
        minuteToken: meeting.minuteToken || prev?.minuteToken || null,
        taskId: created.id,
        taskIdentifier: created.identifier || null,
        ...(prev && !nonEmpty(prev.noteId) && hasNote ? { upgradedFromMinuteFallback: true } : {}),
      };
      stateExisted = true;
      saveState(settings.stateFile, state, now());
      logger.log(`[feishu-meeting] Triggered summary for ${storageKey} (${meeting.trigger}) -> ${created.identifier || created.id}`);
      return { ok: true, task: created };
    } catch (err) {
      logger.error(`[feishu-meeting] Failed to dispatch ${recordKey}:`, err?.code || err?.message || 'DISPATCH_FAILED');
      return { ok: false, error: err?.code || err?.message || 'DISPATCH_FAILED' };
    } finally {
      for (const k of lockKeys) inFlight.delete(k);
    }
  }

  async function searchMeetings(startDate, endDate) {
    const ids = [];
    const seen = new Set();
    let pageToken = null;
    for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
      const args = ['vc', '+search', '--start', startDate, '--end', endDate, '--format', 'json', '--page-size', '30', '--as', 'user'];
      if (pageToken) args.push('--page-token', pageToken);
      const res = await execLark(args);
      if (res.code !== 0) {
        throw Object.assign(new Error('LARK_VC_SEARCH_FAILED'), { code: 'LARK_VC_SEARCH_FAILED', stderr: res.stderr });
      }
      const parsed = parseCliJson(res.stdout || '');
      if (!parsed || parsed.ok !== true || !parsed.data) {
        throw Object.assign(new Error('LARK_VC_SEARCH_BAD_OUTPUT'), { code: 'LARK_VC_SEARCH_BAD_OUTPUT' });
      }
      const items = Array.isArray(parsed.data.items) ? parsed.data.items : [];
      for (const item of items) {
        const id = nonEmpty(item?.id);
        if (id && !seen.has(id)) {
          seen.add(id);
          ids.push(id);
        }
      }
      if (parsed.data.has_more === true && nonEmpty(parsed.data.page_token)) {
        pageToken = parsed.data.page_token.trim();
      } else {
        break;
      }
    }
    return ids;
  }

  async function fetchMeetingDetails(meetingIds) {
    const meetings = [];
    for (let i = 0; i < meetingIds.length; i += DETAIL_BATCH_SIZE) {
      const batch = meetingIds.slice(i, i + DETAIL_BATCH_SIZE);
      const res = await execLark([
        'vc', '+detail', '--meeting-ids', batch.join(','), '--as', 'user', '--format', 'json',
      ]);
      if (res.code !== 0) {
        throw Object.assign(new Error('LARK_VC_DETAIL_FAILED'), { code: 'LARK_VC_DETAIL_FAILED', stderr: res.stderr });
      }
      const parsed = parseCliJson(res.stdout || '');
      if (!parsed || parsed.ok !== true || !parsed.data) {
        throw Object.assign(new Error('LARK_VC_DETAIL_BAD_OUTPUT'), { code: 'LARK_VC_DETAIL_BAD_OUTPUT' });
      }
      const rows = Array.isArray(parsed.data.meetings) ? parsed.data.meetings : [];
      meetings.push(...rows);
    }
    return meetings;
  }

  // 补扫本人名下妙记（覆盖手机飞书现场录音、本地上传等非 VC 会议来源）。
  async function searchOwnedMinutes(startDate, endDate) {
    const minutes = [];
    const seen = new Set();
    let pageToken = null;
    for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
      const args = ['minutes', '+search', '--owner-ids', 'me', '--start', startDate, '--end', endDate, '--format', 'json', '--page-size', '30', '--as', 'user'];
      if (pageToken) args.push('--page-token', pageToken);
      const res = await execLark(args);
      if (res.code !== 0) {
        throw Object.assign(new Error('LARK_MINUTES_SEARCH_FAILED'), { code: 'LARK_MINUTES_SEARCH_FAILED', stderr: res.stderr });
      }
      const parsed = parseCliJson(res.stdout || '');
      if (!parsed || parsed.ok !== true || !parsed.data) {
        throw Object.assign(new Error('LARK_MINUTES_SEARCH_BAD_OUTPUT'), { code: 'LARK_MINUTES_SEARCH_BAD_OUTPUT' });
      }
      const items = Array.isArray(parsed.data.items) ? parsed.data.items : [];
      for (const item of items) {
        const token = nonEmpty(item?.token);
        if (token && !seen.has(token)) {
          seen.add(token);
          minutes.push({
            minuteToken: token,
            minuteUrl: nonEmpty(item?.meta_data?.app_link),
            startTime: parseMinuteStartTime(item),
          });
        }
      }
      if (parsed.data.has_more === true && nonEmpty(parsed.data.page_token)) {
        pageToken = parsed.data.page_token.trim();
      } else {
        break;
      }
    }
    return minutes;
  }

  async function fetchMinuteDetails(minuteTokens) {
    const readyRows = [];
    for (let i = 0; i < minuteTokens.length; i += DETAIL_BATCH_SIZE) {
      const batch = minuteTokens.slice(i, i + DETAIL_BATCH_SIZE);
      const res = await execLark([
        'minutes', '+detail', '--minute-tokens', batch.join(','), '--as', 'user', '--format', 'json',
      ]);
      const parsed = parseCliJson(res.stdout || '');
      // 批次内全部妙记仍处于 processing（如 0 秒空录音）时，lark-cli 会以 code=1、ok=false 退出但仍返回 data.minutes。
      const rows = Array.isArray(parsed?.data?.minutes) ? parsed.data.minutes : null;
      if (!rows) {
        if (res.code !== 0) {
          throw Object.assign(new Error('LARK_MINUTES_DETAIL_FAILED'), { code: 'LARK_MINUTES_DETAIL_FAILED', stderr: res.stderr });
        }
        throw Object.assign(new Error('LARK_MINUTES_DETAIL_BAD_OUTPUT'), { code: 'LARK_MINUTES_DETAIL_BAD_OUTPUT' });
      }
      for (const row of rows) {
        const token = nonEmpty(row?.minute_token);
        if (!token || nonEmpty(row?.error) || row?.status === 'processing') continue;
        readyRows.push({
          minuteToken: token,
          topic: nonEmpty(row?.title),
          noteId: nonEmpty(row?.note_id),
        });
      }
    }
    return readyRows;
  }

  async function pollOnce({ seedIfFresh = true } = {}) {
    if (stopped || polling) return { skipped: true };
    polling = true;
    try {
      const nowMs = now();
      const endDate = formatDateInZone(nowMs, settings.timezone);
      const startDate = formatDateInZone(nowMs - settings.lookbackDays * 24 * 60 * 60 * 1000, settings.timezone);
      const ids = await searchMeetings(startDate, endDate);
      const pendingIds = ids.filter((id) => shouldInspectInPoll(id));
      const isInitialSeed = seedIfFresh && !stateExisted;

      const details = pendingIds.length > 0 ? await fetchMeetingDetails(pendingIds) : [];
      const vcMinuteTokens = new Set();
      const vcNoteIds = new Set();
      for (const m of details) {
        const mt = nonEmpty(m?.minute_token);
        const nid = nonEmpty(m?.note_id);
        if (mt) vcMinuteTokens.add(mt);
        if (nid) vcNoteIds.add(nid);
      }
      const readyMeetings = details.filter((m) => nonEmpty(m?.meeting_id) && (nonEmpty(m?.note_id) || nonEmpty(m?.minute_token)));

      // 独立补扫本人名下的非会议录音/独立妙记；妙记查询失败只记日志，不阻塞 VC 会议主链路。
      const readyStandaloneMinutes = [];
      let stateBackfilled = false;
      try {
        const ownedMinutes = await searchOwnedMinutes(startDate, endDate);
        const metaByToken = new Map(ownedMinutes.map((item) => [item.minuteToken, item]));
        const pendingTokens = ownedMinutes
          .map((item) => item.minuteToken)
          .filter((token) => !vcMinuteTokens.has(token) && shouldInspectMinuteInPoll(token));
        if (pendingTokens.length > 0) {
          const minuteDetails = await fetchMinuteDetails(pendingTokens);
          for (const row of minuteDetails) {
            if (vcMinuteTokens.has(row.minuteToken)) continue;
            if (row.noteId && vcNoteIds.has(row.noteId)) continue;
            const existing = findProcessedEntry({ noteId: row.noteId, minuteToken: row.minuteToken });
            if (existing && (existing.entry.seeded === true || nonEmpty(existing.entry.noteId))) {
              if (!nonEmpty(existing.entry.minuteToken)) {
                existing.entry.minuteToken = row.minuteToken;
                cancelMinuteFallback({ noteId: row.noteId, minuteToken: row.minuteToken });
                stateBackfilled = true;
              }
              continue;
            }
            const meta = metaByToken.get(row.minuteToken);
            readyStandaloneMinutes.push({
              meetingId: null,
              topic: row.topic,
              startTime: meta?.startTime || null,
              endTime: null,
              noteId: row.noteId,
              noteToken: null,
              verbatimToken: null,
              minuteToken: row.minuteToken,
              minuteUrl: meta?.minuteUrl || null,
              eventId: null,
              trigger: 'poll:minutes+search',
            });
          }
        }
      } catch (err) {
        logger.error('[feishu-meeting] Minutes poll error:', err?.code || err?.message || 'MINUTES_POLL_FAILED');
      }

      if (isInitialSeed) {
        const seededAt = new Date(nowMs).toISOString();
        state.seededAt = seededAt;
        let seededCount = 0;
        for (const m of readyMeetings) {
          state.processed[m.meeting_id.trim()] = {
            seeded: true,
            seededAt,
            topic: nonEmpty(m.topic),
            noteId: nonEmpty(m.note_id),
            minuteToken: nonEmpty(m.minute_token),
          };
          seededCount++;
        }
        for (const rec of readyStandaloneMinutes) {
          const key = getRecordKey(rec);
          if (!key || state.processed[key]) continue;
          state.processed[key] = {
            seeded: true,
            seededAt,
            kind: 'recording',
            topic: rec.topic,
            noteId: rec.noteId,
            minuteToken: rec.minuteToken,
          };
          seededCount++;
        }
        stateExisted = true;
        saveState(settings.stateFile, state, nowMs);
        logger.log(`[feishu-meeting] Initial seed complete: skipped ${seededCount} existing meeting/recording(s) with artifacts.`);
        return { ok: true, seeded: seededCount, triggered: 0 };
      }

      let triggered = 0;
      for (const m of readyMeetings) {
        const id = m.meeting_id.trim();
        const noteId = nonEmpty(m.note_id);
        const minuteToken = nonEmpty(m.minute_token);
        if (!noteId) {
          // 仅有录制妙记而尚无智能纪要：已兜底触发过或仍在宽限期内则跳过，避免抢跑无权妙记。
          if (isProcessed(id, { hasNote: false })) continue;
          if (!isMinuteFallbackReady(m, nowMs)) continue;
        }
        const res = await dispatchMeeting({
          meetingId: id,
          topic: nonEmpty(m.topic),
          startTime: nonEmpty(m.start_time),
          endTime: nonEmpty(m.end_time),
          noteId,
          noteToken: null,
          verbatimToken: null,
          minuteToken,
          minuteUrl: null,
          eventId: null,
          trigger: 'poll:vc+search',
        });
        if (res.ok) triggered++;
      }

      for (const rec of readyStandaloneMinutes) {
        if (!rec.noteId) {
          if (isProcessed(rec, { hasNote: false })) continue;
          if (!isMinuteFallbackReady(rec, nowMs)) continue;
        }
        const res = await dispatchMeeting(rec);
        if (res.ok) triggered++;
      }

      if (stateBackfilled && triggered === 0) {
        saveState(settings.stateFile, state, nowMs);
      }
      return { ok: true, triggered };
    } catch (err) {
      logger.error('[feishu-meeting] Poll error:', err?.code || err?.message || 'POLL_FAILED');
      return { ok: false, error: err?.code || err?.message || 'POLL_FAILED' };
    } finally {
      polling = false;
    }
  }

  async function dispatchMinuteEventFallback(parsed) {
    if (stopped || isProcessed(parsed, { hasNote: false })) return;
    let record = parsed;
    // 非会议独立妙记事件本身不含 note_id；兜底触发前查一次 minutes +detail，
    // 既可在已补出 note_id 时直接升级，也能与先到达的 vc.note.generated_v1 跨源去重。
    if (!record.meetingId && record.minuteToken) {
      try {
        const rows = await fetchMinuteDetails([record.minuteToken]);
        const detail = rows.find((r) => r.minuteToken === record.minuteToken);
        if (detail) {
          record = {
            ...record,
            noteId: detail.noteId || record.noteId,
            topic: detail.topic || record.topic,
          };
          const existing = findProcessedEntry(record);
          if (existing && (existing.entry.seeded === true || nonEmpty(existing.entry.noteId))) {
            if (!nonEmpty(existing.entry.minuteToken)) {
              existing.entry.minuteToken = record.minuteToken;
              saveState(settings.stateFile, state, now());
            }
            return;
          }
        }
      } catch {}
    }
    await dispatchMeeting(record);
  }

  function startEventConsumer(eventKey, backoffMs = MIN_BACKOFF_MS) {
    if (stopped) return;
    let stdoutBuf = '';
    let stderrBuf = '';
    let ready = false;
    const child = spawnFn(settings.larkCli, ['event', 'consume', eventKey, '--as', 'user'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
    });
    children.set(eventKey, child);

    child.stdout?.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl);
        stdoutBuf = stdoutBuf.slice(nl + 1);
        const parsed = parseFeishuEvent(eventKey, line);
        if (parsed) {
          if (nonEmpty(parsed.noteId)) {
            dispatchMeeting(parsed).catch(() => {});
          } else if (!isProcessed(parsed, { hasNote: false })) {
            // 仅收到录制妙记事件：先等宽限期让智能纪要（vc.note.generated_v1）优先触发，到期仍无 note 才兜底。
            const timerKey = getRecordKey(parsed);
            const graceMs = getMinuteGraceMs();
            if (graceMs <= 0) {
              dispatchMinuteEventFallback(parsed).catch(() => {});
            } else if (timerKey && !minuteFallbackTimers.has(timerKey)) {
              const timer = setTimeout(() => {
                minuteFallbackTimers.delete(timerKey);
                dispatchMinuteEventFallback(parsed).catch(() => {});
              }, graceMs);
              timer.unref?.();
              minuteFallbackTimers.set(timerKey, timer);
            }
          }
        }
      }
    });

    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderrBuf += text;
      if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-4096);
      if (!ready && text.includes('[event] ready')) {
        ready = true;
        logger.log(`[feishu-meeting] Event stream ready: ${eventKey}`);
      }
    });

    const scheduleRestart = (reason) => {
      children.delete(eventKey);
      if (stopped) return;
      const nextBackoff = ready ? MIN_BACKOFF_MS : Math.min(backoffMs * 2, MAX_BACKOFF_MS);
      const delay = ready ? MIN_BACKOFF_MS : backoffMs;
      const errJson = parseCliJson(stderrBuf);
      const detail = errJson?.error?.subtype || errJson?.error?.type || reason;
      logger.error(`[feishu-meeting] Consumer ${eventKey} exited (${detail}), retrying in ${Math.round(delay / 1000)}s...`);
      const timer = setTimeout(() => {
        retryTimers.delete(eventKey);
        startEventConsumer(eventKey, nextBackoff);
      }, delay);
      timer.unref?.();
      retryTimers.set(eventKey, timer);
    };

    child.on('error', (err) => scheduleRestart(err?.code || 'SPAWN_ERROR'));
    child.on('close', (code) => scheduleRestart(`code=${code}`));
  }

  return {
    pollOnce,
    dispatchMeeting,
    async start() {
      stopped = false;
      // 先执行一次启动轮询（首次启动做基线 seed，非首次补扫离线期间遗漏的会议）。
      if (settings.pollIntervalMinutes > 0 || !stateExisted) {
        await pollOnce({ seedIfFresh: true });
      }
      for (const eventKey of settings.events) {
        startEventConsumer(eventKey);
      }
      if (settings.pollIntervalMinutes > 0) {
        pollTimer = setInterval(() => {
          pollOnce({ seedIfFresh: false }).catch(() => {});
        }, settings.pollIntervalMinutes * 60 * 1000);
        pollTimer.unref?.();
      }
      logger.log(`[feishu-meeting] Started (events=${settings.events.join(',') || 'none'}, poll=${settings.pollIntervalMinutes}m).`);
      return 0;
    },
    async stop() {
      stopped = true;
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      for (const timer of retryTimers.values()) clearTimeout(timer);
      retryTimers.clear();
      for (const timer of minuteFallbackTimers.values()) clearTimeout(timer);
      minuteFallbackTimers.clear();
      minuteOnlyFirstSeen.clear();
      const exits = [];
      for (const child of children.values()) {
        exits.push(new Promise((resolve) => {
          let settled = false;
          const done = () => { if (!settled) { settled = true; resolve(); } };
          child.once?.('close', done);
          child.once?.('error', done);
          // 优雅退出：关闭 stdin 并发送 SIGTERM，避免 kill -9 泄漏飞书服务端订阅。
          try { child.stdin?.end(); } catch {}
          try { child.kill?.('SIGTERM'); } catch {}
          const t = setTimeout(done, STOP_WAIT_MS);
          t.unref?.();
        }));
      }
      children.clear();
      await Promise.all(exits);
    },
  };
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const logger = options.logger || globalThis.console;
  const baseDir = options.baseDir || process.env.ASSISTANT_HOME || process.env.SIRI_HOME || path.dirname(fileURLToPath(import.meta.url));
  const configPath = path.join(baseDir, 'config.json');
  let config;
  try { config = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch {
    logger.error('[feishu-meeting] Failed to read config.json');
    return 1;
  }
  const settings = readFeishuMeetingConfig(config, baseDir);
  if (!settings) {
    logger.error('[feishu-meeting] Disabled or missing feishuMeeting config.');
    return 1;
  }
  const multicaSettings = readMulticaConfig(config);
  if (!multicaSettings) {
    logger.error('[feishu-meeting] Missing multica config.');
    return 1;
  }
  const effectiveMultica = {
    ...multicaSettings,
    agentId: settings.agentId || multicaSettings.agentId,
    agentName: settings.agentName || multicaSettings.agentName,
  };
  const watcher = createFeishuMeetingWatcher({
    settings,
    multica: createMultica(effectiveMultica),
    logger,
  });

  if (argv.includes('--poll-once')) {
    const res = await watcher.pollOnce({ seedIfFresh: !argv.includes('--no-seed') });
    return res.ok ? 0 : 1;
  }

  const shutdown = async () => {
    await watcher.stop();
    process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  return watcher.start();
}

if (process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1])) {
  process.exitCode = await main();
}
