import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { readMulticaConfig, createMultica, spawnCli } from './multica.mjs';
import { openItems, readLedgerConfig, readOwnerConfig, addWorkMinutes, briefDueDate, isWorkTime, localParts } from './items.mjs';
import { createOwnerChannel, findSecret, OWNER_CHANNEL } from './owner-channel.mjs';
import { createGuard } from './guard.mjs';
import { readFeishuMeetingConfig, createFeishuMeetingWatcher } from './feishu-meeting.mjs';
import {
  readHomeConfig, openThreadWatches, createHomeController, applyHomeSettings, validateHomeSettingsInput,
  extractThreadLinks, extractTicketHint, isFyiMessage,
} from './home-tab.mjs';

const BASE_DIR = path.dirname(fileURLToPath(import.meta.url));
// Runtime state is created only by the entrypoint or an explicitly injected test.
export function createBridge({
  baseDir = BASE_DIR, env = process.env,
  fetch: fetchImpl = globalThis.fetch, WebSocket: WebSocketImpl = globalThis.WebSocket,
  logger = globalThis.console,
  now = () => Date.now(),
  runCli = spawnCli,
} = {}) {
const fetch = fetchImpl;
const WebSocket = WebSocketImpl;
const console = logger;
// Metadata only: never log message bodies, URLs, authorization or response bodies.
// This clock proves local stages, not when the remote platform starts a run.
function trace(stage, payload, details = {}) {
  console.log('[bridge-event]', JSON.stringify({
    at: new Date(now() + 8 * 60 * 60 * 1000).toISOString().replace('Z', '+08:00'),
    stage, event_id: payload.event_id || null,
    channel: payload.channel || payload.item?.channel || null,
    ts: payload.ts || payload.item?.ts || null,
    thread_ts: payload.thread_ts || payload.ts || payload.item?.ts || null,
    ...details,
  }));
}
const SECRETS_FILE = path.join(baseDir, 'secrets.json');
const CONFIG_FILE = path.join(baseDir, 'config.json');
const SENT_TS_FILE = path.join(baseDir, 'sent-ts.json');

const PAUSED_CHANNEL_ID = /^[CDG][A-Z0-9]{8,}$/;
function loadPausedChannels() {
  try {
    const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    const raw = config && Array.isArray(config.pausedChannels) ? config.pausedChannels : [];
    return new Set(raw.filter((id) => typeof id === 'string' && PAUSED_CHANNEL_ID.test(id)));
  } catch {
    return new Set();
  }
}
function isPausedChannel(channel) {
  return Boolean(channel && loadPausedChannels().has(channel));
}

let secrets = {};
try {
  const parsed = JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8'));
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) secrets = parsed;
} catch {}

const SLACK_APP_TOKEN = env.SLACK_APP_TOKEN || secrets.SLACK_APP_TOKEN;
const SLACK_USER_TOKEN = env.SLACK_USER_TOKEN || secrets.SLACK_USER_TOKEN;
const SLACK_BOT_TOKEN = env.SLACK_BOT_TOKEN || secrets.SLACK_BOT_TOKEN;
// config.json 的原始内容；读不到当作空。
function readConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}
// 每次投递都重新读配置，改 config.json 不需要重启。
function multica() {
  const settings = readMulticaConfig(readConfig());
  return settings ? { settings, client: createMultica(settings, runCli) } : null;
}

// 主人与助理的身份来自 config.json 的 owner 段（见 items.mjs 的 readOwnerConfig）。
const OWNER = readOwnerConfig(CONFIG_FILE);
if (!OWNER.userId) throw new Error('OWNER_NOT_CONFIGURED: config.json 缺少 owner.userId');
const OWNER_USER_ID = OWNER.userId;
// 助理 bot 在 Slack 里的用户 ID：它发的消息不是待处理消息。
const ASSISTANT_BOT_USER_ID = OWNER.assistantBotUserId;
const SELF_DM_CHANNELS = new Set(OWNER.selfDmChannel ? [OWNER.selfDmChannel] : []);

function isSentBySiri(ts) {
  if (!ts) return false;
  try {
    const list = JSON.parse(fs.readFileSync(SENT_TS_FILE, 'utf8'));
    return Array.isArray(list) && list.includes(ts);
  } catch {
    return false;
  }
}

function isDirectMessage(ev) {
  const channel = ev.channel || '';
  return ev.channel_type === 'im' || channel.startsWith('D');
}

// —— 账本 ——
// 待处理消息指：明确 @Owner 的消息、非工作时间发给 Owner 的 DM、Owner 加了 eyes 的消息、Owner @自己 的消息（由 config.json 的 ledger.entries 逐项放开）。
// 别人在私聊（含多人私聊）里的消息，连同其中的 @Owner，只在开了 dm 时入账。
// 其它事件一律不处理。
const ITEMS_FILE = path.join(baseDir, 'items.sqlite');
const STALE_UNWOKEN_MS = 2 * 60 * 1000;
// 不在 thread 里的私聊整个会话算一个对话；它的任务一天没动过就另起一条，免得一条任务越积越长。
const DM_TASK_IDLE_MS = 24 * 3600000;
const ledgerError = (code) => {
  console.error('[bridge] Ledger error:', code);
  alertOwner(code, `账本出错（${code}）。新消息照常叫醒助理，但可能没有记账；需要你看一下 Mac 上的 bridge。`);
};

let itemsStore = null;
function ledgerStore() {
  if (itemsStore) return itemsStore;
  try {
    itemsStore = openItems(ITEMS_FILE, { now });
  } catch {
    ledgerError('LEDGER_OPEN_FAILED');
  }
  return itemsStore;
}

let watchStoreInstance = null;
function watchStore() {
  if (watchStoreInstance) return watchStoreInstance;
  try {
    watchStoreInstance = openThreadWatches(ITEMS_FILE, { now });
  } catch {
    console.error('[bridge] Home watch store error:', 'WATCH_STORE_OPEN_FAILED');
  }
  return watchStoreInstance;
}

// 助理发的消息：频道里和 bot 私聊里由助理 bot 发，按发送者认；私聊里以 Owner 的账号发并带助理标识。
// 助理标识只在 Owner 账号发出的消息上才算数；同事的消息里引用了这个标识，仍然是同事的消息。
function isAssistantMessage(ev) {
  if (ASSISTANT_BOT_USER_ID && ev.user === ASSISTANT_BOT_USER_ID) return true;
  const signed = ev.user === OWNER_USER_ID
    && (OWNER.signaturePattern.test(ev.text || '') || OWNER.signaturePattern.test(ev.blocks ? JSON.stringify(ev.blocks) : ''));
  return isSentBySiri(ev.ts) || signed;
}

// 同步判断一条事件是不是待处理消息。只用事件自带的字段和本机的配置、账本，保证能在向 Slack 确认之前入账。
// botChannel 是 bot 私聊的频道，bot 通道没开时为 null。
function classifyPending(ev, { entries, workHours, mentionGroups = [], ownerOnlyChannels = [], trustedBots = [] }, botChannel = null) {
  if (ev.type === 'reaction_added') {
    const item = ev.item || {};
    if (!entries.includes('eyes') || ev.reaction !== 'eyes' || ev.user !== OWNER_USER_ID) return null;
    if (item.type !== 'message' || !item.channel || !item.ts) return null;
    if (SELF_DM_CHANNELS.has(item.channel) || item.channel === botChannel || isPausedChannel(item.channel)) return null;
    return {
      entry: 'eyes', channel: item.channel, messageTs: item.ts, threadTs: item.ts,
      conversation: `${item.channel}:${item.ts}`, requester: ev.item_user || null, botId: null,
      dm: item.channel.startsWith('D'),
    };
  }
  if (ev.type !== 'message') return null;
  const channel = ev.channel || '';
  if (!channel || !ev.ts || isPausedChannel(channel)) return null;
  // 只听 Owner 的频道：别人的消息一律不入账。
  if (ownerOnlyChannels.includes(channel) && ev.user !== OWNER_USER_ID) return null;
  const selfDm = SELF_DM_CHANNELS.has(channel);
  const botDm = Boolean(botChannel) && channel === botChannel;
  if (ev.subtype && !['file_share', 'thread_broadcast', 'bot_message'].includes(ev.subtype)) return null;
  const text = ev.text || '';
  const blocksStr = ev.blocks ? JSON.stringify(ev.blocks) : '';
  // 助理自己发出的消息不是待处理消息。
  if (isAssistantMessage(ev) || OWNER.ignoreMentions.some((id) => text.includes(`<@${id}`))) return null;
  const dm = isDirectMessage(ev);
  const mention = text.includes(`<@${OWNER_USER_ID}>`) || blocksStr.includes(`<@${OWNER_USER_ID}>`);
  // Owner @Siri（助理 bot）和 @自己 一样算交办，在哪里都行：事件是以 Owner 的身份收到的，bot 不用在那个对话里（Owner 2026-11-17）。
  const mentionsAssistant = Boolean(ASSISTANT_BOT_USER_ID) && (text.includes(`<@${ASSISTANT_BOT_USER_ID}>`) || blocksStr.includes(`<@${ASSISTANT_BOT_USER_ID}>`));
  // @了 Owner 所在、配置里列出的用户组：正文里是 <!subteam^S…>，blocks 里是 usergroup 元素。
  const groupMention = mentionGroups.some((id) => text.includes(`<!subteam^${id}`) || blocksStr.includes(`"usergroup_id":"${id}"`));
  let entry = null;
  // bot 私聊里 Owner 本人（非 bot/app 代发）说的每一句都是对助理说的，不用 @自己；bot 自己发的不算。
  if (botDm) entry = ev.user === OWNER_USER_ID && !ev.bot_id && !ev.app_id && entries.includes('self') ? 'self' : null;
  // Owner 自己的发言只有本人（非 bot/app 代发）@自己 或 @助理 才算交办，在哪里都一样；自 DM 里只认这两种。别人 @助理 不入账。
  else if (ev.user === OWNER_USER_ID && !ev.bot_id && !ev.app_id) entry = (mention || mentionsAssistant) && entries.includes('self') ? 'self' : null;
  else if (selfDm) entry = null;
  // 别人在 1:1 私聊、多人私聊里的消息（含 @Owner）都看 dm 这一项：没开就不入账，Owner 要交给助理时自己加 :eyes: 或 @自己（Owner 2026-12-08）。
  else if ((dm || ev.channel_type === 'mpim') && !entries.includes('dm')) entry = null;
  else if (mention && entries.includes('mention')) entry = 'mention';
  // 用户组里不只 Owner，这句话不一定冲他来：单记成 group，由助理判断要不要接。
  else if (groupMention && entries.includes('mention')) entry = 'group';
  // 私聊只在非工作时间入账：工作时间 Owner 自己看私聊，要助理接手就加 :eyes:。
  else if (dm && entries.includes('dm') && !isWorkTime(now(), workHours) && ev.user && ev.user !== 'USLACKBOT' && !ev.bot_id) entry = 'dm';
  // 纯 bot 发出的 @Owner / @用户组 默认不自动触发，避免和原频道通知双重提醒；只有在 trustedBots 白名单里的才放行。
  // Owner 真要交给助理时可以自己加 :eyes: 或 @Assistant。带员工 user 的应用代发（非 bot_message）在 processPending 按 users.info 再判。
  if ((entry === 'mention' || entry === 'group') && (ev.subtype === 'bot_message' || (Boolean(ev.bot_id) && !ev.user))) {
    const trustedBot = [ev.user, ev.bot_id].some((id) => id && trustedBots.includes(id));
    if (!trustedBot) entry = null;
  }
  if (!entry) return null;
  const threadTs = ev.thread_ts || ev.ts;
  return {
    entry, channel, messageTs: ev.ts, threadTs,
    // 不在 thread 里的 DM，同一个 DM 会话算一次对话。自 DM 和 bot 私聊里每条交办各算一次对话，不把整个私聊当成对话。
    // bot 私聊里在某条通知下面的回复，归到那条通知说的事所在的对话（见 recordPending）。
    conversation: dm && !ev.thread_ts && !selfDm && !botDm ? channel : `${channel}:${threadTs}`,
    requester: ev.user || null, botId: ev.bot_id || null, dm, botDm,
  };
}

// Owner 自己在某个对话里说了话（不是助理替他发的，也不在 bot 私聊里）：记下时间，并自动静音该对话下仍在等待的卡片提醒。
// 他在场，这个对话里之后办完的事不再私聊通知，等待卡片也不再 2–4 小时后弹提醒（Owner 2026-11-17 / 12-09）。
function noteOwnerSpoke(ev, botChannel) {
  if (ev.type !== 'message' || ev.user !== OWNER_USER_ID || !ev.channel || !ev.ts || ev.channel === botChannel) return [];
  if ((ev.subtype && !['file_share', 'thread_broadcast'].includes(ev.subtype)) || isAssistantMessage(ev)) return [];
  const conversation = ev.thread_ts ? `${ev.channel}:${ev.thread_ts}` : isDirectMessage(ev) ? ev.channel : `${ev.channel}:${ev.ts}`;
  const store = ledgerStore();
  if (!store) return [];
  store.setMeta(`owner_spoke:${conversation}`, String(now()));
  return store.muteConversationReminders(conversation);
}

// 请求方回答了助理的追问：同一个对话里、助理在等他回答的事，他的下一条消息不用 @Owner 也算回答（Owner 2026-11-17）。
// 只认请求方本人；频道里只认 thread 里的回复，私聊里都算。在入账前同步记下"已回答"，之后再叫助理。
function answerOf(ev, config, botChannel) {
  if (ev.type !== 'message' || !ev.user || !ev.channel || !ev.ts || ev.channel === botChannel) return null;
  if ((ev.subtype && !['file_share', 'thread_broadcast'].includes(ev.subtype)) || isAssistantMessage(ev)) return null;
  if (isPausedChannel(ev.channel) || (config.ownerOnlyChannels.includes(ev.channel) && ev.user !== OWNER_USER_ID)) return null;
  const conversation = ev.thread_ts ? `${ev.channel}:${ev.thread_ts}` : isDirectMessage(ev) ? ev.channel : null;
  if (!conversation) return null;
  const store = ledgerStore();
  const waiting = store?.awaitingAnswerFrom(conversation, ev.user) || [];
  if (!waiting.length) return null;
  store.answered(waiting.map((item) => item.id));
  return { conversation, ids: waiting.map((item) => item.id) };
}

// —— 按配置结掉 ——
// config.json 的 ledger.autoResolve 列出"出现了就说明事情已经有了结果"的消息，例如发布确认的 thread 里 bot 回的
// Deployed to production successful（Owner 2026-11-19：程序不要太耦合）。这里不认识具体的 bot 或频道，只看配置：
// 等 Owner 处理或确认的事所在的 thread 里，出现一条比它晚、不是助理自己发的、正文匹配某条配置的消息，就把它结掉。
function messageTexts(msg) {
  const texts = [msg.text];
  for (const a of Array.isArray(msg.attachments) ? msg.attachments : []) texts.push(a?.pretext, a?.title, a?.text, a?.fallback);
  return texts.filter((t) => typeof t === 'string' && t.trim());
}

// 这条消息结掉了 items 里的哪几件：记为 done，依据写"<note>（那条消息）"。已经不在等 Owner 的不动。
function resolveWith(store, items, msg, rules) {
  if (!msg?.ts || isAssistantMessage(msg)) return [];
  let hit = null;
  for (const text of messageTexts(msg)) {
    const rule = rules.find((r) => r.regex.test(text));
    if (rule) { hit = { rule, text }; break; }
  }
  if (!hit) return [];
  const quoted = hit.text.replace(/\s+/g, ' ').trim();
  const evidence = `${hit.rule.note}（${quoted.length > 200 ? `${quoted.slice(0, 199)}…` : quoted}）`;
  return items.filter((item) => Number(msg.ts) > Number(item.message_ts))
    .map((item) => store.resolveByRule(item.id, evidence)).filter(Boolean);
}

// 收到的消息是不是在一件等 Owner 的事的 thread 里、匹配配置：是就当场结掉（在入账时同步做，之后再去掉 eyes、改通知）。
function resolvedBy(ev, config) {
  if (!config.autoResolve.length || ev.type !== 'message' || !ev.channel || !ev.ts || !ev.thread_ts || ev.thread_ts === ev.ts) return [];
  if (ev.subtype && !['bot_message', 'file_share', 'thread_broadcast'].includes(ev.subtype)) return [];
  if (isPausedChannel(ev.channel)) return [];
  const store = ledgerStore();
  const waiting = store?.awaitingOwner(`${ev.channel}:${ev.thread_ts}`) || [];
  return waiting.length ? resolveWith(store, waiting, ev, config.autoResolve) : [];
}

// 结掉之后对外的两步，和 item-cli 的 close 一样：去掉助理加过的 eyes，第一条通知改成已办完。
// 不另外私聊 Owner：结果就在他看得到的 thread 里，进每日简报的"已结"。做不成只记日志，不影响记账。
async function settleResolved(items, at) {
  trace('auto_resolved', at, { items: items.map((item) => item.id) });
  for (const item of items) {
    const eyes = await owner.removeEyes(item);
    if (!eyes.removed && eyes.reason !== 'not_needed') console.error('[bridge] Owner channel error:', eyes.reason);
    const head = await owner.refreshHead(ledgerStore()?.get(item.id) || item);
    if (!head.updated && !['off', 'not_needed'].includes(head.reason)) console.error('[bridge] Owner channel error:', head.reason);
  }
}

// 入账发生在向 Slack 确认之前，所以这里不能抛错。
// payload 是事件外面那一层，用它的 authorizations 认出只有 bot 看得见的事件。
function recordPending(ev, payload = {}) {
  let pending = null, answer = null, resolved = [], mutedByOwner = [];
  try {
    const config = readLedgerConfig(CONFIG_FILE);
    // bot 私聊是一个私聊频道；别的事件不用去账本里查它。
    const inDm = (ev.channel || ev.item?.channel || '').startsWith('D');
    const botChannel = inDm && config.ownerChannel === OWNER_CHANNEL && SLACK_BOT_TOKEN ? ledgerStore()?.getMeta('owner_bot_channel') ?? null : null;
    // bot 只为 Owner 服务。App Home 的消息入口对整个 workspace 开放，Slack 不能按人限制，所以别人私聊 bot 的消息也会投递过来。
    // 这类私聊 Owner 不在里面，只有 bot 看得见，投递时的身份是 bot：除了 Owner 和 bot 的那个私聊，一律不处理。
    if (inDm && payload.authorizations?.[0]?.is_bot === true && ev.channel !== botChannel) {
      return { pending: null, recorded: null, reason: 'not_owner_bot_dm' };
    }
    // Owner 本人（非 bot/app 代发）在 bot 私聊里回复改规则的申请（"批准"/"拒绝"）：由 bridge 处理，不入账、不交给助理。
    if (botChannel && ev.type === 'message' && ev.channel === botChannel && ev.user === OWNER_USER_ID && !ev.bot_id && !ev.app_id
      && !ev.subtype && ev.thread_ts && ev.thread_ts !== ev.ts) {
      const request = guard().noticeOf(ev.thread_ts);
      if (request) return { pending: null, recorded: null, guardReply: { ...request, threadTs: ev.thread_ts, text: String(ev.text || '').trim() } };
    }
    pending = classifyPending(ev, config, botChannel);
    mutedByOwner = noteOwnerSpoke(ev, botChannel);
    answer = answerOf(ev, config, botChannel);
    resolved = resolvedBy(ev, config);
    // Owner 在某条通知下面回复：这是他对那件事的回答，和那件事算同一个对话。
    if (pending?.botDm && pending.threadTs !== pending.messageTs) {
      const about = ledgerStore()?.noticeItem(pending.channel, pending.threadTs);
      if (about) pending.conversation = about.conversation;
    }
  } catch {
    ledgerError('LEDGER_CLASSIFY_FAILED');
  }
  if (!pending) return { pending: null, recorded: null, answer, resolved, mutedByOwner };
  let recorded = null, writeFailed = false;
  try {
    const store = ledgerStore();
    if (!store) {
      writeFailed = true;
      ledgerError('LEDGER_UNAVAILABLE');
    } else {
      recorded = store.record(pending) || null;
    }
  } catch {
    writeFailed = true;
    ledgerError('LEDGER_WRITE_FAILED');
  }
  return { pending, recorded, writeFailed, resolved, mutedByOwner };
}

// 找 Owner 的 bot 私聊。账本坏了也能发告警，所以这里只用已经打开的账本，不重新打开。
const owner = createOwnerChannel({
  fetch, botToken: SLACK_BOT_TOKEN, userToken: SLACK_USER_TOKEN, ownerId: OWNER_USER_ID, ownerName: OWNER.name, assistantName: OWNER.assistantName,
  getStore: () => itemsStore, isEnabled: () => readLedgerConfig(CONFIG_FILE).ownerChannel === OWNER_CHANNEL,
  isSessionsEnabled: () => readLedgerConfig(CONFIG_FILE).agentSessions,
});

// App Home 控制器（轨道 2 活 Thread 追踪 + 轨道 1 账本统一展示）。
const homeCtrl = createHomeController({
  fetch, botToken: SLACK_BOT_TOKEN, userToken: SLACK_USER_TOKEN,
  ownerId: OWNER_USER_ID, ownerName: OWNER.name, assistantName: OWNER.assistantName,
  assistantBotUserId: OWNER.assistantBotUserId,
  baseDir,
  getRawConfig: readConfig,
  getItemsStore: () => ledgerStore(),
  getWatchStore: () => watchStore(),
  getHomeConfig: () => readHomeConfig(CONFIG_FILE),
  getLedgerConfig: () => readLedgerConfig(CONFIG_FILE),
  isPausedChannel,
  selfDmChannels: SELF_DM_CHANNELS,
  notifyOwner: (text) => owner.tell(text),
  now,
  logger: console,
});

async function refreshHomeNow() {
  if (!homeCtrl.enabled()) return;
  await homeCtrl.publishForUser(OWNER_USER_ID).catch(() => null);
}

// 轨道 2 活 Thread 追踪事件处理：独立于助理审批流，不唤醒 Multica、不发 DM 噪音。
async function processHomeEvent(ev, receipt) {
  if (!homeCtrl.enabled() || !ev) return;
  const homeCfg = readHomeConfig(CONFIG_FILE);
  const ledgerCfg = readLedgerConfig(CONFIG_FILE);
  const wStore = watchStore();
  if (!wStore) return;
  const botChannel = ledgerStore()?.getMeta('owner_bot_channel') ?? null;

  if (ev.type === 'reaction_added' && ev.user === OWNER_USER_ID) {
    const item = ev.item || {};
    if (item.type !== 'message' || !item.channel || !item.ts) return;
    if (SELF_DM_CHANNELS.has(item.channel) || item.channel === botChannel || isPausedChannel(item.channel)) return;
    if (ev.reaction === homeCfg.pinReaction) {
      let msgs = await threadMessages(item.channel, item.ts);
      let threadTs = item.ts;
      // 若 pin 在 thread 子回复上，Slack conversations.replies 仅返回该条；需再以根 thread_ts 拉齐最新楼层。
      if (msgs && msgs.length && msgs[0].thread_ts && msgs[0].thread_ts !== item.ts) {
        threadTs = msgs[0].thread_ts;
        const fullMsgs = await threadMessages(item.channel, threadTs);
        if (fullMsgs && fullMsgs.length) msgs = fullMsgs;
      }
      let latest = { ts: item.ts, user: ev.item_user || null, bot_id: null, text: '', blocks: null };
      let allLinks = [];
      let title = null;
      if (msgs && msgs.length) {
        threadTs = msgs[0].thread_ts || msgs[0].ts || threadTs;
        latest = msgs[msgs.length - 1];
        for (const m of msgs.slice(-20)) {
          allLinks = allLinks.concat(extractThreadLinks(m.text, m.blocks));
          if (!title) title = extractTicketHint(m.text);
        }
      } else {
        threadTs = await threadRootOf(item.channel, item.ts);
      }
      wStore.pinThread(OWNER_USER_ID, {
        channel: item.channel,
        threadTs,
        pinMessageTs: item.ts,
        latestTs: latest.ts || item.ts,
        latestUser: latest.user || latest.bot_id || null,
        latestIsBot: Boolean(latest.bot_id || latest.subtype === 'bot_message'),
        latestText: latest.text || '',
        links: allLinks,
        title,
      });
      trace('home_watch', receipt, { action: 'pin', thread_ts: threadTs });
      homeCtrl.scheduleRefresh(500);
      return;
    }
    if (ev.reaction === 'white_check_mark') {
      const threadTs = await threadRootOf(item.channel, item.ts);
      const changed = wStore.resolveByCheckReaction(OWNER_USER_ID, item.channel, threadTs);
      if (changed) {
        trace('home_watch', receipt, { action: 'check_resolved', watch_id: changed.id });
        homeCtrl.scheduleRefresh(500);
      }
    }
    return;
  }

  if (ev.type === 'reaction_removed' && ev.user === OWNER_USER_ID && ev.reaction === homeCfg.pinReaction) {
    const item = ev.item || {};
    if (item.type !== 'message' || !item.channel || !item.ts) return;
    const byPin = wStore.findByPinMessage(OWNER_USER_ID, item.channel, item.ts);
    const threadTs = byPin ? byPin.thread_ts : await threadRootOf(item.channel, item.ts);
    const changed = wStore.unpinThread(OWNER_USER_ID, item.channel, threadTs);
    if (changed) {
      trace('home_watch', receipt, { action: 'unpin', watch_id: changed.id });
      homeCtrl.scheduleRefresh(500);
    }
    return;
  }

  if (ev.type !== 'message' || !ev.channel || !ev.ts) return;
  if (SELF_DM_CHANNELS.has(ev.channel) || ev.channel === botChannel || isPausedChannel(ev.channel)) return;
  if (ev.subtype && !['file_share', 'thread_broadcast', 'bot_message'].includes(ev.subtype)) return;
  if (isAssistantMessage(ev)) return;

  const threadTs = ev.thread_ts || ev.ts;
  const text = ev.text || '';
  const blocksStr = ev.blocks ? JSON.stringify(ev.blocks) : '';
  const senderId = ev.user || ev.bot_id || null;
  const mentionsOwner = text.includes(`<@${OWNER_USER_ID}>`) || blocksStr.includes(`<@${OWNER_USER_ID}>`);
  const groupMention = ledgerCfg.mentionGroups.some((id) => text.includes(`<!subteam^${id}`) || blocksStr.includes(`"usergroup_id":"${id}"`));
  const explicitWatchBot = Boolean(homeCfg.watchBots.length && [ev.user, ev.bot_id].some((id) => id && homeCfg.watchBots.includes(id)));
  let isBotMsg = Boolean(ev.bot_id || ev.subtype === 'bot_message' || explicitWatchBot);
  if (!isBotMsg && homeCfg.watchAllBots && (mentionsOwner || groupMention) && ev.user && ev.user !== OWNER_USER_ID && ev.user !== 'USLACKBOT') {
    if ((await requesterKind(ev.user, null)) === 'bot') isBotMsg = true;
  }
  const links = extractThreadLinks(text, ev.blocks);
  const title = extractTicketHint(text);
  const fromWatchBot = explicitWatchBot || Boolean(homeCfg.watchAllBots && isBotMsg && senderId && senderId !== OWNER_USER_ID && senderId !== 'USLACKBOT');

  if (fromWatchBot && (mentionsOwner || groupMention)) {
    const fyi = isFyiMessage(text, { fyiPatterns: homeCfg.fyiPatterns, autoResolve: ledgerCfg.autoResolve });
    const row = wStore.recordBotMention(OWNER_USER_ID, {
      channel: ev.channel, threadTs, messageTs: ev.ts, senderId, text, links, title, isFyi: fyi,
    });
    trace('home_watch', receipt, { action: fyi ? 'bot_fyi' : 'bot_mention', watch_id: row.id });
    homeCtrl.scheduleRefresh();
    return;
  }

  // 已追踪的 thread 里有新动态（主人回复自动消单/切等对方，对方或 Bot 新回复自动刷新最新楼层并浮回等你处理）。
  const existing = wStore.getByThread(OWNER_USER_ID, ev.channel, threadTs);
  if (existing && existing.status !== 'archived') {
    const autoRes = isFyiMessage(text, { autoResolve: ledgerCfg.autoResolve });
    const updated = wStore.recordThreadActivity(OWNER_USER_ID, {
      channel: ev.channel, threadTs, messageTs: ev.ts, senderId, isBot: isBotMsg, text, links, title, isAutoResolved: autoRes,
    });
    if (updated) {
      trace('home_watch', receipt, { action: 'thread_activity', watch_id: updated.id, status: updated.status });
      homeCtrl.scheduleRefresh();
    }
  }
}

// 故障告警：不经过主脑，由 bridge 直接经 bot 私聊告诉 Owner。同一种故障一小时最多说一次。
const ALERT_INTERVAL_MS = 60 * 60000;
const alertedAt = new Map();
async function alertOwner(code, text) {
  try {
    if (!owner.enabled()) return;
    const last = alertedAt.get(code);
    if (last != null && now() - last < ALERT_INTERVAL_MS) return;
    alertedAt.set(code, now());
    const result = await owner.alert(text);
    if (!result.sent) console.error('[bridge] Owner channel error:', result.reason);
  } catch {
    console.error('[bridge] Owner channel error:', 'OWNER_ALERT_FAILED');
  }
}

// 别人私聊 bot：bot 回一句英文说明，同一个私聊一天最多一次。bot 自己发的、编辑和删除不回，免得和自己来回。
const DECLINE_INTERVAL_MS = 24 * 3600000;
async function declineOther(ev) {
  try {
    if (ev.type !== 'message' || (ev.subtype && ev.subtype !== 'file_share') || ev.bot_id || !ev.user || !owner.enabled()) return;
    const store = ledgerStore();
    if (!store) return;
    const key = `declined_at:${ev.channel}`;
    if (now() - (Number(store.getMeta(key)) || 0) < DECLINE_INTERVAL_MS) return;
    store.setMeta(key, now());
    const result = await owner.declineOther(ev.channel);
    if (!result.sent) console.error('[bridge] Owner channel error:', result.reason);
  } catch {
    console.error('[bridge] Owner channel error:', 'DECLINE_FAILED');
  }
}

// 别人 @Siri：bot 只为 Owner 服务，这条不入账；由 bot 在那条消息上加 :x:，让对方知道 Siri 不接（Owner 2026-11-20）。
// 只看人发的新消息；同时 @了 Owner 或他所在用户组的照常按 @Owner 处理，不加。只由 bot 加：bot 不在的会话、暂停的频道、Owner 的自 DM 里不加。
function otherMentionsSiri(ev) {
  if (ev.type !== 'message' || !ev.channel || !ev.ts || !ev.user || ev.bot_id || ev.user === OWNER_USER_ID) return false;
  if (ev.subtype && !['file_share', 'thread_broadcast'].includes(ev.subtype)) return false;
  if (SELF_DM_CHANNELS.has(ev.channel) || isPausedChannel(ev.channel) || isAssistantMessage(ev)) return false;
  const text = `${ev.text || ''}${ev.blocks ? JSON.stringify(ev.blocks) : ''}`;
  const mentions = (id) => text.includes(`<@${id}>`) || text.includes(`"user_id":"${id}"`);
  return mentions(ASSISTANT_BOT_USER_ID) && !mentions(OWNER_USER_ID);
}

async function declineSiriMention(ev, receipt) {
  try {
    const result = await owner.markDeclined(ev.channel, ev.ts);
    trace('siri_mention_declined', receipt, { result: result.added ? 'added' : result.reason });
    if (!result.added && !['off', 'not_in_channel', 'channel_not_found'].includes(result.reason)) console.error('[bridge] Owner channel error:', result.reason);
  } catch {
    console.error('[bridge] Owner channel error:', 'DECLINE_MENTION_FAILED');
  }
}

// Owner 自己在别人的私聊里回了话（不是 @自己 交办，也不是助理替他发的）：那个对话里还没叫醒助理的私聊消息直接结成知会，不叫助理。
function settleOwnerReply(ev) {
  if (ev.type !== 'message' || ev.user !== OWNER_USER_ID || !ev.channel || !ev.ts) return 0;
  if (!isDirectMessage(ev) || SELF_DM_CHANNELS.has(ev.channel)) return 0;
  if ((ev.subtype && !['file_share', 'thread_broadcast'].includes(ev.subtype)) || isAssistantMessage(ev)) return 0;
  try {
    return ledgerStore()?.settleOwnerReplied(ev.thread_ts ? `${ev.channel}:${ev.thread_ts}` : ev.channel, ev.ts) ?? 0;
  } catch {
    ledgerError('LEDGER_WRITE_FAILED');
    return 0;
  }
}

// 请求方身份：公司成员、外部、bot。判断不了时记为 unknown，由 bot 按非成员处理。
// 共享频道里的外部用户 is_stranger 为假，只能靠他所属的 workspace 与 Owner 的不同来认出（Slack Connect 文档）。
// 应用用员工自己的 user token 代发时，事件同时带 bot_id 和这位员工的 user；按 user 认人，
// 员工本人照常按成员处理（Owner 2026-11-16）。纯 bot 的 user 是 is_bot 的 bot 用户，仍记为 bot。
const requesterKinds = new Map();
// 请求方在 Slack 资料里写的职位，随事项交给助理，让它按读者写回复（Owner 2026-11-25）。和身份一起查，不多调一次接口。
const requesterTitles = new Map();
let ownerTeamId = null;
async function slackUser(userId) {
  const res = await fetch(`https://slack.com/api/users.info?user=${encodeURIComponent(userId)}`, {
    headers: { Authorization: `Bearer ${SLACK_USER_TOKEN}` },
  });
  const data = await res.json();
  return (data.ok && data.user) || null;
}
async function requesterKind(userId, botId) {
  if (!userId) return botId ? 'bot' : 'unknown';
  // Owner 的账号经应用发出的消息不是 Owner 本人在说话，不给 owner。
  if (userId === OWNER_USER_ID) return botId ? 'bot' : 'owner';
  if (requesterKinds.has(userId)) return requesterKinds.get(userId);
  if (!SLACK_USER_TOKEN) return 'unknown';
  try {
    const user = await slackUser(userId);
    if (!user) return 'unknown';
    let kind;
    if (user.is_bot) kind = 'bot';
    else if (user.is_stranger || user.is_external || user.is_restricted || user.is_ultra_restricted) kind = 'external';
    else {
      if (!ownerTeamId) ownerTeamId = (await slackUser(OWNER_USER_ID))?.team_id || null;
      // 不知道 Owner 或对方属于哪个 workspace 时，不认作成员。
      if (!ownerTeamId || !user.team_id) return 'unknown';
      kind = user.team_id === ownerTeamId ? 'member' : 'external';
    }
    requesterKinds.set(userId, kind);
    if (requesterKinds.size > 2000) requesterKinds.delete(requesterKinds.keys().next().value);
    const title = (user.profile?.title || '').trim().slice(0, 100);
    if (title) requesterTitles.set(userId, title);
    if (requesterTitles.size > 2000) requesterTitles.delete(requesterTitles.keys().next().value);
    return kind;
  } catch {
    console.error('[bridge] requesterKind error:', 'SLACK_USERS_INFO_FAILED');
    return 'unknown';
  }
}

async function threadRootOf(channel, ts) {
  if (!SLACK_USER_TOKEN) return ts;
  try {
    const url = `https://slack.com/api/conversations.replies?channel=${encodeURIComponent(channel)}&ts=${encodeURIComponent(ts)}&limit=1`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${SLACK_USER_TOKEN}` } });
    const body = await res.json();
    const root = body.ok && Array.isArray(body.messages) && body.messages[0];
    return root?.thread_ts || root?.ts || ts;
  } catch {
    return ts;
  }
}

// —— 交给 Multica ——
// 每个 Slack 对话一条任务，负责人是 Siri。新对话建任务；已有任务就在下面评论，Multica 叫醒 Siri 接着原来的上下文办。
// 账本里记下每件事交给了谁（woken_agent）。
const AGENT_NAME = 'siri';
let wakeSeq = 0;
const newWakeId = () => `w${now()}-${++wakeSeq}`;
const ENTRY_LABEL = {
  mention: `@${OWNER.name}`, group: `@${OWNER.name} 所在的用户组`, dm: `发给 ${OWNER.name} 的私聊`,
  eyes: `${OWNER.name} 加了 :eyes:`, self: `${OWNER.name} @自己或 @${OWNER.assistantName} 交办`,
};

function itemLine(item, botChannel) {
  const label = item.entry === 'self' && item.channel === botChannel ? `${OWNER.name} 在 bot 私聊里说的` : ENTRY_LABEL[item.entry] || item.entry;
  // 还没来得及查身份的事按判断不了处理。
  const who = [item.requester_kind || 'unknown', item.requester_title].filter(Boolean).join('，');
  return `- #${item.id} ${label}：频道 ${item.channel}，消息 ts ${item.message_ts}，请求方 ${item.requester || '未知'}（${who}）`;
}

const REASON_TEXT = {
  rewake: '这些事唤醒过但一直没有结局，现在定结局、办理。',
  answered: '请求方回答了你的追问：用 thread-item 读他的回答，接着办。',
  unanswered: `这些事问了请求方，到时间还没有回答：再问一次、按你给的默认方案办并说明，或者转给 ${OWNER.name}。`,
  lookback: '回头看：这些事在处理中，到了回头看的时间。办完了就核对、回复、结掉；还在跑就不动；卡住了就处理并说明。',
  owner_approved: `${OWNER.name} 已在 bot 私聊点击按钮确认放行（账本已记 approve）：按方案执行、回复、结掉。`,
  owner_feedback: `${OWNER.name} 在 bot 私聊提交了补充/修改意见（未放行原高危方案；卡片已自动切为处理中）：按他的新意见办理。若需开子任务或耗时准备，先在 bot 私聊用 notify-item 或 plan-item 简短回执一句进度再等待。若他明确把动作改成了可直接执行的新指令（如「cr 没问题就 approve」「只回复不合入」），按新指令执行，满足条件后用 approve 记下他的原话并在 bot 私聊汇报后 close 闭环，不要把已被他改掉的旧方案（如合入）再挂回审批卡；只有仍需他确认外部变更时，才用 outcome semi 更新卡片。`,
};

function taskText(mention, conversation, items, reason, botChannel, created, extraNote = null) {
  const first = items[0];
  const lines = items.map((item) => itemLine(item, botChannel)).join('\n');
  const why = REASON_TEXT[reason] ? `\n\n${REASON_TEXT[reason]}` : '';
  const safeExtra = extraNote && findSecret(extraNote) ? '（补充说明疑似含凭据或密钥，未写入任务评论，请直接在 Bot 私聊查看）' : extraNote;
  const extra = safeExtra ? `\n\n${OWNER.name} 补充说明：\n${safeExtra}` : '';
  if (!created) return `${mention} 这个对话有新的事项：\n${lines}${why}${extra}`;
  return `Slack 对话 \`${conversation}\`（频道 ${first.channel}，thread ${first.thread_ts}）。由 bridge 建立，按 assistant 这份 skill 办。\n`
    + `这个对话之后的新事项、重新唤醒和回头看，都会以评论的形式出现在这里。\n\n事项：\n${lines}${why}${extra}`;
}

// 把一个对话里的几件事交给它的任务。返回是否送到；送不到时告诉 Owner，事项由调用方放回攒批。
async function deliver(store, conversation, items, reason, extraNote = null, { acknowledgeIds = null } = {}) {
  const first = items[0];
  const at = { channel: first.channel, ts: first.message_ts, thread_ts: first.thread_ts };
  const mc = multica();
  if (!mc) {
    trace('deliver_failed', at, { reason, code: 'MULTICA_CONFIG_MISSING' });
    await alertOwner('WAKE_FAILED', '叫不醒助理（MULTICA_CONFIG_MISSING）。账上的事都还在，恢复后会自动补叫。');
    return false;
  }
  const botChannel = store.getMeta('owner_bot_channel');
  try {
    let task = store.conversationTask(conversation, mc.settings.workspaceId);
    if (task) {
      try {
        const current = await mc.client.getTask(task);
        const idleDm = !conversation.includes(':') && current.updatedAt && now() - current.updatedAt > DM_TASK_IDLE_MS;
        if (current.status === 'cancelled' || idleDm) task = null;
      } catch (err) {
        if (err.code !== 'MULTICA_NOT_FOUND') throw err;
        task = null;
      }
    }
    let action = 'comment';
    if (task) {
      // 回头看只是提醒：任务上还有运行在跑或在排队时不打扰，照常排下一次。查不出来就照旧发。
      if (reason === 'lookback' && await mc.client.hasActiveRun(task).catch(() => false)) {
        trace('lookback_skipped', at, { reason, task, items: items.map((item) => item.id) });
        await syncSessions(store, items);
        return true;
      }
      // 其余的新事项、回答和重新唤醒都插进正在跑的那一轮，不排在它后面（Owner 2026-11-23）：中途来的多半是对手头这件事的修正。
      // 没有在跑的运行时命令行按普通评论发，和原来一样另起一轮。
      const sent = await mc.client.comment(task, taskText(mc.client.mention, conversation, items, reason, botChannel, false, extraNote), { steer: reason !== 'lookback' });
      if (sent.status === 'steered') action = 'steer';
    } else {
      action = 'create';
      const title = first.channel === botChannel ? `${OWNER.name} · bot 私聊 ${first.thread_ts}` : `Slack · ${first.channel} · ${first.thread_ts}`;
      task = (await mc.client.createTask(title, taskText(mc.client.mention, conversation, items, reason, botChannel, true, extraNote))).id;
      store.setConversationTask(conversation, task, mc.settings.workspaceId);
    }
    for (const item of items) store.link(item.id, task);
    trace('delivered', at, { reason, action, task, items: items.map((item) => item.id) });
    // 交给 Siri 了：bot 私聊里对应的会话显示在办（Slack 的 "Working…"）。
    await syncSessions(store, items);
    // Owner 交办的话（bot 私聊里说的、频道里 @Siri 或 @自己）以及 trustedBots 白名单内 bot 的 @提醒（如告警 bot），
    // 交给 Siri 之后由 bot 立即加 :eyes:：他据此知道已接单、助理在办（不等模型启动并执行 outcome auto）。
    // 只由 bot 加：bot 不在的频道、和同事的私聊、自 DM 里不加，也不改用 Owner 的账号，否则他本人的 :eyes: 会被当成新的交办。
    // 交不出去就不加，另有故障提醒。只管第一次交出去，已有 eyes_by、重新唤醒和回头看不重复加。
    if (!['rewake', 'lookback', 'answered', 'unanswered'].includes(reason)) {
      const trustedBots = readLedgerConfig(CONFIG_FILE).trustedBots;
      const shouldAck = (i) => (botChannel && i.channel === botChannel)
        || i.entry === 'self'
        || ((i.entry === 'mention' || i.entry === 'group') && ((i.requester && trustedBots.includes(i.requester)) || Boolean(acknowledgeIds?.has(i.id))));
      for (const item of items.filter(shouldAck)) {
        if (item.eyes_by) continue;
        const result = await owner.acknowledge(item);
        if (result.added) store.setEyes(item.id, 'bot');
        else if (!['off', 'not_in_channel', 'channel_not_found'].includes(result.reason)) console.error('[bridge] Owner channel error:', result.reason);
      }
    }
    return true;
  } catch (err) {
    const code = err.code || 'MULTICA_FAILED';
    trace('deliver_failed', at, { reason, code });
    await alertOwner('WAKE_FAILED', `叫不醒助理（${code}）。账上的事都还在，恢复后会自动补叫。`);
    return false;
  }
}

// 交接或回头看之后刷新 bot 私聊里的会话状态。没开、或这件事还没有 bot 私聊 thread 的跳过；做不成只记日志。
async function syncSessions(store, items) {
  for (const item of items) {
    const result = await owner.syncSession(store.get(item.id) || item).catch(() => ({ synced: false, reason: 'SLACK_SESSION_FAILED' }));
    if (!result.synced && !['off', 'not_needed'].includes(result.reason)) console.error('[bridge] Owner channel error:', result.reason);
  }
}

function byConversation(items) {
  const groups = new Map();
  for (const item of items) {
    if (!groups.has(item.conversation)) groups.set(item.conversation, []);
    groups.get(item.conversation).push(item);
  }
  return groups;
}

// 改规则的申请：只认 Owner 在申请下面明确回的"批准"或"拒绝"，别的话提示一句。
const APPROVE = /^(批准|同意|approve)[。.!！]?$/i;
const REJECT = /^(拒绝|不批|不批准|reject)[。.!！]?$/i;
async function handleGuardReply(reply, receipt) {
  const say = (text) => owner.tell(text, { threadTs: reply.threadTs }).catch(() => null);
  if (reply.closed) {
    trace('guard_reply', receipt, { result: 'closed' });
    return say(reply.closed === 'replaced' ? '这份申请已经被新的申请替代，看最新的那条。' : '这份申请已经处理过了。');
  }
  const decision = APPROVE.test(reply.text) ? true : REJECT.test(reply.text) ? false : null;
  if (decision === null) return say('回复"批准"生效，回复"拒绝"作废。');
  try {
    const result = await guard().decide(reply.id, decision);
    trace('guard_reply', receipt, { result: result.ok ? result.result : result.error, target: reply.target });
    if (!result.ok) return say(`没处理成（${result.error}）。`);
    return say(decision ? `已生效：${guard().label(reply.target)} 的新版本已经装上。` : '已作废，线上保持原样。');
  } catch (err) {
    trace('guard_reply', receipt, { result: err.code || 'GUARD_FAILED', target: reply.target });
    return say(`没装上（${err.code || 'GUARD_FAILED'}），申请还在，可以稍后再回一次"批准"。`);
  }
}

// Socket Mode 按钮与弹窗回调：只认 Owner 本人在 bot 私聊里的操作，状态变更只更新主楼卡片并在 thread 追加不可变记录。
async function handleInteractive(payload) {
  const userId = payload?.user?.id || null;
  const receipt = {
    channel: payload?.channel?.id || payload?.container?.channel_id || null,
    ts: payload?.message?.ts || payload?.container?.message_ts || null,
    event_id: payload?.trigger_id || null,
  };
  if (userId !== OWNER_USER_ID) {
    trace('interactive_ignored', receipt, { reason: 'not_owner', type: payload?.type || null });
    return;
  }
  const store = ledgerStore();

  // AI 起草弹窗提交：异步生成草稿并经官方 Slack MCP 写入原 thread 输入框（撞旧草稿时降级发私聊）。
  if (payload.type === 'view_submission' && payload.view?.callback_id === 'home_ai_draft_modal') {
    let meta = {};
    try { meta = JSON.parse(payload.view.private_metadata || '{}'); } catch {}
    const guidance = String(payload.view?.state?.values?.guidance_block?.guidance_input?.value || '').trim();
    if (!meta.channel || (guidance && findSecret(guidance))) return;
    trace('interactive', receipt, { action: 'home_ai_draft_submit', target: meta.targetKind, id: meta.targetId, has_guidance: Boolean(guidance) });
    homeCtrl.runAiDraft({
      targetKind: meta.targetKind || null,
      targetId: meta.targetId || null,
      channel: meta.channel,
      threadTs: meta.threadTs,
      guidance,
      replyToBotUserId: meta.replyToBotUserId || null,
    }).catch((err) => console.error('[bridge] Home AI draft error:', err?.message || 'AI_DRAFT_FAILED'));
    return;
  }

  if (payload.type === 'view_submission' && payload.view?.callback_id === 'home_quick_dispatch_modal') {
    const topic = String(payload.view?.state?.values?.topic_block?.topic_input?.value || '').trim();
    const body = String(payload.view?.state?.values?.body_block?.body_input?.value || '').trim();
    if (!body || findSecret(body) || findSecret(topic) || !store) return;
    const msgText = topic ? `**${topic}**\n${body}` : body;
    const posted = await owner.tell(`📌 **${OWNER.name} 工作台交办**：${msgText}`);
    if (!posted.sent) {
      trace('interactive', receipt, { action: 'home_quick_dispatch_submit', result: posted.reason || 'POST_FAILED' });
      return;
    }
    const conversation = `${posted.channel}:${posted.ts}`;
    const recorded = store.record({
      entry: 'self', channel: posted.channel, messageTs: posted.ts, threadTs: posted.ts,
      conversation, requester: OWNER_USER_ID,
    });
    if (recorded?.created && recorded?.item) {
      const id = recorded.item.id;
      store.enrich(id, { threadTs: posted.ts, conversation, requesterKind: 'owner' });
      const wsId = multica()?.settings?.workspaceId || null;
      const claimed = store.claimImmediate(id, newWakeId(), AGENT_NAME, { evenIfBusy: Boolean(store.conversationTask(conversation, wsId)) });
      if (claimed) await deliver(store, conversation, [store.get(id)], 'owner_bot_message');
    }
    await refreshHomeNow();
    trace('interactive', receipt, { action: 'home_quick_dispatch_submit', result: 'dispatched' });
    return;
  }

  if (payload.type === 'view_submission' && payload.view?.callback_id === 'home_settings_modal') {
    const vals = payload.view?.state?.values || {};
    const watchAllOpts = vals.watch_all_bots_block?.watch_all_bots_input?.selected_options || [];
    const saved = applyHomeSettings(CONFIG_FILE, {
      watchAllBots: watchAllOpts.some((o) => o?.value === 'watch_all_bots'),
      watchBotsRaw: vals.watch_bots_block?.watch_bots_input?.value || '',
      snoozeMinutesRaw: vals.snooze_block?.snooze_input?.value || '',
      fyiPatternsRaw: vals.fyi_block?.fyi_input?.value || '',
      aiTriageNoteRaw: vals.ai_note_block?.ai_note_input?.value || '',
      pausedChannelsRaw: vals.paused_block?.paused_input?.value || '',
      brainDirRaw: vals.brain_dir_block?.brain_dir_input?.value || '',
    });
    if (saved.ok) await refreshHomeNow();
    trace('interactive', receipt, { action: 'home_settings_submit', result: saved.ok ? 'saved' : 'invalid' });
    return;
  }

  // 拒绝半自动确认的弹窗提交：可选原因留空也能直接拒绝。
  if (payload.type === 'view_submission' && payload.view?.callback_id === 'item_reject_modal') {
    let itemId = null;
    try { itemId = JSON.parse(payload.view.private_metadata || '{}').itemId; } catch {}
    const reason = String(payload.view?.state?.values?.reason_block?.reason_input?.value || '').trim();
    if (!store || !itemId) return;
    const current = store.get(itemId);
    if (!current || !['awaiting_approval', 'awaiting_owner'].includes(current.status)) {
      if (current) await owner.refreshHead(current).catch(() => null);
      trace('interactive', receipt, { action: 'item_reject_submit', item_id: itemId, result: 'stale' });
      return;
    }
    const note = reason ? `${OWNER.name} 不执行：${reason}` : `${OWNER.name} 点击了「不执行」`;
    const stopped = store.stop(current.id, note);
    await owner.removeEyes(stopped).catch(() => null);
    await owner.refreshHead(stopped).catch(() => null);
    // 只有 Owner 实际写了原因才留一条 thread 记录；留空直接结束只原地改主楼，不刷私聊。
    if (reason) await owner.postThreadNote(stopped, `❌ **${OWNER.name} 选择不执行此方案**\n\n**原因**：${reason}`, 'reject').catch(() => null);
    await refreshHomeNow();
    trace('interactive', receipt, { action: 'item_reject_submit', item_id: stopped.id, has_reason: Boolean(reason) });
    return;
  }

  // 补充说明 / 前置条件 / 修改方案弹窗提交：
  // - mode=approve 或原状态是 awaiting_owner：带补充说明批准放行并唤醒 Siri；
  // - mode=revise（awaiting_approval 默认）：不放行，带补充说明唤醒 Siri 调整方案或做准备。
  if (payload.type === 'view_submission' && payload.view?.callback_id === 'item_revise_modal') {
    let itemId = null;
    try { itemId = JSON.parse(payload.view.private_metadata || '{}').itemId; } catch {}
    const note = String(payload.view?.state?.values?.note_block?.note_input?.value || '').trim();
    const mode = payload.view?.state?.values?.mode_block?.mode_input?.selected_option?.value || 'approve';
    if (!store || !itemId || !note) return;
    const current = store.get(itemId);
    if (!current || !['awaiting_approval', 'awaiting_owner'].includes(current.status)) {
      if (current) await owner.refreshHead(current).catch(() => null);
      trace('interactive', receipt, { action: 'item_revise_submit', item_id: itemId, result: 'stale' });
      return;
    }
    const shouldApprove = current.status === 'awaiting_owner' || mode === 'approve';
    if (shouldApprove) {
      const approved = store.approve(current.id, `${OWNER.name} 附条件放行：${note}`);
      await owner.refreshHead(approved).catch(() => null);
      await owner.postThreadNote(approved, `✅ **${OWNER.name} 补充说明并确认执行**\n\n${note}`, 'approve').catch(() => null);
      await refreshHomeNow();
      trace('interactive', receipt, { action: 'item_revise_submit', item_id: approved.id, result: 'approved' });
      await deliver(store, approved.conversation, [approved], 'owner_approved', note);
      return;
    }
    const revising = store.revise(current.id, `${OWNER.name} 补充意见：${note}`);
    await owner.refreshHead(revising).catch(() => null);
    await owner.postThreadNote(revising, `✏️ **${OWNER.name} 补充意见（处理中）**\n\n${note}`, 'feedback').catch(() => null);
    await refreshHomeNow();
    trace('interactive', receipt, { action: 'item_revise_submit', item_id: revising.id, result: 'feedback' });
    await deliver(store, revising.conversation, [revising], 'owner_feedback', note);
    return;
  }

  if (payload.type !== 'block_actions') return;
  const action = Array.isArray(payload.actions) ? payload.actions[0] : null;
  if (!action?.action_id) return;
  let actionId = action.action_id;
  // 纯外链 URL 按钮与占位态按钮（如「起草中…」）不触发后端动作。
  if (actionId.startsWith('link_') || actionId === 'home_noop') return;
  let value = String(action.selected_option?.value ?? action.value ?? '');

  // 将「更多」下拉菜单的分发值（如 delegate:12 / snooze:5）规范化为对应的常规 actionId 与 value。
  if (actionId === 'item_more' && value.includes(':')) {
    const [sub, id] = value.split(':');
    actionId = `item_${sub}`;
    value = id;
  } else if (actionId === 'watch_more' && value.includes(':')) {
    const [sub, id] = value.split(':');
    actionId = `watch_${sub}`;
    value = id;
  }

  // App Home 页操作按钮：仅主人可用（已通过上方 not_owner 校验）。
  if (actionId === 'home_refresh') {
    await homeCtrl.syncFallback().catch(() => null);
    await refreshHomeNow();
    trace('interactive', receipt, { action: 'home_refresh', result: 'refreshed' });
    return;
  }
  if (actionId === 'home_ai_triage') {
    trace('interactive', receipt, { action: 'home_ai_triage', result: 'started' });
    homeCtrl.runAiTriage().catch((err) => console.error('[bridge] Home AI triage error:', err?.message || 'TRIAGE_FAILED'));
    return;
  }
  if (actionId === 'home_filter_select' || actionId.startsWith('home_filter_')) {
    const mode = homeCtrl.setFilter(value);
    await refreshHomeNow();
    trace('interactive', receipt, { action: actionId, filter: mode });
    return;
  }
  if (actionId === 'home_quick_dispatch') {
    const opened = await homeCtrl.openQuickDispatchModal(payload.trigger_id);
    trace('interactive', receipt, { action: actionId, result: opened.ok ? 'modal_opened' : opened.error });
    return;
  }
  if (actionId === 'home_open_settings') {
    const opened = await homeCtrl.openSettingsModal(payload.trigger_id);
    trace('interactive', receipt, { action: actionId, result: opened.ok ? 'modal_opened' : opened.error });
    return;
  }
  if (actionId.startsWith('watch_')) {
    const wStore = watchStore();
    if (!wStore) return;
    const watch = wStore.get(value);
    if (!watch || watch.user_id !== OWNER_USER_ID) {
      await refreshHomeNow();
      trace('interactive', receipt, { action: actionId, watch_id: value, result: 'not_found' });
      return;
    }
    const homeCfg = readHomeConfig(CONFIG_FILE);
    if (actionId === 'watch_ai_draft') {
      trace('interactive', receipt, { action: actionId, watch_id: watch.id, result: 'started' });
      homeCtrl.runAiDraft({
        targetKind: 'watch', targetId: watch.id, channel: watch.channel, threadTs: watch.thread_ts,
        replyToBotUserId: watch.latest_is_bot ? watch.latest_user : null,
      }).catch((err) => console.error('[bridge] Watch AI draft error:', err?.message || 'AI_DRAFT_FAILED'));
      return;
    }
    if (actionId === 'watch_ai_draft_guided') {
      const opened = await homeCtrl.openAiDraftModal(payload.trigger_id, {
        targetKind: 'watch', targetId: watch.id, channel: watch.channel, threadTs: watch.thread_ts,
        title: watch.title ? `起草 ${watch.title}` : 'AI 起草回复',
        replyToBotUserId: watch.latest_is_bot ? watch.latest_user : null,
      });
      trace('interactive', receipt, { action: actionId, watch_id: watch.id, result: opened.ok ? 'modal_opened' : opened.error });
      return;
    }
    if (actionId === 'watch_resolve') {
      const updated = wStore.resolve(watch.id);
      await refreshHomeNow();
      trace('interactive', receipt, { action: actionId, watch_id: watch.id, status: updated?.status || null });
      return;
    }
    if (actionId === 'watch_archive') {
      wStore.archive(watch.id);
      await refreshHomeNow();
      trace('interactive', receipt, { action: actionId, watch_id: watch.id, status: 'archived' });
      return;
    }
    if (actionId === 'watch_ignore') {
      wStore.ignoreAsFyi(watch.id);
      await refreshHomeNow();
      trace('interactive', receipt, { action: actionId, watch_id: watch.id, status: 'fyi' });
      return;
    }
    if (actionId === 'watch_promote') {
      wStore.promoteToAction(watch.id);
      await refreshHomeNow();
      trace('interactive', receipt, { action: actionId, watch_id: watch.id, status: 'needs_reply' });
      return;
    }
    if (actionId === 'watch_snooze') {
      wStore.snooze(watch.id, now() + homeCfg.snoozeMinutes * 60000);
      await refreshHomeNow();
      trace('interactive', receipt, { action: actionId, watch_id: watch.id, status: 'snoozed' });
      return;
    }
    if (actionId === 'watch_unsnooze') {
      wStore.unsnooze(watch.id);
      await refreshHomeNow();
      trace('interactive', receipt, { action: actionId, watch_id: watch.id, status: 'needs_reply' });
      return;
    }
    if (actionId === 'watch_delegate') {
      if (!store) return;
      const isDm = watch.channel.startsWith('D');
      const conversation = isDm && watch.thread_ts === watch.latest_ts ? watch.channel : `${watch.channel}:${watch.thread_ts}`;
      const recorded = store.record({
        entry: 'eyes',
        channel: watch.channel,
        messageTs: watch.latest_ts,
        threadTs: watch.thread_ts,
        conversation,
        requester: watch.latest_user || null,
      });
      if (recorded?.created && recorded?.item) {
        const id = recorded.item.id;
        const kind = await requesterKind(watch.latest_user, watch.latest_is_bot ? watch.latest_user : null);
        store.enrich(id, { threadTs: watch.thread_ts, conversation, requesterKind: kind, requesterTitle: requesterTitles.get(watch.latest_user) });
        const wsId = multica()?.settings?.workspaceId || null;
        const claimed = store.claimImmediate(id, newWakeId(), AGENT_NAME, { evenIfBusy: Boolean(store.conversationTask(conversation, wsId)) });
        if (claimed) await deliver(store, conversation, [store.get(id)], isDm ? 'owner_eyes_dm' : 'owner_eyes');
      }
      if (!watch.pinned) wStore.archive(watch.id);
      await refreshHomeNow();
      trace('interactive', receipt, { action: actionId, watch_id: watch.id, result: 'delegated' });
      return;
    }
  }

  // 受保护规则修改申请的按钮：复用 guard().decide，和在 thread 里回复"批准"/"拒绝"一致。
  if (actionId === 'guard_approve' || actionId === 'guard_reject') {
    const approved = actionId === 'guard_approve';
    const req = guard().requestOf(value);
    const threadTs = payload.message?.ts || payload.container?.message_ts || req?.noticeTs || null;
    const say = (text) => (threadTs ? owner.tell(text, { threadTs }).catch(() => null) : null);
    if (!req) {
      trace('interactive', receipt, { action: actionId, request: value, result: 'closed' });
      await say('这份申请已经处理过或被替代了。');
      return;
    }
    try {
      const result = await guard().decide(req.id, approved);
      trace('interactive', receipt, { action: actionId, request: req.id, target: req.target, result: result.ok ? result.result : result.error });
      if (!result.ok) { await say(`没处理成（${result.error}）。`); return; }
      await say(approved ? `✅ ${OWNER.name} 点击了「批准」，${guard().label(req.target)} 的新版本已经装上。` : `❌ ${OWNER.name} 点击了「拒绝」，已作废，线上保持原样。`);
    } catch (err) {
      trace('interactive', receipt, { action: actionId, request: req.id, target: req.target, result: err.code || 'GUARD_FAILED' });
      await say(`没装上（${err.code || 'GUARD_FAILED'}），申请还在，可以稍后再试。`);
    }
    return;
  }

  if (!store) return;
  const item = store.get(value);
  if (!item) {
    trace('interactive', receipt, { action: actionId, item_id: value, result: 'not_found' });
    return;
  }

  if (actionId === 'item_approve' || actionId === 'item_delegate') {
    const expected = actionId === 'item_approve' ? 'awaiting_approval' : 'awaiting_owner';
    if (item.status !== expected) {
      await owner.refreshHead(item).catch(() => null);
      trace('interactive', receipt, { action: actionId, item_id: item.id, result: 'stale' });
      return;
    }
    const label = actionId === 'item_approve' ? '按方案执行' : `让 ${OWNER.assistantName || '助理'} 办`;
    const approved = store.approve(item.id, `${OWNER.name} 点击了「${label}」`);
    await owner.refreshHead(approved).catch(() => null);
    await refreshHomeNow();
    trace('interactive', receipt, { action: actionId, item_id: approved.id, result: 'approved' });
    await deliver(store, approved.conversation, [approved], 'owner_approved');
    return;
  }

  if (actionId === 'item_takeover') {
    if (item.status !== 'awaiting_approval') {
      await owner.refreshHead(item).catch(() => null);
      trace('interactive', receipt, { action: actionId, item_id: item.id, result: 'stale' });
      return;
    }
    const handed = store.takeoverByOwner(item.id, `${OWNER.name} 转为亲自手动处理`);
    await owner.refreshHead(handed).catch(() => null);
    await refreshHomeNow();
    trace('interactive', receipt, { action: actionId, item_id: handed.id, result: 'manual' });
    return;
  }

  if (actionId === 'item_ai_draft') {
    if (!['awaiting_owner', 'awaiting_approval'].includes(item.status)) {
      await refreshHomeNow();
      trace('interactive', receipt, { action: actionId, item_id: item.id, result: 'stale' });
      return;
    }
    trace('interactive', receipt, { action: actionId, item_id: item.id, result: 'started' });
    homeCtrl.runAiDraft({
      targetKind: 'item', targetId: item.id, channel: item.channel, threadTs: item.thread_ts,
      replyToBotUserId: item.requester_kind === 'bot' ? item.requester : null,
    }).catch((err) => console.error('[bridge] Item AI draft error:', err?.message || 'AI_DRAFT_FAILED'));
    return;
  }

  if (actionId === 'item_ai_draft_guided') {
    if (!['awaiting_owner', 'awaiting_approval'].includes(item.status)) {
      await refreshHomeNow();
      trace('interactive', receipt, { action: actionId, item_id: item.id, result: 'stale' });
      return;
    }
    const opened = await homeCtrl.openAiDraftModal(payload.trigger_id, {
      targetKind: 'item', targetId: item.id, channel: item.channel, threadTs: item.thread_ts,
      title: item.topic ? `起草 ${item.topic}` : `起草 #${item.id}`,
      replyToBotUserId: item.requester_kind === 'bot' ? item.requester : null,
    });
    trace('interactive', receipt, { action: actionId, item_id: item.id, result: opened.ok ? 'modal_opened' : opened.error });
    return;
  }

  if (actionId === 'item_revise') {
    if (!['awaiting_approval', 'awaiting_owner'].includes(item.status)) {
      await owner.refreshHead(item).catch(() => null);
      trace('interactive', receipt, { action: actionId, item_id: item.id, result: 'stale' });
      return;
    }
    const opened = await owner.openReviseModal(payload.trigger_id, item);
    trace('interactive', receipt, { action: actionId, item_id: item.id, result: opened.ok ? 'modal_opened' : opened.error });
    if (!opened.ok) {
      await owner.postThreadNote(item, '弹窗打开失败，请再点一次，或直接在本 thread 回复你的补充意见。', 'note').catch(() => null);
    }
    return;
  }

  if (actionId === 'item_reject') {
    if (item.status !== 'awaiting_approval') {
      await owner.refreshHead(item).catch(() => null);
      trace('interactive', receipt, { action: actionId, item_id: item.id, result: 'stale' });
      return;
    }
    const opened = await owner.openRejectModal(payload.trigger_id, item);
    trace('interactive', receipt, { action: actionId, item_id: item.id, result: opened.ok ? 'modal_opened' : opened.error });
    if (!opened.ok) {
      await owner.postThreadNote(item, '弹窗打开失败，请再点一次「不执行」，或直接在本 thread 回复原因。', 'note').catch(() => null);
    }
    return;
  }

  if (actionId === 'item_resolve') {
    if (!['awaiting_owner', 'awaiting_approval'].includes(item.status)) {
      await owner.refreshHead(item).catch(() => null);
      trace('interactive', receipt, { action: actionId, item_id: item.id, result: 'stale' });
      return;
    }
    const resolved = store.resolveVerified(item.id, `${OWNER.name} 已处理完成`);
    await owner.removeEyes(resolved).catch(() => null);
    await owner.refreshHead(resolved).catch(() => null);
    await refreshHomeNow();
    trace('interactive', receipt, { action: actionId, item_id: resolved.id, result: 'resolved' });
    return;
  }

  if (actionId === 'item_stop') {
    if (!['awaiting_owner', 'awaiting_approval'].includes(item.status)) {
      await owner.refreshHead(item).catch(() => null);
      trace('interactive', receipt, { action: actionId, item_id: item.id, result: 'stale' });
      return;
    }
    const stopped = store.stop(item.id, `${OWNER.name} 标记不用处理`);
    await owner.removeEyes(stopped).catch(() => null);
    await owner.refreshHead(stopped).catch(() => null);
    await refreshHomeNow();
    trace('interactive', receipt, { action: actionId, item_id: stopped.id, result: 'stopped' });
    return;
  }

  if (actionId === 'item_mute') {
    if (!['awaiting_owner', 'awaiting_approval'].includes(item.status)) {
      await owner.refreshHead(item).catch(() => null);
      trace('interactive', receipt, { action: actionId, item_id: item.id, result: 'stale' });
      return;
    }
    const muted = store.muteReminder(item.id);
    await owner.refreshHead(muted).catch(() => null);
    await refreshHomeNow();
    trace('interactive', receipt, { action: actionId, item_id: muted.id, result: 'muted' });
  }
}

async function processPending(state, payload, receipt) {
  const { pending, recorded, answer } = state;
  const ev = payload.event || {};
  // 轨道 2 活 Thread 追踪独立处理，不阻断也不改变轨道 1 账本与助理路由。
  await processHomeEvent(ev, receipt).catch((err) => console.error('[bridge] Home event error:', err?.message || 'HOME_EVENT_FAILED'));
  if (state.guardReply) return handleGuardReply(state.guardReply, receipt);
  if (state.resolved?.length) {
    await settleResolved(state.resolved, receipt);
    homeCtrl.scheduleRefresh();
  }
  if (state.mutedByOwner?.length) {
    for (const item of state.mutedByOwner) await owner.refreshHead(item).catch(() => null);
  }
  // 请求方回答了，这条消息本身又不是新的一件事：把那几件事交回给助理接着办。是新的一件事时，随它一起叫醒助理。
  if (!pending && answer) {
    const store = ledgerStore();
    trace('answered', receipt, { items: answer.ids });
    if (store) await deliver(store, answer.conversation, answer.ids.map((id) => store.get(id)), 'answered');
    return;
  }
  if (!pending) {
    if (state.reason === 'not_owner_bot_dm') await declineOther(ev);
    else if (otherMentionsSiri(ev)) await declineSiriMention(ev, receipt);
    const settled = state.reason ? 0 : settleOwnerReply(ev);
    trace('filtered', receipt, { reason: state.reason || 'not_pending', ...(settled ? { settled } : {}) });
    return;
  }
  if (recorded && !recorded.created) {
    trace('duplicate', receipt, { item_id: recorded.item.id });
    return;
  }

  let threadTs = pending.threadTs;
  let conversation = pending.conversation;
  if (pending.entry === 'eyes') {
    threadTs = await threadRootOf(pending.channel, pending.messageTs);
    conversation = pending.dm && threadTs === pending.messageTs ? pending.channel : `${pending.channel}:${threadTs}`;
  }
  const triggerReason = pending.botDm ? 'owner_bot_message'
    : { mention: 'direct_mention', group: 'group_mention', self: 'owner_self_mention', dm: 'dm', eyes: pending.dm ? 'owner_eyes_dm' : 'owner_eyes' }[pending.entry];

  // 账本坏了：不知道这个对话交给了哪条任务，也就没法交给助理。直接告诉 Owner 是哪条消息。
  if (!recorded) {
    trace('matched', { ...receipt, thread_ts: threadTs }, { trigger_reason: triggerReason, ledger: 'unavailable' });
    await alertOwner(`LEDGER_MISSED:${pending.channel}:${pending.messageTs}`,
      `账本不可用，有一条待处理消息没有入账，也没有交给助理：频道 ${pending.channel}，消息 ts ${pending.messageTs}。需要你看一下。`);
    return;
  }

  // 可触发名单里的 bot 按成员处理；未在名单里的 bot 发出的 @Owner / @用户组 直接撤回入账、不唤醒助理，避免和原频道双重提醒。
  // 只改认作 bot 的，Owner 自己的账号经应用发出的仍不给 owner；Owner 主动加 :eyes: 或 @自己 不受此限。
  const trustedBots = readLedgerConfig(CONFIG_FILE).trustedBots;
  const rawKind = await requesterKind(pending.requester, pending.botId);
  const trusted = pending.requester !== OWNER_USER_ID && [pending.requester, pending.botId].some((id) => id && trustedBots.includes(id));
  const store = ledgerStore();
  const id = recorded.item.id;
  if (rawKind === 'bot' && !trusted && (pending.entry === 'mention' || pending.entry === 'group')) {
    try { store.drop(id); } catch { ledgerError('LEDGER_WRITE_FAILED'); }
    trace('filtered', receipt, { reason: 'untrusted_bot_mention' });
    return;
  }
  const kind = rawKind === 'bot' && trusted ? 'member' : rawKind;
  let claimed = false;
  try {
    store.enrich(id, { threadTs, conversation, requesterKind: kind, requesterTitle: requesterTitles.get(pending.requester) });
  } catch {
    ledgerError('LEDGER_WRITE_FAILED');
  }
  try {
    // DM 一律攒批。@、eyes 与 Owner 交办的事：对话已经有任务就直接评论过去（任务正在跑也没关系，Multica 会排在这一轮之后）；
    // 还没有任务时，对话空闲就立即建任务，正在建（另一件事刚唤醒）就攒批，免得一个对话建出两条任务。
    const wsId = multica()?.settings?.workspaceId || null;
    if (pending.entry !== 'dm') claimed = store.claimImmediate(id, newWakeId(), AGENT_NAME, { evenIfBusy: Boolean(store.conversationTask(conversation, wsId)) });
    else store.queueForBatch(id);
  } catch {
    ledgerError('LEDGER_WRITE_FAILED');
  }
  if (!claimed) {
    trace('queued', { ...receipt, thread_ts: threadTs }, { item_id: id, entry: pending.entry });
    return;
  }
  trace('matched', { ...receipt, thread_ts: threadTs }, { trigger_reason: triggerReason, item_id: id });
  const acknowledgeIds = trusted && (pending.entry === 'mention' || pending.entry === 'group') ? new Set([id]) : null;
  if (!(await deliver(store, conversation, [store.get(id)], triggerReason, null, { acknowledgeIds }))) {
    try { store.releaseWake([id]); } catch { ledgerError('LEDGER_WRITE_FAILED'); }
  }
  homeCtrl.scheduleRefresh();
}

// 攒批：按固定间隔看一次，有攒着的事就按对话交给各自的任务，没有就什么都不做。
async function scanBatch(store, config) {
  const last = Number(store.getMeta('batch_checked_at')) || 0;
  if (now() - last < config.batchMinutes * 60000) return;
  store.setMeta('batch_checked_at', now());
  const items = store.dueBatch(now() - STALE_UNWOKEN_MS);
  for (const [conversation, group] of byConversation(items)) {
    const ids = group.map((item) => item.id);
    store.markWoken(ids, newWakeId(), AGENT_NAME);
    if (!(await deliver(store, conversation, ids.map((id) => store.get(id)), 'batch'))) store.releaseWake(ids);
  }
}

// 重新唤醒：唤醒后一直没有结局的事，再叫一次；之后仍没有结局的，到点提醒 Owner。
async function scanRewake(store, config) {
  if (!config.rewakeMinutes) return;
  const items = store.dueRewake(now() - config.rewakeMinutes * 60000);
  for (const [conversation, group] of byConversation(items)) {
    if (await deliver(store, conversation, group, 'rewake')) {
      store.markRewoken(group.map((item) => item.id), addWorkMinutes(now(), config.remindAfterMinutes, config.workHours));
    }
  }
}

// 回头看：处理中的事到点还没结，叫 Siri 去查，并按斐波那契间隔排下一次。
async function scanLookback(store) {
  for (const [conversation, group] of byConversation(store.dueLookback())) {
    // 在等请求方回答的事到点没回答，用另一种说法叫助理。
    for (const [reason, items] of [['lookback', group.filter((i) => i.status === 'in_progress')], ['unanswered', group.filter((i) => i.status === 'awaiting_requester')]]) {
      if (items.length && await deliver(store, conversation, items, reason)) for (const item of items) store.rearmLookback(item.id);
    }
  }
}

// 按配置结掉的兜底：事件到不了的时候（bridge 离线时 thread 里来的消息、刚装上时已经挂着的事），读一次 thread 再判断。
// 不每分钟都问 Slack：每件事在每个 bridge 进程里读一次，之后只在要提醒它、当天要发简报之前再各读一次。
// 一个 thread 一次 conversations.replies，最多看 200 条。
const resolveReads = new Set();
async function threadMessages(channel, ts, oldest = null) {
  const oldestParam = oldest ? `&oldest=${encodeURIComponent(oldest)}&inclusive=true` : '';
  const url = `https://slack.com/api/conversations.replies?channel=${encodeURIComponent(channel)}&ts=${encodeURIComponent(ts)}&limit=200${oldestParam}`;
  try {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${SLACK_USER_TOKEN}` } });
    const body = await res.json();
    return body.ok && Array.isArray(body.messages) ? body.messages : null;
  } catch {
    return null;
  }
}
async function scanAutoResolve(store, config) {
  if (!config.autoResolve.length || !SLACK_USER_TOKEN) return;
  const briefDate = owner.enabled() ? briefDueDate(now(), config, store.getMeta('brief_date')) : null;
  const remindIds = new Set(owner.enabled() ? store.dueReminders().map((item) => item.id) : []);
  const reads = (item) => [String(item.id), remindIds.has(item.id) && `${item.id}:remind`, briefDate && `${item.id}:brief:${briefDate}`]
    .filter((key) => key && !resolveReads.has(key));
  // 只看 thread：不在 thread 里的私聊没有"thread 里的回复"。
  const items = store.awaitingOwner().filter((item) => item.conversation === `${item.channel}:${item.thread_ts}` && reads(item).length);
  for (const [conversation, group] of byConversation(items)) {
    for (const item of group) for (const key of reads(item)) resolveReads.add(key);
    const { channel, thread_ts: threadTs } = group[0];
    const isSelfDm = SELF_DM_CHANNELS.has(channel);
    const fromTs = isSelfDm ? String(store.selfHandoverStart(conversation) ?? group[0].message_ts) : null;
    const rawMessages = await threadMessages(channel, threadTs, fromTs);
    if (!rawMessages) {
      console.error('[bridge] Auto-resolve error:', 'SLACK_REPLIES_FAILED');
      continue;
    }
    const messages = isSelfDm ? rawMessages.filter((m) => Number(m.ts) >= Number(fromTs)) : rawMessages;
    let open = group;
    for (const msg of messages) {
      const resolved = resolveWith(store, open, msg, config.autoResolve);
      if (!resolved.length) continue;
      open = open.filter((item) => !resolved.some((r) => r.id === item.id));
      await settleResolved(resolved, { channel, ts: msg.ts, thread_ts: threadTs });
    }
  }
}

// 提醒：等 Owner 处理或确认的事，每件只提醒一次，由 bridge 经 bot 私聊直接告诉 Owner。bot 通道没开时提醒留着，打开后再发。
async function scanReminders(store) {
  if (!owner.enabled()) return;
  for (const item of store.dueReminders()) {
    const result = await owner.notifyItem(item, 'remind');
    if (result.sent) store.markReminded([item.id]);
    else console.error('[bridge] Owner channel error:', result.reason);
  }
}

// 每日简报：由 bridge 按账本经 bot 私聊直接发给 Owner。bot 通道没开时不发。
async function scanBrief(store, config) {
  if (!owner.enabled()) return;
  const date = briefDueDate(now(), config, store.getMeta('brief_date'));
  if (!date) return;
  const since = Number(store.getMeta('brief_at')) || now() - 24 * 3600000;
  const result = await owner.postBrief(date, store.brief(since, now() + 1));
  if (!result.sent) return console.error('[bridge] Owner channel error:', result.reason);
  store.setMeta('brief_date', date);
  store.setMeta('brief_at', now());
}

// 改规则的守护：config.json 的 guard 段列出受保护的对象（见 guard.mjs）。每次用到时按当前配置建。
function guard() {
  const config = readConfig();
  return createGuard({ baseDir, config, settings: readMulticaConfig(config), runCli, owner, now });
}

// 巡检：每小时把线上的 skill、指令、定时任务描述和上次同步的对一遍。被直接改过的恢复并告诉 Owner。
const GUARD_CHECK_MS = 60 * 60000;
async function scanGuard(store) {
  const g = guard();
  if (!g.targets.length) return;
  if (now() - (Number(store.getMeta('guard_checked_at')) || 0) < GUARD_CHECK_MS) return;
  store.setMeta('guard_checked_at', now());
  for (const r of await g.check()) {
    if (r.result === 'restored') {
      await alertOwner(`GUARD_DRIFT:${r.target}:${now()}`,
        `线上的${r.label}被直接改过，没有走同步${r.guardTouched ? '，受保护的部分也变了' : ''}。已经恢复成上次同步的版本${r.commit ? `（commit ${r.commit.slice(0, 7)}）` : ''}；被改的那份存在本机运行目录的 guard-drift/ 里。`);
    } else if (r.result === 'restore_failed') {
      await alertOwner(`GUARD_RESTORE_FAILED:${r.target}`,
        `线上的${r.label}被直接改过${r.guardTouched ? '，受保护的部分也变了' : ''}，恢复没成功（${r.error}）。需要你看一下。`);
    } else if (r.result === 'unreadable') {
      console.error('[bridge] Guard check error:', r.target, r.error);
    }
  }
}

// 例行任务的到点检查：config.json 的 routines 列出定时任务、哪几天跑、几点前该做完。
// 支持两种来源：Multica autopilot（autopilotId）或本机运行状态文件（statusFile，如 Brain Daily 的 last-run.json）。
// 到点时看今天有没有运行、做完没有；没做完就告诉 Owner。每个任务每天只查一次（查不到 Multica 时下次再查）。
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function readRoutines() {
  const raw = readConfig().routines;
  return (Array.isArray(raw) ? raw : []).filter((r) => r && typeof r.name === 'string'
    && (UUID_RE.test(r.autopilotId || '') || (typeof r.statusFile === 'string' && r.statusFile.trim()))
    && /^\d{2}:\d{2}$/.test(r.dueBy || '') && Array.isArray(r.days));
}
async function scanRoutines(store, config) {
  const routines = readRoutines();
  if (!routines.length) return;
  const mc = multica();
  const today = localParts(now(), config.workHours.timezone);
  for (const routine of routines) {
    const [h, m] = routine.dueBy.split(':').map(Number);
    const routineKey = routine.autopilotId || routine.statusFile;
    const key = `routine_checked:${routineKey}`;
    if (!routine.days.includes(today.weekday) || today.minutes < h * 60 + m || store.getMeta(key) === today.date) continue;
    let problem = null;
    if (routine.statusFile) {
      let data = null;
      try {
        data = JSON.parse(fs.readFileSync(routine.statusFile, 'utf8'));
      } catch (err) {
        if (err.code !== 'ENOENT') problem = '今天的状态文件读不出来';
      }
      if (!problem) {
        if (!data || data.date !== today.date) problem = '今天没有运行';
        else if (!data.finishedAt) problem = `到 ${routine.dueBy} 还没跑完`;
        else if (data.exitCode !== 0) problem = `今天运行失败（exit ${data.exitCode}）`;
        else if (data.reportWritten === false) problem = '今天跑完了但没写出报告';
      }
    } else {
      if (!mc) continue;
      try {
        const runs = (await mc.client.autopilotRuns(routine.autopilotId))
          .filter((r) => r.triggered_at && localParts(Date.parse(r.triggered_at), config.workHours.timezone).date === today.date)
          .sort((a, b) => Date.parse(b.triggered_at) - Date.parse(a.triggered_at));
        if (!runs.length) problem = '今天没有运行';
        else if (!runs[0].issue_id) problem = `今天的运行没建出任务（${runs[0].status}${runs[0].failure_reason ? `：${runs[0].failure_reason}` : ''}）`;
        else {
          const task = await mc.client.getTask(runs[0].issue_id);
          if (task.status !== 'done') problem = `到 ${routine.dueBy} 还没做完（任务状态 ${task.status}）`;
        }
      } catch (err) {
        await alertOwner(`ROUTINE_UNREADABLE:${routineKey}`, `查不到例行任务「${routine.name}」今天的运行情况（${err.code || 'MULTICA_FAILED'}），稍后再查。`);
        continue;
      }
    }
    store.setMeta(key, today.date);
    if (problem) await alertOwner(`ROUTINE:${routineKey}:${today.date}`, `例行任务「${routine.name}」${problem}。`);
  }
}

let scanning = false;
async function scanLedger() {
  if (scanning) return;
  scanning = true;
  try {
    const config = readLedgerConfig(CONFIG_FILE);
    const store = ledgerStore();
    if (!store) return;
    // 先认出 bot 私聊，Owner 在里面说的话才会入账。
    // bot 私聊认不出来（例如 Slack 暂时连不上）不影响后面的定时器，下一分钟再试。
    if (owner.enabled()) await owner.channel().catch(() => null);
    await scanBatch(store, config);
    await scanRewake(store, config);
    await scanLookback(store);
    // 先按配置结掉已经有结果的事，再提醒、发简报。出错不算账本故障，只记日志。
    await scanAutoResolve(store, config).catch(() => console.error('[bridge] Auto-resolve error:', 'AUTO_RESOLVE_FAILED'));
    await scanReminders(store);
    await scanBrief(store, config);
    // 这两项出错不算账本故障，各自记日志，不影响下一分钟的检查。
    await scanRoutines(store, config).catch(() => console.error('[bridge] Routine check error:', 'ROUTINE_SCAN_FAILED'));
    await scanGuard(store).catch(() => console.error('[bridge] Guard check error:', 'GUARD_SCAN_FAILED'));
    await homeCtrl.scanTick().catch(() => console.error('[bridge] Home scan error:', 'HOME_SCAN_FAILED'));
  } catch {
    ledgerError('LEDGER_SCAN_FAILED');
  } finally {
    scanning = false;
  }
}

// 对工作台 Modal 提交做同步输入/密钥校验，出错时通过 Socket Mode ACK 直接把错误回显在弹窗对应输入框下。
function validateHomeModalSubmission(payload) {
  if (payload?.type !== 'view_submission' || payload?.user?.id !== OWNER_USER_ID) return null;
  const cb = payload.view?.callback_id;
  const vals = payload.view?.state?.values || {};
  if (cb === 'home_ai_draft_modal') {
    const guidance = String(vals.guidance_block?.guidance_input?.value || '').trim();
    if (guidance && findSecret(guidance)) return { guidance_block: '内容疑似包含密钥或凭据，已阻止生成' };
  }
  if (cb === 'home_quick_dispatch_modal') {
    const topic = String(vals.topic_block?.topic_input?.value || '').trim();
    const body = String(vals.body_block?.body_input?.value || '').trim();
    if (!body) return { body_block: '交办内容不能为空' };
    if (findSecret(topic)) return { topic_block: '主题疑似包含密钥或凭据，已阻止交办' };
    if (findSecret(body)) return { body_block: '内容疑似包含密钥或凭据，已阻止交办' };
  }
  if (cb === 'home_settings_modal') {
    const watchAllOpts = vals.watch_all_bots_block?.watch_all_bots_input?.selected_options || [];
    const checked = validateHomeSettingsInput({
      watchAllBots: watchAllOpts.some((o) => o?.value === 'watch_all_bots'),
      watchBotsRaw: vals.watch_bots_block?.watch_bots_input?.value || '',
      snoozeMinutesRaw: vals.snooze_block?.snooze_input?.value || '',
      fyiPatternsRaw: vals.fyi_block?.fyi_input?.value || '',
      aiTriageNoteRaw: vals.ai_note_block?.ai_note_input?.value || '',
      pausedChannelsRaw: vals.paused_block?.paused_input?.value || '',
      brainDirRaw: vals.brain_dir_block?.brain_dir_input?.value || '',
    });
    return checked.ok ? null : checked.errors;
  }
  return null;
}

async function handleSocketMessage(raw, ws) {
  let data;
  try {
    const str = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
    data = JSON.parse(str);
  } catch {
    return;
  }

  // 先入账，再向 Slack 确认；若 SQLite 持久化失败则不 ACK，保留 Slack 重投机会。
  const isHomeOpened = data.type === 'events_api' && data.payload?.event?.type === 'app_home_opened';
  const ledgerState = data.type === 'events_api' && data.payload && !isHomeOpened ? recordPending(data.payload.event || {}, data.payload) : null;
  const modalErrors = data.type === 'interactive' && data.payload ? validateHomeModalSubmission(data.payload) : null;

  if (data.envelope_id && !ledgerState?.writeFailed) {
    try {
      const ack = modalErrors
        ? { envelope_id: data.envelope_id, payload: { response_action: 'errors', errors: modalErrors } }
        : { envelope_id: data.envelope_id };
      ws.send(JSON.stringify(ack));
    } catch {}
  }

  if (modalErrors) return;

  if (isHomeOpened) {
    return homeCtrl.handleAppHomeOpened(data.payload.event).catch((err) => console.error('[bridge] Home open error:', err?.message || 'HOME_OPEN_FAILED'));
  }

  if (data.type === 'hello') {
    console.log('[bridge] Connected to Slack Socket Mode!', data.connection_info || {});
    return;
  }

  if (data.type === 'disconnect') {
    console.log('[bridge] Slack requested disconnect/refresh:', data.reason);
    try { ws.close(); } catch {}
    return;
  }

  if (data.type === 'interactive' && data.payload) {
    return handleInteractive(data.payload).catch((err) => console.error('[bridge] Interactive error:', err?.code || 'INTERACTIVE_FAILED'));
  }

  if (ledgerState) {
    const receipt = { ...(data.payload.event || {}), event_id: data.payload.event_id || data.envelope_id };
    trace('received', receipt);
    return processPending(ledgerState, data.payload, receipt);
  }
}

let reconnecting = false;
let activeWs = null;
let heartbeatTimer = null;

function clearHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

async function connectLoop() {
  // 没有 Multica 的设置就没法交给助理，不连 Slack，免得收下消息却办不了。
  if (!multica()) {
    console.error('[bridge] Multica settings missing:', 'MULTICA_CONFIG_MISSING');
    return { ok: false };
  }
  if (reconnecting) return;
  reconnecting = true;
  clearHeartbeat();
  try {
    const resp = await fetch('https://slack.com/api/apps.connections.open', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${SLACK_APP_TOKEN}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
    });
    const json = await resp.json();
    if (!json.ok || !json.url) {
      console.error('[bridge] Failed to open Socket Mode URL:', 'SLACK_OPEN_FAILED');
      setTimeout(() => { reconnecting = false; connectLoop(); }, 5000);
      return;
    }

    const ws = new WebSocket(json.url);
    activeWs = ws;
    let lastActivity = Date.now();
    let lastTick = Date.now();

    ws.addEventListener('open', () => {
      reconnecting = false;
      lastActivity = Date.now();
      lastTick = Date.now();
      console.log('[bridge] WebSocket open.');
      heartbeatTimer = setInterval(() => {
        const now = Date.now();
        // Detect sleep/wake time jump (>45s gap on a 20s interval) or prolonged silence (>120s)
        if (now - lastTick > 45000 || now - lastActivity > 300000) {
          console.log('[bridge] Sleep/wake or stale connection detected, forcing reconnect...');
          if (now - lastTick > 45000 && feishuMeetingWatcher) {
            feishuMeetingWatcher.pollOnce({ seedIfFresh: false }).catch(() => {});
          }
          clearHeartbeat();
          try { ws.close(); } catch {}
          return;
        }
        lastTick = now;
      }, 20000);
    });

    ws.addEventListener('message', (event) => {
      lastActivity = Date.now();
      handleSocketMessage(event.data, ws);
    });

    ws.addEventListener('close', (event) => {
      console.log(`[bridge] WebSocket closed (${event.code}), reconnecting in 2s...`);
      clearHeartbeat();
      reconnecting = false;
      setTimeout(connectLoop, 2000);
    });

    ws.addEventListener('error', (err) => {
      console.error('[bridge] WebSocket error:', 'SLACK_SOCKET_FAILED');
      clearHeartbeat();
      try { ws.close(); } catch {}
    });
  } catch (err) {
    console.error('[bridge] Connection error:', 'SLACK_CONNECTION_FAILED');
    clearHeartbeat();
    reconnecting = false;
    setTimeout(connectLoop, 5000);
  }
}

let feishuMeetingWatcher = null;

return {
  handleSocketMessage,
  scanLedger,
  start: async () => {
    const result = await connectLoop();
    if (result?.ok === false) return 1;
    // bot 通道打开时先认出 bot 私聊，不等第一次定时检查。
    if (owner.enabled() && ledgerStore()) owner.channel().catch(() => null);
    // 可选：启用飞书会议自动总结触发器（实时事件 + 定时轮询兜底）。
    const cfg = readConfig();
    const feishuSettings = readFeishuMeetingConfig(cfg, baseDir);
    const multicaCtx = multica();
    if (feishuSettings && multicaCtx) {
      const effectiveMultica = {
        ...multicaCtx.settings,
        agentId: feishuSettings.agentId || multicaCtx.settings.agentId,
        agentName: feishuSettings.agentName || multicaCtx.settings.agentName,
      };
      feishuMeetingWatcher = createFeishuMeetingWatcher({
        settings: feishuSettings,
        multica: createMultica(effectiveMultica, runCli),
        runCli: runCli === spawnCli ? null : runCli,
        now,
        logger: console,
      });
      feishuMeetingWatcher.start().catch((err) => {
        console.error('[bridge] Feishu meeting watcher start failed:', err?.message || 'START_FAILED');
      });
    }
    // 定时器在 bridge 里，每分钟查一次账本。
    setInterval(scanLedger, 60000).unref();
    return 0;
  },
  stop: async () => {
    clearHeartbeat();
    homeCtrl.stop();
    try { activeWs?.close(); } catch {}
    try { watchStoreInstance?.closeDb(); watchStoreInstance = null; } catch {}
    if (feishuMeetingWatcher) {
      await feishuMeetingWatcher.stop();
      feishuMeetingWatcher = null;
    }
  },
};
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const logger = options.logger || globalThis.console;
  const bridge = createBridge(options);
  const shutdown = async () => {
    await bridge.stop();
    process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  return bridge.start();
}

if (process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1])) {
  process.exitCode = await main();
}
