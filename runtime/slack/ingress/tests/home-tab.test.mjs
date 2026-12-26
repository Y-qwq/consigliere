import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const payloadDir = fileURLToPath(new URL('../payload/', import.meta.url));
const {
  readHomeConfig,
  applyHomeSettings,
  readActiveBrainScenes,
  readSystemHealth,
  readRecentFeishuMeetings,
  parseAiTriageJson,
  parseAiDraftJson,
  extractThreadLinks,
  extractTicketHint,
  cleanPreviewText,
  formatSummaryMrkdwn,
  isFyiMessage,
  openThreadWatches,
  buildHomeView,
  buildGuestHomeView,
  createHomeController,
} = await import(pathToFileURL(path.join(payloadDir, 'home-tab.mjs')));
const { openItems } = await import(pathToFileURL(path.join(payloadDir, 'items.mjs')));
const { createBridge } = await import(pathToFileURL(path.join(payloadDir, 'bridge.mjs')));
const { sendSlackDraft } = await import(pathToFileURL(path.join(payloadDir, 'owner-channel.mjs')));
const { runCli: runSlackCli } = await import(pathToFileURL(path.join(payloadDir, 'slack-cli.mjs')));
const { runItemCli } = await import(pathToFileURL(path.join(payloadDir, 'item-cli.mjs')));

const OWNER = 'UFAKEOWNER1';
const OTHER = 'UFAKEOTHER2';
const TEAM_BOT = 'UFAKEBOT001';
const ASST_BOT = 'UFAKEAST001';
const SELF_DM = 'DFAKESELF01';
const CH_DEV = 'CFAKEDEV001';
const CH_OPS = 'CFAKEOPS002';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'consigliere-home-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('readHomeConfig: 默认关闭、pinReaction 禁止 eyes、过滤非法 watchBots', (t) => {
  const dir = tempDir(t);
  const cfgFile = path.join(dir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({
    home: {
      enabled: true,
      pinReaction: 'eyes',
      watchBots: [TEAM_BOT, 'bad-id'],
      fyiPatterns: ['\\bFYI\\b', '[invalid('],
      fallbackPollMinutes: 10,
      snoozeMinutes: 90,
    },
  }));
  const cfg = readHomeConfig(cfgFile);
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.pinReaction, 'pushpin');
  assert.deepEqual(cfg.watchBots, [TEAM_BOT]);
  assert.equal(cfg.fyiPatterns.length, 1);
  assert.equal(cfg.fallbackPollMinutes, 10);
  assert.equal(cfg.snoozeMinutes, 90);
});

test('extractThreadLinks / extractTicketHint / cleanPreviewText: 提取链接并拦截敏感凭据', () => {
  const text = 'PROJ-9712 已提 <https://github.com/acme/demo/pull/2103|PR> 和 https://multica.example.com/team/issues/abc-123 <@UFAKEOWNER1> 请看';
  const links = extractThreadLinks(text);
  assert.equal(links.length, 2);
  assert.equal(links[0].label, 'PR #2103');
  assert.equal(links[1].label, 'Multica');
  assert.equal(extractTicketHint(text), 'PROJ-9712');

  const preview = cleanPreviewText(text, { userNames: new Map([[OWNER, 'Owner']]), maxLen: 120 });
  assert.ok(preview.includes('@Owner'));
  assert.ok(!preview.includes('<@'));

  // 含凭据样式的正文必须脱敏（运行时拼接避免触发仓库字面量密钥扫描）
  const fakeToken = ['xoxb', '123456789012', '123456789012', 'abcdefghijklmnop'].join('-');
  const secretPreview = cleanPreviewText(`token is ${fakeToken}`);
  assert.ok(secretPreview.includes('敏感信息'));
  // Markdown 链接应转为 Slack <url|label> 而不露出长 URL，且去掉多余的 @owner
  const mdSummary = formatSummaryMrkdwn('Bob 在 [原 Slack 讨论](https://example.slack.com/archives/C1/p1) 中 @Owner 提出了一个方案，请看', { ownerName: 'Owner' });
  assert.ok(mdSummary.includes('<https://example.slack.com/archives/C1/p1|原 Slack 讨论>'));
  assert.ok(!mdSummary.includes('[原 Slack 讨论]('));
  assert.ok(!mdSummary.includes('@Owner'));
});

test('openThreadWatches: Team bot 提醒自动消单、重提浮回、FYI 捞回与多用户隔离', (t) => {
  const dir = tempDir(t);
  let clock = 1_700_000_000_000;
  const store = openThreadWatches(path.join(dir, 'items.sqlite'), { now: () => clock });
  t.after(() => store.closeDb());

  const w1 = store.recordBotMention(OWNER, {
    channel: CH_DEV, threadTs: '100.1', messageTs: '100.2', senderId: TEAM_BOT,
    text: '<@UFAKEOWNER1> 方案 A/B 请拍板', title: 'PROJ-9712', isFyi: false,
  });
  assert.equal(w1.status, 'needs_reply');
  assert.equal(w1.pinned, 0);

  // 其他用户看不到 OWNER 的数据
  assert.equal(store.listForUser(OTHER).length, 0);
  assert.equal(store.listForUser(OWNER).length, 1);

  // 主人在原 thread 回复 → 非 pin 提醒自动消单归档
  clock += 60000;
  const afterReply = store.recordThreadActivity(OWNER, {
    channel: CH_DEV, threadTs: '100.1', messageTs: '100.3', senderId: OWNER, isBot: false, text: '选 A',
  });
  assert.equal(afterReply.status, 'archived');
  assert.equal(store.listForUser(OWNER).length, 0);

  // 后续 Team bot 在同一 thread 再次 @owner → 重新浮回 needs_reply
  clock += 60000;
  const reopened = store.recordBotMention(OWNER, {
    channel: CH_DEV, threadTs: '100.1', messageTs: '100.4', senderId: TEAM_BOT,
    text: '<@UFAKEOWNER1> 已按 A 改好，请验收', isFyi: false,
  });
  assert.equal(reopened.status, 'needs_reply');
  assert.equal(reopened.latest_ts, '100.4');

  // FYI 过滤与捞回
  const fyi = store.recordBotMention(OWNER, {
    channel: CH_OPS, threadTs: '200.1', messageTs: '200.1', senderId: TEAM_BOT,
    text: '<@UFAKEOWNER1> FYI 已合入', isFyi: true,
  });
  assert.equal(fyi.status, 'fyi');
  const promoted = store.promoteToAction(fyi.id);
  assert.equal(promoted.status, 'needs_reply');
});

test('openThreadWatches: 手动 pin 活 thread 状态流转、white_check_mark 保护与 snooze 唤醒', (t) => {
  const dir = tempDir(t);
  let clock = 1_700_000_000_000;
  const store = openThreadWatches(path.join(dir, 'items.sqlite'), { now: () => clock });
  t.after(() => store.closeDb());

  const pinned = store.pinThread(OWNER, {
    channel: CH_DEV, threadTs: '300.1', pinMessageTs: '300.1',
    latestTs: '300.5', latestUser: TEAM_BOT, latestIsBot: true, latestText: '验收截图已传',
  });
  assert.equal(pinned.pinned, 1);
  assert.equal(pinned.status, 'needs_reply');
  assert.equal(pinned.latest_ts, '300.5');

  // 对长期 pin thread 点 :white_check_mark: 不应误删
  assert.equal(store.resolveByCheckReaction(OWNER, CH_DEV, '300.1'), null);

  // 主人回复后不消失，转为 waiting
  clock += 60000;
  const waiting = store.recordThreadActivity(OWNER, {
    channel: CH_DEV, threadTs: '300.1', messageTs: '300.6', senderId: OWNER, isBot: false, text: '先看下样式',
  });
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.latest_ts, '300.6');

  // 对方/Bot 再回新消息，自动浮回 needs_reply
  clock += 60000;
  const back = store.recordThreadActivity(OWNER, {
    channel: CH_DEV, threadTs: '300.1', messageTs: '300.7', senderId: TEAM_BOT, isBot: true, text: '样式已修好',
  });
  assert.equal(back.status, 'needs_reply');
  assert.equal(back.latest_ts, '300.7');

  // Snooze 到期后自动唤醒
  const snoozed = store.snooze(back.id, clock + 120 * 60000);
  assert.equal(snoozed.status, 'snoozed');
  clock += 121 * 60000;
  const woke = store.wakeDueSnoozed(OWNER);
  assert.equal(woke.length, 1);
  assert.equal(woke[0].status, 'needs_reply');

  // 通过 pinMessageTs 快速查找并 unpin 归档
  const found = store.findByPinMessage(OWNER, CH_DEV, '300.1');
  assert.equal(found?.id, back.id);
  const unpinned = store.unpinThread(OWNER, CH_DEV, '300.1');
  assert.equal(unpinned.status, 'archived');
  assert.equal(unpinned.pinned, 0);
});

test('buildHomeView & buildGuestHomeView: 双轨合流去重、最新楼层链接与 100 blocks 上限保护', () => {
  const nowMs = Date.UTC(2026, 11, 25, 10, 0);
  const items = [
    {
      id: 11, channel: CH_DEV, message_ts: '100.1', thread_ts: '100.1',
      status: 'awaiting_approval', topic: '发版确认', summary: '确认合入 PR #402', arrived_at: nowMs - 30 * 60000,
    },
    {
      id: 12, channel: CH_OPS, message_ts: '200.1', thread_ts: '200.1',
      status: 'in_progress', topic: '排查慢查询', summary: '正在分析 trace', arrived_at: nowMs - 10 * 60000,
    },
  ];
  const watches = [
    // 与 item #11 同 thread 且 pinned=1：应合并去重，给 item #11 打上 📌 标记
    {
      id: 1, user_id: OWNER, channel: CH_DEV, thread_ts: '100.1', pinned: 1, status: 'needs_reply',
      latest_ts: '100.5', latest_user: TEAM_BOT, latest_is_bot: 1, latest_text: '请确认', updated_at: nowMs - 5 * 60000,
    },
    // 独立的 Team bot 提醒
    {
      id: 2, user_id: OWNER, channel: CH_DEV, thread_ts: '400.1', pinned: 0, status: 'needs_reply',
      title: 'PROJ-9712', latest_ts: '400.9', latest_user: TEAM_BOT, latest_is_bot: 1,
      latest_text: '方案 A/B 等你拍板', links_json: JSON.stringify([{ label: 'PR #2103', url: 'https://github.com/a/b/pull/2103' }]),
      updated_at: nowMs - 15 * 60000,
    },
  ];
  const permalinks = new Map([
    [`${CH_DEV}:100.1`, 'https://example.slack.com/archives/C1/p1001'],
    [`${CH_DEV}:400.9`, 'https://example.slack.com/archives/C1/p4009?thread_ts=400.1'],
  ]);
  const view = buildHomeView({
    ownerName: 'Owner', ownerId: OWNER, items, watches,
    channelNames: new Map([[CH_DEV, '#team-dev'], [CH_OPS, '#team-ops']]),
    userNames: new Map([[TEAM_BOT, 'Team Bot']]),
    permalinks, nowMs,
  });
  assert.equal(view.type, 'home');
  const serialized = JSON.stringify(view);
  assert.ok(serialized.includes('Pin · 待确认'));
  assert.ok(serialized.includes('https://example.slack.com/archives/C1/p4009?thread_ts=400.1'));
  assert.ok(serialized.includes('PR #2103'));
  // 非主人视图不包含任何账本信息
  const guest = buildGuestHomeView({ ownerName: 'Owner', ownerId: OWNER });
  assert.equal(guest.type, 'home');
  assert.ok(!JSON.stringify(guest).includes('PROJ-9712'));

  // 视图筛选：仅 Pin / Bot 不包含轨道 1 items
  const watchOnlyView = buildHomeView({
    ownerName: 'Owner', ownerId: OWNER, items, watches,
    channelNames: new Map([[CH_DEV, '#team-dev']]),
    userNames: new Map([[TEAM_BOT, 'Team Bot']]),
    permalinks, nowMs, filter: 'watch',
  });
  const watchOnlyStr = JSON.stringify(watchOnlyView);
  assert.ok(watchOnlyStr.includes('PROJ-9712'));
  assert.ok(!watchOnlyStr.includes('排查慢查询'));

  // 压测 80 条 watch，确保 blocks 永远 <= 100
  const manyWatches = Array.from({ length: 80 }, (_, idx) => ({
    id: idx + 10, user_id: OWNER, channel: CH_DEV, thread_ts: `${500 + idx}.1`, pinned: 0, status: 'needs_reply',
    latest_ts: `${500 + idx}.2`, latest_user: TEAM_BOT, latest_is_bot: 1, latest_text: `任务 ${idx}`, updated_at: nowMs - idx * 1000,
  }));
  const bigView = buildHomeView({ ownerName: 'Owner', ownerId: OWNER, items: [], watches: manyWatches, nowMs });
  assert.ok(bigView.blocks.length <= 100);
  assert.ok(JSON.stringify(bigView).includes('未展开'));
});

test('bridge 集成: app_home_opened 隔离、Team bot 静默入 Home、pin 追踪最新楼层、交给 Assistant 升级与兜底补扫', async (t) => {
  const dir = tempDir(t);
  const baseDir = path.join(dir, 'slack-bridge');
  fs.mkdirSync(baseDir);
  fs.writeFileSync(path.join(baseDir, 'config.json'), JSON.stringify({
    owner: {
      name: 'Owner', userId: OWNER, selfDmChannel: SELF_DM,
      assistant: { name: 'Assistant', botUserId: ASST_BOT },
    },
    ledger: { entries: ['mention', 'eyes', 'self'], ownerChannel: 'slack_bot', trustedBots: [] },
    home: { enabled: true, pinReaction: 'pushpin', watchBots: [TEAM_BOT], fyiPatterns: ['\\bFYI\\b'], fallbackPollMinutes: 15, snoozeMinutes: 120 },
    multica: { cli: '/fake/multica', profile: 'fake', workspaceId: 'fake-workspace', agentId: '0fa4e000-0000-4000-8000-00000000a11c', agentName: 'Assistant' },
  }));
  fs.writeFileSync(path.join(baseDir, 'secrets.json'), JSON.stringify({
    SLACK_APP_TOKEN: 'fake-app', SLACK_USER_TOKEN: 'fake-user', SLACK_BOT_TOKEN: 'fake-bot',
  }));

  let clock = Date.UTC(2026, 11, 25, 4, 0);
  const published = [];
  const multicaTasks = [];
  const repliesByTs = new Map([
    ['700.1', [
      { ts: '700.1', thread_ts: '700.1', user: OTHER, text: '需求入口 PROJ-8888' },
      { ts: '700.5', thread_ts: '700.1', user: OTHER, text: '中间讨论' },
      { ts: '700.9', thread_ts: '700.1', user: TEAM_BOT, bot_id: 'BFAKEBOT01', text: '最新已修好 https://github.com/acme/demo/pull/999 请确认' },
    ]],
    ['700.5', [
      { ts: '700.5', thread_ts: '700.1', user: OTHER, text: '中间讨论' },
    ]],
  ]);
  const searchMatches = [];

  const mockFetch = async (url, init = {}) => {
    const method = url.replace('https://slack.com/api/', '').split('?')[0];
    const bodyStr = typeof init.body === 'string' ? init.body : '';
    const jsonBody = bodyStr.startsWith('{') ? JSON.parse(bodyStr) : null;
    const form = !jsonBody ? new URLSearchParams(bodyStr) : null;
    const q = new URL(url).searchParams;
    const ok = (data) => ({ ok: true, json: async () => ({ ok: true, ...data }) });

    if (method === 'views.publish') {
      published.push(jsonBody);
      return ok({});
    }
    if (method === 'conversations.open') return ok({ channel: { id: 'DFAKEBOTDM1' } });
    if (method === 'conversations.info') return ok({ channel: { id: form?.get('channel') || CH_DEV, name: 'team-dev' } });
    if (method === 'users.info') {
      const uid = q.get('user') || form?.get('user');
      if (uid === TEAM_BOT) return ok({ user: { id: TEAM_BOT, is_bot: true, real_name: 'Team Bot', team_id: 'T1' } });
      return ok({ user: { id: uid, is_bot: false, real_name: uid === OWNER ? 'Owner' : 'Alice', team_id: 'T1', profile: { title: 'Eng' } } });
    }
    if (method === 'chat.getPermalink') {
      const ch = form?.get('channel');
      const ts = form?.get('message_ts');
      return ok({ permalink: `https://example.slack.com/archives/${ch}/p${ts.replace('.', '')}` });
    }
    if (method === 'conversations.replies') {
      const ts = q.get('ts') || form?.get('ts');
      return ok({ messages: repliesByTs.get(ts) || [{ ts, thread_ts: ts, user: OTHER, text: 'fallback' }] });
    }
    if (method === 'assistant.search.context') {
      return ok({ results: { messages: searchMatches } });
    }
    if (method === 'reactions.add') return ok({});
    return ok({});
  };

  const mockRunCli = async (_file, args, input) => {
    const [noun, verb] = args.slice(4);
    if (noun === 'issue' && verb === 'create') {
      const id = `00000000-0000-4000-8000-${String(multicaTasks.length + 1).padStart(12, '0')}`;
      multicaTasks.push({ id, input });
      return { code: 0, stdout: JSON.stringify({ id }), stderr: '' };
    }
    return { code: 0, stdout: '{}', stderr: '' };
  };

  const sentAcks = [];
  const fakeWs = { send: (s) => sentAcks.push(JSON.parse(s)), close: () => {} };
  const bridge = createBridge({
    baseDir, fetch: mockFetch, runCli: mockRunCli, now: () => clock,
    logger: { log: () => {}, error: () => {} },
  });
  t.after(async () => { await bridge.stop(); });

  const emit = (payload, type = 'events_api') => bridge.handleSocketMessage(JSON.stringify({ envelope_id: `env-${clock++}`, type, payload }), fakeWs);

  // 1. Team bot @owner：不唤醒 Multica，静默进入 Home 待办
  await emit({
    event_id: 'ev-1',
    event: { type: 'message', channel: CH_DEV, ts: '600.2', thread_ts: '600.1', user: TEAM_BOT, bot_id: 'BFAKEBOT01', text: `<@${OWNER}> PROJ-7777 两个方案请选` },
  });
  assert.equal(multicaTasks.length, 0);

  // 2. 主人点开 Home Tab：看到 PROJ-7777，且不暴露给他人
  await emit({ event_id: 'ev-2', event: { type: 'app_home_opened', user: OWNER, tab: 'home' } });
  const ownerPub = published.at(-1);
  assert.equal(ownerPub.user_id, OWNER);
  assert.ok(JSON.stringify(ownerPub.view).includes('PROJ-7777'));

  // 3. 非主人点开 Home Tab：仅收到安全占位视图
  await emit({ event_id: 'ev-3', event: { type: 'app_home_opened', user: OTHER, tab: 'home' } });
  const guestPub = published.at(-1);
  assert.equal(guestPub.user_id, OTHER);
  assert.ok(!JSON.stringify(guestPub.view).includes('PROJ-7777'));
  assert.ok(JSON.stringify(guestPub.view).includes('private'));

  // 4. 非主人伪造点击 Home 按钮被拦
  const beforeCount = published.length;
  await emit({ type: 'block_actions', user: { id: OTHER }, actions: [{ action_id: 'watch_resolve', value: '1' }] }, 'interactive');
  assert.equal(published.length, beforeCount);

  // 5. 主人对中间子回复 700.5 点 :pushpin: → 定位根 700.1 并拉到最新楼层 700.9 + PR #999，不唤醒 Multica
  await emit({
    event_id: 'ev-4',
    event: { type: 'reaction_added', user: OWNER, reaction: 'pushpin', item: { type: 'message', channel: CH_DEV, ts: '700.5' }, item_user: OTHER },
  });
  assert.equal(multicaTasks.length, 0);
  await emit({ type: 'block_actions', user: { id: OWNER }, actions: [{ action_id: 'home_refresh', value: 'refresh' }] }, 'interactive');
  const pinViewStr = JSON.stringify(published.at(-1).view);
  assert.ok(pinViewStr.includes('PROJ-8888'));
  assert.ok(pinViewStr.includes('PR #999'));
  assert.ok(pinViewStr.includes('p7009')); // 链接直达最新楼层 700.9 而非旧楼层 700.1

  // 6. 在 Home 页点击「交给 Assistant」（watch_delegate）→ 无缝升级进轨道 1 唤醒 Multica
  const watchDb = openThreadWatches(path.join(baseDir, 'items.sqlite'));
  const botWatch = watchDb.getByThread(OWNER, CH_DEV, '600.1');
  watchDb.closeDb();
  await emit({ type: 'block_actions', user: { id: OWNER }, actions: [{ action_id: 'watch_delegate', value: String(botWatch.id) }] }, 'interactive');
  assert.equal(multicaTasks.length, 1);
  const itemDb = openItems(path.join(baseDir, 'items.sqlite'));
  assert.equal(itemDb.list({ open: true }).length, 1);
  itemDb.closeDb();

  // 7. 取消 :pushpin:（在原 pin 的子回复 700.5 上）自动归档
  await emit({
    event_id: 'ev-5',
    event: { type: 'reaction_removed', user: OWNER, reaction: 'pushpin', item: { type: 'message', channel: CH_DEV, ts: '700.5' } },
  });
  const watchDb2 = openThreadWatches(path.join(baseDir, 'items.sqlite'));
  assert.equal(watchDb2.getByThread(OWNER, CH_DEV, '700.1').status, 'archived');
  watchDb2.closeDb();
});

test('createHomeController.syncFallback: User Token 补扫活跃 thread 新回复与漏网 Team bot 消息', async (t) => {
  const dir = tempDir(t);
  let clock = Date.UTC(2026, 11, 25, 10, 0);
  const dbFile = path.join(dir, 'items.sqlite');
  const itemsStore = openItems(dbFile, { now: () => clock });
  const watchStore = openThreadWatches(dbFile, { now: () => clock });
  t.after(() => { itemsStore.closeDb(); watchStore.closeDb(); });

  watchStore.pinThread(OWNER, {
    channel: CH_DEV, threadTs: '900.1', pinMessageTs: '900.1',
    latestTs: '900.1', latestUser: OWNER, latestIsBot: false, latestText: '我先发一句',
  });
  assert.equal(watchStore.getByThread(OWNER, CH_DEV, '900.1').status, 'waiting');

  const recentTs = String(Math.floor((clock - 60000) / 1000) + 0.1);
  const mockFetch = async (url, init = {}) => {
    const method = url.replace('https://slack.com/api/', '').split('?')[0];
    const ok = (data) => ({ ok: true, json: async () => ({ ok: true, ...data }) });
    if (method === 'conversations.replies') {
      return ok({
        messages: [
          { ts: '900.1', thread_ts: '900.1', user: OWNER, text: '我先发一句' },
          { ts: '900.5', thread_ts: '900.1', user: TEAM_BOT, bot_id: 'B1', text: '补扫拉到的最新回复' },
        ],
      });
    }
    if (method === 'assistant.search.context') {
      const body = JSON.parse(init.body);
      assert.deepEqual(body.channel_types, ['public_channel', 'private_channel']);
      return ok({
        results: {
          messages: [
            {
              channel_id: CH_OPS,
              channel_name: 'team-ops',
              message_ts: recentTs,
              author_user_id: TEAM_BOT,
              author_name: 'team-bot',
              is_author_bot: true,
              content: `<@${OWNER}> 漏网的 TICK-9999 提醒`,
              permalink: `https://example.slack.com/archives/${CH_OPS}/p1`,
            },
          ],
        },
      });
    }
    return ok({});
  };

  const ctrl = createHomeController({
    fetch: mockFetch, botToken: 'fake-bot', userToken: 'fake-user', ownerId: OWNER, ownerName: 'Owner',
    getItemsStore: () => itemsStore, getWatchStore: () => watchStore,
    getHomeConfig: () => ({ enabled: true, pinReaction: 'pushpin', watchBots: [TEAM_BOT], fyiPatterns: [], fallbackPollMinutes: 15, snoozeMinutes: 120 }),
    getLedgerConfig: () => ({ autoResolve: [], workHours: { timezone: 'Asia/Singapore' } }),
    now: () => clock,
    logger: { log: () => {}, error: () => {} },
  });

  const res = await ctrl.syncFallback();
  assert.equal(res.updated, 2);
  assert.equal(watchStore.getByThread(OWNER, CH_DEV, '900.1').status, 'needs_reply');
  assert.equal(watchStore.getByThread(OWNER, CH_DEV, '900.1').latest_ts, '900.5');
  assert.equal(watchStore.getByThread(OWNER, CH_OPS, recentTs).title, 'TICK-9999');
});

test('Home v2 数据加载与渲染: Brain 现场、健康灯、飞书会议、原生宽表与引用块', (t) => {
  const dir = tempDir(t);
  const brainDir = path.join(dir, 'Brain');
  fs.mkdirSync(path.join(brainDir, 'scenes'), { recursive: true });
  fs.writeFileSync(path.join(brainDir, 'scenes', 'scene-a.md'), [
    '---',
    'summary: "A 现场摘要"',
    'status: active',
    'attention: owner',
    'last_evidence_at: 2026-12-25',
    '---',
    '# 重点现场 A',
  ].join('\n'));
  fs.writeFileSync(path.join(brainDir, 'scenes', 'scene-b.md'), [
    '---',
    'summary: "B 已结束"',
    'status: ended',
    'last_evidence_at: 2026-12-26',
    '---',
    '# 已结束 B',
  ].join('\n'));

  const brainData = readActiveBrainScenes(brainDir);
  assert.equal(brainData.configured, true);
  assert.equal(brainData.total, 1);
  assert.equal(brainData.scenes[0].title, '重点现场 A');

  // 健康灯与飞书会议状态
  const statusFile = path.join(dir, 'last-run.json');
  fs.writeFileSync(statusFile, JSON.stringify({ date: '2026-12-26', finishedAt: '2026-12-26T02:00:00Z', exitCode: 0 }));
  fs.writeFileSync(path.join(dir, 'guard.json'), JSON.stringify({ targets: { siri: {}, worker: {} }, pending: [] }));
  fs.writeFileSync(path.join(dir, 'feishu-meetings.json'), JSON.stringify({
    processed: {
      m1: { seeded: true, topic: '忽略初始' },
      m2: { seeded: false, topic: '团队周会复盘', triggeredAt: '2026-12-25T10:00:00Z' },
    },
  }));
  const health = readSystemHealth({
    baseDir: dir,
    rawConfig: { routines: [{ name: 'Brain Daily', statusFile }] },
    nowMs: Date.UTC(2026, 11, 26, 3, 0),
  });
  assert.equal(health.hasAlert, false);
  assert.ok(health.indicators.some((s) => s.includes('Brain Daily ✓')));
  assert.ok(health.indicators.some((s) => s.includes('Guard 2/2 ✓')));

  const meetings = readRecentFeishuMeetings(dir, {});
  assert.equal(meetings.length, 1);
  assert.equal(meetings[0].topic, '团队周会复盘');

  // 主视图：引用块 + 最多 1 个原生 table
  const nowMs = Date.UTC(2026, 11, 26, 3, 0);
  const allView = buildHomeView({
    ownerName: 'Owner', ownerId: OWNER,
    items: [
      { id: 1, channel: CH_DEV, message_ts: '10.1', thread_ts: '10.1', status: 'awaiting_owner', topic: '审批项', summary: '请看方案', arrived_at: nowMs - 60000 },
      { id: 2, channel: CH_OPS, message_ts: '20.1', thread_ts: '20.1', status: 'in_progress', topic: '巡检中', summary: '跑着呢', arrived_at: nowMs - 60000 },
    ],
    watches: [], health, nowMs, filter: 'all',
  });
  assert.equal(allView.blocks.filter((b) => b.type === 'table').length, 1);
  assert.ok(allView.blocks.some((b) => b.type === 'rich_text' && b.elements?.[0]?.type === 'rich_text_quote'));

  // 今日已办视图与 Brain 视图各最多 1 个原生 table
  const doneView = buildHomeView({
    ownerName: 'Owner', ownerId: OWNER,
    closedItemsToday: [{ id: 9, channel: CH_DEV, message_ts: '30.1', thread_ts: '30.1', outcome: 'auto', topic: '自动结单', evidence: '已回复', closed_at: nowMs - 60000 }],
    closedWatchesToday: [], recentMeetings: meetings, nowMs, filter: 'done',
  });
  assert.equal(doneView.blocks.filter((b) => b.type === 'table').length, 1);
  assert.ok(JSON.stringify(doneView).includes('团队周会复盘'));

  const brainView = buildHomeView({ ownerName: 'Owner', ownerId: OWNER, brainData, nowMs, filter: 'brain' });
  assert.equal(brainView.blocks.filter((b) => b.type === 'table').length, 1);
  assert.ok(JSON.stringify(brainView).includes('重点现场 A'));
});

test('applyHomeSettings & bridge Modal 集成: AI 起草弹窗、快捷交办、设置保存与凭据拦截', async (t) => {
  const dir = tempDir(t);
  const baseDir = path.join(dir, 'slack-bridge');
  fs.mkdirSync(baseDir);
  const cfgPath = path.join(baseDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    owner: { name: 'Owner', userId: OWNER, selfDmChannel: SELF_DM, assistant: { name: 'Assistant', botUserId: ASST_BOT } },
    ledger: { entries: ['mention', 'eyes', 'self'], ownerChannel: 'slack_bot', trustedBots: [] },
    home: { enabled: true, pinReaction: 'pushpin', watchAllBots: true, watchBots: [TEAM_BOT], fyiPatterns: ['\\bFYI\\b'], fallbackPollMinutes: 15, snoozeMinutes: 120 },
    multica: { cli: '/fake/multica', profile: 'fake', workspaceId: 'fake-workspace', agentId: '0fa4e000-0000-4000-8000-00000000a11c', agentName: 'Assistant' },
  }));
  fs.writeFileSync(path.join(baseDir, 'secrets.json'), JSON.stringify({
    SLACK_APP_TOKEN: 'fake-app', SLACK_USER_TOKEN: 'fake-user', SLACK_BOT_TOKEN: 'fake-bot',
  }));

  // 1. 校验非法配置被拦截
  const bad = applyHomeSettings(cfgPath, { watchBotsRaw: 'bad-id', snoozeMinutesRaw: '2', fyiPatternsRaw: '[invalid(' });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.watch_bots_block);
  assert.ok(bad.errors.snooze_block);
  assert.ok(bad.errors.fyi_block);

  let clock = Date.UTC(2026, 11, 26, 3, 0);
  const openedModals = [];
  const multicaCreated = [];
  const OTHER_BOT = 'UFAKEOTHERB';

  const mockFetch = async (url, init = {}) => {
    const method = url.replace('https://slack.com/api/', '').split('?')[0];
    const bodyStr = typeof init.body === 'string' ? init.body : '';
    const jsonBody = bodyStr.startsWith('{') ? JSON.parse(bodyStr) : null;
    const ok = (data) => ({ ok: true, json: async () => ({ ok: true, ...data }) });
    if (method === 'views.open') { openedModals.push(jsonBody); return ok({}); }
    if (method === 'chat.postMessage') {
      return ok({ channel: jsonBody.channel, ts: `${Math.floor(clock / 1000)}.500` });
    }
    if (method === 'conversations.open') return ok({ channel: { id: 'DFAKEBOTDM1' } });
    if (method === 'conversations.replies') return ok({ messages: [{ ts: '800.1', thread_ts: '800.1', user: TEAM_BOT, bot_id: 'B1', text: '请确认方案' }] });
    if (method === 'conversations.info') return ok({ channel: { id: CH_DEV, name: 'team-dev' } });
    if (method === 'users.info') return ok({ user: { id: TEAM_BOT, is_bot: true, real_name: 'Team Bot', team_id: 'T1' } });
    if (method === 'chat.getPermalink') return ok({ permalink: 'https://example.slack.com/archives/C1/p8001' });
    return ok({});
  };

  const mockRunCli = async (_file, args, input) => {
    const [noun, verb] = args.slice(4);
    if (noun === 'issue' && verb === 'create') {
      const id = `00000000-0000-4000-8000-${String(multicaCreated.length + 1).padStart(12, '0')}`;
      multicaCreated.push({ id, input });
      return { code: 0, stdout: JSON.stringify({ id }), stderr: '' };
    }
    return { code: 0, stdout: '{}', stderr: '' };
  };

  const acks = [];
  const fakeWs = { send: (s) => acks.push(JSON.parse(s)), close: () => {} };
  const bridge = createBridge({ baseDir, fetch: mockFetch, runCli: mockRunCli, now: () => clock, logger: { log: () => {}, error: () => {} } });
  t.after(async () => { await bridge.stop(); });
  const emit = (payload, type = 'interactive') => bridge.handleSocketMessage(JSON.stringify({ envelope_id: `env-${clock++}`, type, payload }), fakeWs);

  // 1b. 开启 watchAllBots 后：任意外部 Bot（即使不在 watchBots 列表）@主人也静默入账；助理自身与 USLACKBOT 不入账
  await emit({
    event_id: 'ev-m1',
    event: { type: 'message', channel: CH_DEV, ts: '800.2', thread_ts: '800.1', user: TEAM_BOT, bot_id: 'B1', text: `<@${OWNER}> 请确认方案` },
  }, 'events_api');
  await emit({
    event_id: 'ev-m2',
    event: { type: 'message', channel: CH_OPS, ts: '810.1', user: OTHER_BOT, bot_id: 'B2', text: `<@${OWNER}> 线上告警请确认` },
  }, 'events_api');
  await emit({
    event_id: 'ev-m3',
    event: { type: 'message', channel: CH_OPS, ts: '820.1', user: 'USLACKBOT', bot_id: 'BSLK', text: `<@${OWNER}> reminder` },
  }, 'events_api');

  const wDb = openThreadWatches(path.join(baseDir, 'items.sqlite'));
  const wId = wDb.getByThread(OWNER, CH_DEV, '800.1').id;
  assert.ok(wDb.getByThread(OWNER, CH_OPS, '810.1'), 'watchAllBots 应自动收录未列入 watchBots 的外部 Bot');
  assert.equal(wDb.getByThread(OWNER, CH_OPS, '820.1'), null, 'USLACKBOT 不应被收录');
  wDb.closeDb();
  assert.equal(multicaCreated.length, 0, 'Layer 0 Bot 静默入账不应唤醒 Multica');

  // 2. 从「更多」下拉菜单点「带意图起草」打开 Modal（带结构化 rich_text 上下文，输入框可选，记录 replyToBotUserId）
  await emit({ type: 'block_actions', user: { id: OWNER }, trigger_id: 'trig-1', actions: [{ action_id: 'watch_more', selected_option: { value: `ai_draft_guided:${wId}` } }] });
  const draftModal = openedModals.at(-1).view;
  assert.equal(draftModal.callback_id, 'home_ai_draft_modal');
  assert.equal(draftModal.blocks[0].type, 'rich_text');
  assert.ok(JSON.stringify(draftModal).includes('请确认方案'));
  assert.equal(JSON.parse(draftModal.private_metadata).replyToBotUserId, TEAM_BOT);

  // 3. 含敏感 token 的方向提示在 ACK 阶段被拦
  const fakeSecret = ['xoxb', '123456789012', '123456789012', 'abcdefghijklmnop'].join('-');
  await emit({
    type: 'view_submission', user: { id: OWNER },
    view: {
      callback_id: 'home_ai_draft_modal',
      private_metadata: JSON.stringify({ targetKind: 'watch', targetId: String(wId), channel: CH_DEV, threadTs: '800.1' }),
      state: { values: { guidance_block: { guidance_input: { value: `my token ${fakeSecret}` } } } },
    },
  });
  assert.equal(acks.at(-1).payload?.response_action, 'errors');
  assert.ok(acks.at(-1).payload?.errors?.guidance_block);

  // 4. 快捷交办 Assistant：发 Bot DM + 唤醒 Multica
  await emit({ type: 'block_actions', user: { id: OWNER }, trigger_id: 'trig-2', actions: [{ action_id: 'home_quick_dispatch', value: 'dispatch' }] });
  assert.equal(openedModals.at(-1).view.callback_id, 'home_quick_dispatch_modal');
  await emit({
    type: 'view_submission', user: { id: OWNER },
    view: {
      callback_id: 'home_quick_dispatch_modal',
      state: { values: { topic_block: { topic_input: { value: '查一下上线日志' } }, body_block: { body_input: { value: '帮我确认一下刚发的 release 有没有报错' } } } },
    },
  });
  assert.equal(multicaCreated.length, 1);

  // 5. 设置弹窗保存 watchAllBots 等字段生效
  await emit({ type: 'block_actions', user: { id: OWNER }, trigger_id: 'trig-3', actions: [{ action_id: 'home_open_settings', value: 'settings' }] });
  assert.equal(openedModals.at(-1).view.callback_id, 'home_settings_modal');
  await emit({
    type: 'view_submission', user: { id: OWNER },
    view: {
      callback_id: 'home_settings_modal',
      state: {
        values: {
          watch_all_bots_block: { watch_all_bots_input: { selected_options: [{ value: 'watch_all_bots' }] } },
          watch_bots_block: { watch_bots_input: { value: TEAM_BOT } },
          snooze_block: { snooze_input: { value: '60' } },
          fyi_block: { fyi_input: { value: '\\bFYI\\b\n已合入' } },
          paused_block: { paused_input: { value: CH_OPS } },
          brain_dir_block: { brain_dir_input: { value: '/tmp/fake-brain' } },
        },
      },
    },
  });
  const savedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.equal(savedCfg.home.watchAllBots, true);
  assert.equal(savedCfg.home.snoozeMinutes, 60);
  assert.equal(savedCfg.home.brainDir, '/tmp/fake-brain');
  assert.deepEqual(savedCfg.pausedChannels, [CH_OPS]);
});

test('AI 整理引擎: parseAiTriageJson、高优置顶、自动归 FYI 保护 pin 项与下拉菜单分发', async (t) => {
  const dir = tempDir(t);
  let clock = Date.UTC(2026, 11, 26, 3, 45);
  const dbFile = path.join(dir, 'items.sqlite');
  const itemsStore = openItems(dbFile, { now: () => clock });
  const watchStore = openThreadWatches(dbFile, { now: () => clock });
  t.after(() => { itemsStore.closeDb(); watchStore.closeDb(); });

  assert.deepEqual(parseAiTriageJson('```json\n{"items":[{"id":1,"action":"fyi"}]}\n```'), [{ id: 1, action: 'fyi' }]);

  const wBotFyi = watchStore.recordBotMention(OWNER, {
    channel: CH_DEV, threadTs: '10.1', messageTs: '10.1', senderId: TEAM_BOT, text: '已合入上线同步',
  });
  const wBotHigh = watchStore.recordBotMention(OWNER, {
    channel: CH_OPS, threadTs: '20.1', messageTs: '20.1', senderId: TEAM_BOT, text: '线上 500 告警请确认回滚',
  });
  const wPinned = watchStore.pinThread(OWNER, {
    channel: CH_DEV, threadTs: '30.1', pinMessageTs: '30.1', latestTs: '30.1', latestUser: TEAM_BOT, latestIsBot: true, latestText: '已同步进展',
  });

  const published = [];
  const mockFetch = async (url, init = {}) => {
    const method = url.replace('https://slack.com/api/', '').split('?')[0];
    const ok = (data) => ({ ok: true, json: async () => ({ ok: true, ...data }) });
    if (method === 'views.publish') { published.push(JSON.parse(init.body)); return ok({}); }
    if (method === 'conversations.info') return ok({ channel: { id: CH_DEV, name: 'team-dev' } });
    if (method === 'conversations.replies') return ok({ messages: [{ ts: '10.1', user: TEAM_BOT, bot_id: 'B1', text: '详情' }] });
    if (method === 'chat.getPermalink') return ok({ permalink: 'https://example.slack.com/archives/C1/p1' });
    return ok({});
  };

  const mockTriageCli = async () => ({
    code: 0,
    stdout: JSON.stringify({
      items: [
        { id: wBotFyi.id, action: 'fyi', priority: 'normal', title: '合入上线播报', summary: '纯合入进度通知', reason: '纯进度同步' },
        { id: wBotHigh.id, action: 'keep', priority: 'high', title: '线上 500 确认回滚', summary: '需要立刻确认是否回滚发布', reason: null },
        { id: wPinned.id, action: 'fyi', priority: 'normal', title: '长期盯盘需求', summary: '最新进展已同步', reason: '同步消息' },
      ],
    }),
    stderr: '',
  });

  const ctrl = createHomeController({
    fetch: mockFetch, botToken: 'fake-bot', userToken: 'fake-user', ownerId: OWNER, ownerName: 'Owner',
    getItemsStore: () => itemsStore, getWatchStore: () => watchStore,
    getHomeConfig: () => ({ enabled: true, pinReaction: 'pushpin', watchBots: [TEAM_BOT], fyiPatterns: [], aiTriageNote: '纯播报归FYI', aiTriageCli: '/fake/codex', aiTriageArgs: ['exec'], snoozeMinutes: 120, fallbackPollMinutes: 15 }),
    getLedgerConfig: () => ({ autoResolve: [], workHours: { timezone: 'Asia/Singapore' } }),
    runTriageCli: mockTriageCli,
    now: () => clock,
    logger: { log: () => {}, error: () => {} },
  });

  const res = await ctrl.runAiTriage();
  assert.equal(res.ok, true);
  assert.equal(res.high, 1);
  assert.equal(res.fyi, 1); // wPinned 是手动 pin 的，不应被 AI 强降级为 fyi

  assert.equal(watchStore.get(wBotFyi.id).status, 'fyi');
  assert.equal(watchStore.get(wBotFyi.id).ai_reason, '纯进度同步');
  assert.equal(watchStore.get(wBotHigh.id).ai_priority, 'high');
  assert.equal(watchStore.get(wPinned.id).status, 'needs_reply'); // 手动 pin 受保护
  assert.equal(watchStore.get(wPinned.id).ai_title, '长期盯盘需求');

  // 列表排序：高优条目排最前
  const ordered = watchStore.listForUser(OWNER).filter((w) => w.status === 'needs_reply');
  assert.equal(ordered[0].id, wBotHigh.id);

  // 最终发布的 Home 视图包含 AI 整理回执、人话标题与 FYI 理由
  const lastViewStr = JSON.stringify(published.at(-1).view);
  assert.ok(lastViewStr.includes('已整理'));
  assert.ok(lastViewStr.includes('线上 500 确认回滚'));
  assert.ok(lastViewStr.includes('纯进度同步'));
});

test('sendSlackDraft & slack-cli draft/draft-item: 成功写入、旧草稿冲突降级、密钥与自DM拦截', async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    owner: { name: 'Owner', userId: OWNER, selfDmChannel: SELF_DM, assistant: { name: 'Assistant', botUserId: ASST_BOT } },
    ledger: { entries: ['mention'], ownerChannel: 'slack_bot' },
  }));
  fs.writeFileSync(path.join(dir, 'secrets.json'), JSON.stringify({ SLACK_USER_TOKEN: 'fake-user', SLACK_BOT_TOKEN: 'fake-bot' }));

  const store = openItems(path.join(dir, 'items.sqlite'));
  const rec = store.record({ entry: 'mention', channel: CH_DEV, messageTs: '100.1', threadTs: '100.1', conversation: `${CH_DEV}:100.1`, requester: OTHER });
  store.closeDb();

  let mode = 'ok';
  const calls = [];
  const mockMcpFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ method: body.method, params: body.params, sid: init.headers['mcp-session-id'] || null });
    if (body.method === 'initialize') {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json', 'mcp-session-id': 'sid-123' }),
        text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'Slack MCP' } } }),
      };
    }
    if (mode === 'conflict') {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ jsonrpc: '2.0', id: 2, result: { isError: true, content: [{ type: 'text', text: 'attached_draft_exists: A draft already exists for this channel' }] } }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      text: async () => `data: ${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: JSON.stringify({ channel_link: `https://app.slack.com/client/T1/${CH_DEV}` }) }] } })}\n\n`,
    };
  };

  // 1. 直接调用 sendSlackDraft（兼容 SSE 响应）
  const r1 = await sendSlackDraft({ fetch: mockMcpFetch, userToken: 'fake-user', channel: CH_DEV, threadTs: '100.1', message: '方案 A 可以，直接推进' });
  assert.equal(r1.ok, true);
  assert.equal(r1.channel_link, `https://app.slack.com/client/T1/${CH_DEV}`);
  assert.equal(calls.at(-1).sid, 'sid-123');
  assert.equal(calls.at(-1).params.arguments.thread_ts, '100.1');

  // 2. slack-cli draft-item 正常写入
  const r2 = await runSlackCli(['draft-item', String(rec.item.id), '收到，按这个推进'], { baseDir: dir, fetch: mockMcpFetch });
  assert.equal(r2.code, 0);
  assert.equal(r2.output.ok, true);
  assert.equal(r2.output.item_id, rec.item.id);

  // 3. 命中旧草稿占位时返回 ATTACHED_DRAFT_EXISTS 且带回 draft_text
  mode = 'conflict';
  const r3 = await runSlackCli(['draft', CH_DEV, '100.1', '请顺手补个单测'], { baseDir: dir, fetch: mockMcpFetch });
  assert.equal(r3.code, 1);
  assert.equal(r3.output.ok, false);
  assert.equal(r3.output.error, 'ATTACHED_DRAFT_EXISTS');
  assert.equal(r3.output.draft_text, '请顺手补个单测');

  // 4. 自 DM 与密钥拦截
  const r4 = await runSlackCli(['draft', SELF_DM, '-', '记条笔记'], { baseDir: dir, fetch: mockMcpFetch });
  assert.equal(r4.code, 1);
  assert.equal(r4.output.error, 'SELF_DM_FORBIDDEN');
  const fakeSecret = ['xoxp', '123456789012', '123456789012', 'abcdefghijklmnop'].join('-');
  const r5 = await runSlackCli(['draft', CH_DEV, '100.1', `leak ${fakeSecret}`], { baseDir: dir, fetch: mockMcpFetch });
  assert.equal(r5.code, 2);
  assert.equal(r5.output.error, 'SECRET_PATTERN');
});

test('homeCtrl.runAiDraft: 原地按钮态（起草中…→去发草稿 ↗）、成功不发私聊 + 冲突才私聊降级', async (t) => {
  const dir = tempDir(t);
  let clock = Date.UTC(2026, 11, 26, 4, 0);
  const dbFile = path.join(dir, 'items.sqlite');
  const itemsStore = openItems(dbFile, { now: () => clock });
  const watchStore = openThreadWatches(dbFile, { now: () => clock });
  t.after(() => { itemsStore.closeDb(); watchStore.closeDb(); });

  assert.equal(parseAiDraftJson(`\`\`\`json\n{"draft":"<@${TEAM_BOT}> 同意，请合并"}\n\`\`\``), `<@${TEAM_BOT}> 同意，请合并`);

  const w = watchStore.recordBotMention(OWNER, { channel: CH_DEV, threadTs: '10.1', messageTs: '10.1', senderId: TEAM_BOT, text: 'PR 已验收，请确认是否合并？' });

  const notices = [];
  const capturedPrompts = [];
  const publishedViews = [];
  let draftResult = { ok: true, channel_link: `https://app.slack.com/client/T1/${CH_DEV}` };

  const mockFetch = async (url, init = {}) => {
    const method = url.replace('https://slack.com/api/', '').split('?')[0];
    const ok = (data) => ({ ok: true, json: async () => ({ ok: true, ...data }) });
    if (method === 'views.publish') { publishedViews.push(JSON.parse(init.body).view); return ok({}); }
    if (method === 'conversations.info') return ok({ channel: { id: CH_DEV, name: 'team-dev' } });
    if (method === 'conversations.replies') return ok({ messages: [{ ts: '10.1', user: TEAM_BOT, bot_id: 'B1', text: 'PR 已验收，请确认是否合并？' }] });
    if (method === 'users.info') return ok({ user: { id: TEAM_BOT, real_name: 'Team Bot' } });
    if (method === 'chat.getPermalink') return ok({ permalink: 'https://example.slack.com/archives/C1/p101' });
    return ok({});
  };

  const ctrl = createHomeController({
    fetch: mockFetch, botToken: 'fake-bot', userToken: 'fake-user', ownerId: OWNER, ownerName: 'Owner', assistantBotUserId: ASST_BOT,
    getItemsStore: () => itemsStore, getWatchStore: () => watchStore,
    getHomeConfig: () => ({ enabled: true, pinReaction: 'pushpin', watchAllBots: true, watchBots: [TEAM_BOT], fyiPatterns: [], aiTriageNote: '', aiTriageCli: '/fake/codex', aiTriageArgs: ['exec'], snoozeMinutes: 120, fallbackPollMinutes: 15 }),
    getLedgerConfig: () => ({ autoResolve: [], workHours: { timezone: 'Asia/Singapore' } }),
    notifyOwner: async (text) => { notices.push(text); },
    runTriageCli: async (_cli, _args, prompt) => {
      capturedPrompts.push(prompt);
      return { code: 0, stdout: JSON.stringify({ draft: `<@${TEAM_BOT}> 同意按方案 A 合并，顺手补一下单测。` }), stderr: '' };
    },
    sendDraftImpl: async () => draftResult,
    now: () => clock,
    logger: { log: () => {}, error: () => {} },
  });

  // 1. 成功写入草稿：过程先刷新为卡片按钮「起草中…」，完成后切为「去发草稿 ↗」URL 按钮，且不发私聊打扰
  const okRes = await ctrl.runAiDraft({ targetKind: 'watch', targetId: w.id, channel: CH_DEV, threadTs: '10.1', guidance: '同意合并，补单测', replyToBotUserId: TEAM_BOT });
  assert.equal(okRes.ok, true);
  assert.ok(capturedPrompts[0].includes(TEAM_BOT));
  assert.equal(notices.length, 0, '成功写入草稿不应再发私聊提醒');
  assert.ok(JSON.stringify(publishedViews[0]).includes('起草中…'));
  assert.ok(JSON.stringify(publishedViews.at(-1)).includes('去发草稿 ↗'));
  assert.ok(JSON.stringify(publishedViews.at(-1)).includes('https://example.slack.com/archives/C1/p101'));

  // 2. 撞上同频道旧草稿：按钮切为「重试起草」，并把兜底文案发到主人私聊
  draftResult = { ok: false, error: 'ATTACHED_DRAFT_EXISTS' };
  const conflictRes = await ctrl.runAiDraft({ targetKind: 'watch', targetId: w.id, channel: CH_DEV, threadTs: '10.1', guidance: '同意合并', replyToBotUserId: TEAM_BOT });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.error, 'ATTACHED_DRAFT_EXISTS');
  assert.equal(notices.length, 1);
  assert.ok(notices[0].includes('旧草稿占位'));
  assert.ok(notices[0].includes('同意按方案 A 合并'));
  assert.ok(JSON.stringify(publishedViews.at(-1)).includes('重试起草'));
});

test('item-cli agenda & watch-done/watch-ignore/watch-snooze: Chief of Staff 统一议程与轨道 2 批处理', (t) => {
  const dir = tempDir(t);
  let clock = Date.UTC(2026, 11, 26, 5, 0);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    owner: { name: 'Owner', userId: OWNER, selfDmChannel: SELF_DM, assistant: { name: 'Assistant', botUserId: ASST_BOT } },
    ledger: { entries: ['mention'], ownerChannel: 'slack_bot' },
    home: { enabled: true, watchAllBots: true, snoozeMinutes: 90 },
  }));

  const dbFile = path.join(dir, 'items.sqlite');
  const itemsStore = openItems(dbFile, { now: () => clock });
  const rec = itemsStore.record({ entry: 'mention', channel: CH_DEV, messageTs: '50.1', threadTs: '50.1', conversation: `${CH_DEV}:50.1`, requester: OTHER });
  itemsStore.setOutcome(rec.item.id, 'manual', { topic: '审批上线单', summary: '需要手动点确认' });
  itemsStore.closeDb();

  const wStore = openThreadWatches(dbFile, { now: () => clock });
  const w1 = wStore.recordBotMention(OWNER, { channel: CH_DEV, threadTs: '60.1', messageTs: '60.1', senderId: TEAM_BOT, text: 'PROJ-9901 请确认合码', title: 'PROJ-9901' });
  const w2 = wStore.recordBotMention(OWNER, { channel: CH_OPS, threadTs: '70.1', messageTs: '70.1', senderId: TEAM_BOT, text: 'FYI 已发布', isFyi: true });
  wStore.closeDb();

  const ag = runItemCli(['agenda', '--include-fyi'], { baseDir: dir, now: () => clock });
  assert.equal(ag.ok, true);
  assert.equal(ag.counts.total_action_needed, 2);
  assert.equal(ag.counts.manual, 1);
  assert.equal(ag.counts.bot_or_pin, 1);
  assert.equal(ag.owner_actions[0].topic, '审批上线单');
  assert.equal(ag.bot_and_pin_watches[0].id, w1.id);
  assert.equal(ag.fyi_recent.length, 1);
  assert.equal(ag.fyi_recent[0].id, w2.id);

  const snz = runItemCli(['watch-snooze', String(w1.id), '--minutes', '45'], { baseDir: dir, now: () => clock });
  assert.equal(snz.ok, true);
  assert.equal(snz.watch.status, 'snoozed');

  const done = runItemCli(['watch-done', String(w1.id)], { baseDir: dir, now: () => clock });
  assert.equal(done.ok, true);
  assert.equal(done.watch.status, 'archived');

  const ign = runItemCli(['watch-ignore', String(w2.id)], { baseDir: dir, now: () => clock });
  assert.equal(ign.ok, true);
  assert.equal(ign.watch.status, 'archived');
});
