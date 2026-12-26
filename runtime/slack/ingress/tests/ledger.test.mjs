import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

// bridge 收消息、入账、交给 Multica 和定时检查的行为。源码里的真实 Slack 标识在临时副本中换成虚构值，事件全部是虚构的；
// Multica 命令行换成内存里的替身，不起子进程。
const here = path.dirname(fileURLToPath(import.meta.url));
const payloadDir = fileURLToPath(new URL('../payload/', import.meta.url));
const sourceDir = fs.mkdtempSync(path.join(here, '.bridge-code-'));
after(() => fs.rmSync(sourceDir, { recursive: true, force: true }));
const rawBridge = fs.readFileSync(path.join(payloadDir, 'bridge.mjs'), 'utf8');
const sourceIds = [...new Set(rawBridge.match(/\b[CDSU][A-Z0-9]{8,}\b/g) || [])].sort();
const testBridge = rawBridge.replace(/\b[CDSU][A-Z0-9]{8,}\b/g, (id) => id[0] + 'FAKE' + String(sourceIds.indexOf(id)).padStart(6, '0'));
fs.writeFileSync(path.join(sourceDir, 'bridge.mjs'), testBridge);
for (const name of ['multica.mjs', 'items.mjs', 'owner-channel.mjs', 'guard.mjs', 'feishu-meeting.mjs', 'home-tab.mjs']) fs.copyFileSync(path.join(payloadDir, name), path.join(sourceDir, name));
const { createBridge } = await import(pathToFileURL(path.join(sourceDir, 'bridge.mjs')));
const { openItems } = await import(pathToFileURL(path.join(sourceDir, 'items.mjs')));

// 主人与助理的身份来自 config.json 的 owner 段；测试用虚构 ID，名字沿用线上实例便于读断言。
const OWNER = 'UFAKEOWNER1';
const ASSISTANT_BOT = 'UFAKESIRI01';
const SELF_DM = 'DFAKESELF01';
const IGNORED_BOT = 'UFAKEIGNOR1';
const OWNER_CONFIG = { name: 'Owner', userId: OWNER, selfDmChannel: SELF_DM, assistant: { name: 'Siri', botUserId: ASSISTANT_BOT }, ignoreMentions: [IGNORED_BOT] };
const SIRI_AGENT = '0fa4e000-0000-4000-8000-00000000a11c';
const MULTICA = { cli: '/fake/bin/multica', profile: 'fake-profile', workspaceId: 'fake-workspace', agentId: SIRI_AGENT, agentName: 'Siri' };
const MIN = 60000;
const monday10 = Date.UTC(2026, 10, 16, 2, 0); // 2026-11-16 周一 10:00（UTC+8）
const monday21 = monday10 + 11 * 60 * MIN; // 同一天 21:00，下班之后

function fixture(t, ledger = {}, { users = {}, multicaFail = () => false, extraCli = null, replies = null, reactionError = () => null } = {}) {
  const root = fs.mkdtempSync(path.join(here, '.bridge-fake-'));
  const baseDir = path.join(root, 'slack-bridge');
  fs.mkdirSync(baseDir);
  const writeConfig = (value, { multica = true } = {}) => fs.writeFileSync(path.join(baseDir, 'config.json'), JSON.stringify({ owner: OWNER_CONFIG, ledger: value, ...(multica ? { multica: MULTICA } : {}) }));
  writeConfig(ledger);
  fs.writeFileSync(path.join(baseDir, 'secrets.json'), JSON.stringify({ SLACK_APP_TOKEN: 'fake-app-token', SLACK_USER_TOKEN: 'fake-user-token', SLACK_BOT_TOKEN: 'fake-bot-token' }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const clock = { t: monday10 };
  const lookups = [], logs = [], posts = [], cliCalls = [], reactions = [], updates = [], removals = [], modals = [], sessions = [];
  const dbFile = path.join(baseDir, 'items.sqlite');
  const rows = () => {
    const store = openItems(dbFile);
    try { return store.list(); } finally { store.closeDb(); }
  };
  // 每次成功交给 Multica 记一条：原因、建任务还是评论、哪条任务、哪几件事。
  const wakes = [];
  const ref = (row) => ({ id: row.id, channel: row.channel, ts: row.message_ts, thread_ts: row.thread_ts, requester_kind: row.requester_kind, entry: row.entry });
  const onLog = (line) => {
    logs.push(line);
    if (!line.startsWith('[bridge-event] ')) return;
    const event = JSON.parse(line.slice('[bridge-event] '.length));
    if (event.stage !== 'delivered') return;
    const all = rows();
    wakes.push({ trigger_reason: event.reason, action: event.action, task: event.task, items: event.items.map((id) => ref(all.find((r) => r.id === id))) });
  };
  // Multica 命令行的替身：任务存在内存里。
  const tasks = new Map();
  // 正在跑的任务：评论带 --steer-active 时插进那一轮，`issue runs --active` 报它有运行。
  const running = new Set();
  let taskSeq = 0;
  const runCli = async (file, args, input) => {
    cliCalls.push({ file, args, input });
    if (multicaFail(cliCalls.length)) return { code: 1, stdout: '', stderr: 'synthetic failure from fake-user-token' };
    const [noun, verb, ...rest] = args.slice(4);
    if (noun === 'issue' && verb === 'create') {
      const id = `00000000-0000-4000-8000-${String(++taskSeq).padStart(12, '0')}`;
      tasks.set(id, { id, status: 'todo', updated_at: new Date(clock.t).toISOString(), title: rest[rest.indexOf('--title') + 1], assignee: rest[rest.indexOf('--assignee-id') + 1], description: input, comments: [] });
      return { code: 0, stdout: JSON.stringify({ id, identifier: `SIRI-${taskSeq}` }) };
    }
    if (noun === 'issue' && verb === 'get') {
      const task = tasks.get(rest[0]);
      return task ? { code: 0, stdout: JSON.stringify(task) } : { code: 1, stdout: '', stderr: 'The requested resource was not found.' };
    }
    if (noun === 'issue' && verb === 'comment' && rest[0] === 'add') {
      const task = tasks.get(rest[1]);
      if (!task) return { code: 1, stdout: '', stderr: 'not found' };
      task.comments.push(input);
      task.updated_at = new Date(clock.t).toISOString();
      const status = rest.includes('--steer-active') && running.has(task.id) ? 'steered' : 'queued';
      return { code: 0, stdout: `Comment added to issue ${task.id}.\n${JSON.stringify({ id: `c${cliCalls.length}`, trigger_outcomes: [{ target_type: 'agent', target_id: SIRI_AGENT, status, reason_code: status }] })}` };
    }
    if (noun === 'issue' && verb === 'runs') {
      return { code: 0, stdout: JSON.stringify(running.has(rest[0]) ? [{ id: 'run-fake-1', status: 'running' }] : []) };
    }
    const extra = extraCli?.(noun, verb, rest, input);
    if (extra) return extra;
    return { code: 1, stdout: '', stderr: 'unknown command' };
  };
  let postSeq = 0;
  const fetch = async (url, options = {}) => {
    lookups.push(url);
    // bot 通道：bot 私聊是 DFAKEBOT01。
    if (url.endsWith('/conversations.open')) return { json: async () => ({ ok: true, channel: { id: 'DFAKEBOT01' } }) };
    if (url.endsWith('/reactions.add')) {
      const body = JSON.parse(options.body);
      // 替身里 bot 不在的会话由 reactionError 给出 Slack 的错误，这样的调用不算加上了。
      const error = reactionError(body.channel, options.headers.Authorization);
      if (error) return { json: async () => ({ ok: false, error }) };
      reactions.push({ ...body, token: options.headers.Authorization });
      return { json: async () => ({ ok: true }) };
    }
    if (url.endsWith('/reactions.remove')) {
      removals.push({ ...JSON.parse(options.body), token: options.headers.Authorization });
      return { json: async () => ({ ok: true }) };
    }
    if (url.endsWith('/chat.update')) {
      const body = JSON.parse(options.body);
      const md = body.blocks?.find((b) => b.type === 'markdown')?.text ?? body.markdown_text ?? body.text;
      updates.push({ ...body, text: md });
      return { json: async () => ({ ok: true }) };
    }
    if (url.includes('/agents.sessions.')) {
      const body = JSON.parse(options.body);
      sessions.push({ method: url.split('/').pop(), ...body, token: options.headers.Authorization });
      return { json: async () => ({ ok: true, status: body.status, title: body.title }) };
    }
    if (url.endsWith('/views.open')) {
      const body = JSON.parse(options.body);
      modals.push(body);
      return { json: async () => ({ ok: true }) };
    }
    if (url.endsWith('/chat.getPermalink')) return { json: async () => ({ ok: true, permalink: 'https://slack.invalid/fake-permalink' }) };
    if (url.endsWith('/chat.postMessage')) {
      const body = JSON.parse(options.body);
      const ts = `${700 + ++postSeq}.1`;
      // 发给 Owner 的主楼是 blocks[0].text，普通消息是 markdown_text 或 text；断言统一看 text。
      const md = body.blocks?.find((b) => b.type === 'markdown')?.text ?? body.markdown_text ?? body.text;
      posts.push({ ...body, text: md, ts, token: options.headers.Authorization });
      return { json: async () => ({ ok: true, ts, channel: body.channel }) };
    }
    if (url.includes('users.info')) {
      const id = new URL(url).searchParams.get('user');
      // 没有特别指定的用户，以及 Owner 本人，都在同一个虚构的 workspace 里。
      const user = users[id];
      return { json: async () => (user === null ? { ok: false } : { ok: true, user: { id, team_id: 'TFAKEHOME', ...user } }) };
    }
    if (url.includes('conversations.replies')) {
      const params = new URL(url).searchParams;
      const messages = replies ? replies(params.get('channel'), params.get('ts')) : [{ ts: '100.0', thread_ts: '100.0' }];
      return { json: async () => (messages ? { ok: true, messages } : { ok: false, error: 'thread_not_found' }) };
    }
    return { json: async () => ({ ok: false }) };
  };
  const options = {
    baseDir, env: {}, fetch, now: () => clock.t, runCli,
    logger: { log: (...args) => onLog(args.join(' ')), error: (...args) => logs.push(args.join(' ')) },
    WebSocket: class { addEventListener() {} },
  };
  const withStore = (fn) => {
    const store = openItems(dbFile, { now: () => clock.t });
    try { return fn(store); } finally { store.closeDb(); }
  };
  let seq = 0;
  // asBot：这条事件是以 bot 的身份投递的（只有 bot 看得见的私聊）。
  const deliver = async (bridge, event, { asBot = false } = {}) => {
    const acks = [];
    const ws = { send: () => acks.push(fs.existsSync(dbFile) && fs.statSync(dbFile).isFile() ? rows().length : 0) };
    const authorizations = [{ team_id: 'TFAKE', user_id: asBot ? 'UFAKEBOTUSER' : OWNER, is_bot: asBot }];
    await bridge.handleSocketMessage(JSON.stringify({ type: 'events_api', envelope_id: `EnFake${++seq}`, payload: { event_id: `EvFake${seq}`, team_id: 'TFAKE', authorizations, event } }), ws);
    return acks;
  };
  const interact = async (bridge, payload) => {
    const acks = [];
    const ws = { send: (msg) => acks.push(JSON.parse(msg)) };
    await bridge.handleSocketMessage(JSON.stringify({ type: 'interactive', envelope_id: `EnInt${++seq}`, payload }), ws);
    return acks;
  };
  return { root, baseDir, dbFile, clock, wakes, tasks, running, cliCalls, lookups, logs, posts, reactions, updates, removals, modals, sessions, options, rows, withStore, deliver, interact, writeConfig, bridge: createBridge(options) };
}

const mention = (ts, extra = {}) => ({ type: 'message', channel: 'CFAKECHAN1', channel_type: 'channel', user: 'UFAKEASKER', text: `<@${OWNER}> please look at this`, ts, event_ts: ts, ...extra });
const dm = (ts, extra = {}) => ({ type: 'message', channel: 'DFAKEDM001', channel_type: 'im', user: 'UFAKEASKER', text: 'synthetic direct message', ts, event_ts: ts, ...extra });
const eyes = (ts, extra = {}) => ({ type: 'reaction_added', reaction: 'eyes', user: OWNER, item: { type: 'message', channel: 'CFAKECHAN1', ts }, item_user: 'UFAKEASKER', event_ts: '900.0', ...extra });

test('a message that mentions Owner is on the ledger before Slack is acknowledged, then gets a Multica task of its own, assigned to Siri', async (t) => {
  const f = fixture(t);
  const acks = await f.deliver(f.bridge, mention('200.1', { thread_ts: '200.0' }));
  assert.deepEqual(acks, [1], 'the row must exist when the envelope is acknowledged');
  assert.equal(f.wakes.length, 1);
  const wake = f.wakes[0];
  assert.deepEqual([wake.trigger_reason, wake.action], ['direct_mention', 'create']);
  assert.deepEqual(wake.items.map((i) => [i.id, i.thread_ts, i.requester_kind]), [[f.rows()[0].id, '200.0', 'member']]);
  const task = f.tasks.get(wake.task);
  assert.equal(task.assignee, SIRI_AGENT);
  assert.ok(task.description.includes('`CFAKECHAN1:200.0`') && task.description.includes(`#${f.rows()[0].id} @Owner`));
  assert.ok(!task.description.includes('please look at this'), 'message text stays in Slack; Siri reads it there');
  assert.deepEqual(f.cliCalls[0].args.slice(0, 4), ['--profile', 'fake-profile', '--workspace-id', 'fake-workspace']);
  const row = f.rows()[0];
  assert.equal(row.conversation, 'CFAKECHAN1:200.0');
  assert.equal(row.lane, 'immediate');
  assert.equal(row.woken_at, f.clock.t);
  assert.equal(row.sub_session, wake.task);
  assert.equal(row.woken_agent, 'siri');
});

test('a later mention in the same conversation goes to the same task as a comment at once, even while it is being handled; a cancelled task is replaced', async (t) => {
  const f = fixture(t);
  await f.deliver(f.bridge, mention('205.1', { thread_ts: '205.0' }));
  await f.deliver(f.bridge, mention('205.2', { thread_ts: '205.0' }));
  const [first, second] = f.wakes;
  assert.deepEqual([second.action, second.task], ['comment', first.task]);
  assert.equal(f.rows()[1].lane, 'immediate', 'the first item is still open, but the task exists, so nothing waits for the batch');
  const comment = f.tasks.get(first.task).comments[0];
  assert.ok(comment.startsWith(`[@Siri](mention://agent/${SIRI_AGENT})`), 'the comment names Siri so it is woken');
  assert.ok(comment.includes(`#${f.rows()[1].id} @Owner`));
  f.tasks.get(first.task).status = 'cancelled';
  await f.deliver(f.bridge, mention('205.3', { thread_ts: '205.0' }));
  assert.equal(f.wakes[2].action, 'create');
  assert.notEqual(f.wakes[2].task, first.task);
  await f.deliver(f.bridge, mention('205.4', { thread_ts: '205.0' }));
  assert.deepEqual([f.wakes[3].action, f.wakes[3].task], ['comment', f.wakes[2].task]);
});

test('a later message is added to the turn that is running instead of waiting behind it; with nothing running it starts a new turn as before', async (t) => {
  const f = fixture(t);
  await f.deliver(f.bridge, mention('207.1', { thread_ts: '207.0' }));
  const task = f.wakes[0].task;
  f.running.add(task);
  await f.deliver(f.bridge, mention('207.2', { thread_ts: '207.0' }));
  assert.deepEqual([f.wakes[1].action, f.wakes[1].task], ['steer', task]);
  assert.ok(f.cliCalls.at(-1).args.includes('--steer-active'), 'the comment asks to be added to the running turn');
  assert.equal(f.tasks.get(task).comments.length, 1, 'one comment, not a second one behind it');
  f.running.delete(task);
  await f.deliver(f.bridge, mention('207.3', { thread_ts: '207.0' }));
  assert.deepEqual([f.wakes[2].action, f.wakes[2].task], ['comment', task]);
  assert.ok(f.cliCalls.at(-1).args.includes('--steer-active'), 'the same call; the command line posts a normal comment when nothing is running');
});

test('a look-back does not disturb a task that still has a run; it is looked at again on the next slot', async (t) => {
  const f = fixture(t);
  await f.deliver(f.bridge, mention('291.1'));
  const id = f.rows()[0].id;
  const task = f.wakes[0].task;
  f.withStore((store) => store.dispatch(id, 'fake-session', f.clock.t + 20 * MIN));
  const start = f.clock.t;
  f.running.add(task);
  f.clock.t = start + 20 * MIN;
  await f.bridge.scanLedger();
  assert.equal(f.wakes.length, 1, 'nothing is delivered while the run is in flight');
  assert.equal(f.tasks.get(task).comments.length, 0);
  assert.ok(f.logs.some((line) => line.includes('"stage":"lookback_skipped"')), 'the skip is traced');
  f.running.delete(task);
  f.clock.t = start + 30 * MIN;
  await f.bridge.scanLedger();
  assert.deepEqual([f.wakes.length, f.wakes[1].trigger_reason, f.wakes[1].action], [2, 'lookback', 'comment']);
  assert.deepEqual([f.cliCalls.at(-1).args[5], f.cliCalls.at(-1).args.includes('--steer-active')], ['comment', false], 'a look-back is never added to a running turn');
});

test('a plain direct-message conversation keeps its task for a day; after a day without activity it gets a new one', async (t) => {
  const f = fixture(t, { entries: ['mention', 'dm'] });
  f.clock.t = monday21;
  await f.bridge.scanLedger();
  await f.deliver(f.bridge, dm('206.1'));
  f.clock.t += 15 * MIN;
  await f.bridge.scanLedger();
  await f.deliver(f.bridge, dm('206.2'));
  f.clock.t += 15 * MIN;
  await f.bridge.scanLedger();
  assert.deepEqual(f.wakes.map((w) => w.action), ['create', 'comment']);
  f.clock.t += 25 * 60 * MIN;
  await f.deliver(f.bridge, dm('206.3'));
  f.clock.t += 15 * MIN;
  await f.bridge.scanLedger();
  assert.equal(f.wakes[2].action, 'create');
  assert.notEqual(f.wakes[2].task, f.wakes[0].task);
});

test('the same message delivered again, even after a restart, is not processed twice', async (t) => {
  const f = fixture(t);
  await f.deliver(f.bridge, mention('201.1'));
  await f.deliver(f.bridge, mention('201.1'));
  const restarted = createBridge(f.options);
  await f.deliver(restarted, mention('201.1'));
  assert.equal(f.rows().length, 1);
  assert.equal(f.wakes.length, 1);
});

test('requesters are tagged as member, external, bot (via eyes) or unknown; untrusted bot mentions are filtered out', async (t) => {
  // 共享频道里的外部用户：is_stranger 为假，只有所属 workspace 不同。
  const f = fixture(t, { entries: ['mention', 'eyes'] }, { users: { UFAKEAPP: { is_bot: true }, UFAKEGUEST: { is_restricted: true }, UFAKECONNECT: { team_id: 'TFAKEOTHER', is_stranger: false }, UFAKEGONE: null } });
  await f.deliver(f.bridge, mention('210.1', { user: 'UFAKEGUEST' }));
  await f.deliver(f.bridge, mention('211.1', { user: 'UFAKECONNECT' }));
  // 未在 trustedBots 里的 bot @Owner 默认不触发；主人主动点 :eyes: 仍会入账并记为 bot。
  await f.deliver(f.bridge, mention('212.1', { user: 'UFAKEAPP', bot_id: 'BFAKE', subtype: 'bot_message' }));
  await f.deliver(f.bridge, mention('212.2', { user: 'UFAKEAPP', bot_id: 'BFAKE' }));
  await f.deliver(f.bridge, { type: 'reaction_added', reaction: 'eyes', user: OWNER, item_user: 'UFAKEAPP', item: { type: 'message', channel: 'CFAKECHAN1', ts: '212.3' }, event_ts: '212.4' });
  await f.deliver(f.bridge, mention('213.1', { user: 'UFAKEGONE' }));
  await f.deliver(f.bridge, mention('214.1'));
  assert.deepEqual(f.wakes.map((w) => w.items[0].requester_kind), ['external', 'external', 'bot', 'unknown', 'member']);
  assert.deepEqual(f.rows().map((r) => r.requester_kind), ['external', 'external', 'bot', 'unknown', 'member']);
});

test('the requester\'s Slack job title goes into the ledger and the task, so the assistant can write for that reader', async (t) => {
  const f = fixture(t, {}, { users: { UFAKECSM: { profile: { title: '  Customer Success Manager  ' } } } });
  await f.deliver(f.bridge, mention('218.1', { user: 'UFAKECSM' }));
  await f.deliver(f.bridge, mention('218.2'));
  assert.deepEqual(f.rows().map((r) => r.requester_title), ['Customer Success Manager', null]);
  const [csm, plain] = [...f.tasks.values()].map((task) => task.description);
  assert.ok(csm.includes('请求方 UFAKECSM（member，Customer Success Manager）'));
  assert.ok(/请求方 \S+（member）/.test(plain), 'no title, no extra text');
});

test('an app posting with a member\'s own user token counts as that member; untrusted pure bots and bots without a user are filtered out on mention', async (t) => {
  const f = fixture(t, {}, { users: { UFAKEBOTUSER: { is_bot: true }, UFAKECONNECT: { team_id: 'TFAKEOTHER' } } });
  await f.deliver(f.bridge, mention('216.1', { user: 'UFAKEMEMBER', bot_id: 'BFAKE' }));
  await f.deliver(f.bridge, mention('216.2', { user: 'UFAKEBOTUSER', bot_id: 'BFAKE', subtype: 'bot_message' }));
  await f.deliver(f.bridge, mention('216.3', { user: undefined, bot_id: 'BFAKE', subtype: 'bot_message' }));
  await f.deliver(f.bridge, mention('216.5', { user: 'UFAKEBOTUSER', bot_id: 'BFAKE' }));
  await f.deliver(f.bridge, mention('216.4', { user: 'UFAKECONNECT', bot_id: 'BFAKE' }));
  assert.deepEqual(f.rows().map((r) => [r.message_ts, r.requester_kind]), [['216.1', 'member'], ['216.4', 'external']]);
  assert.equal(f.wakes.length, 2);
});

test('a bot on the trusted list counts as a member; other bots are filtered out on mention', async (t) => {
  const f = fixture(t, { entries: ['mention'], trustedBots: ['UFAKETRUSTED', 'BFAKETRUSTED'] }, { users: { UFAKETRUSTED: { is_bot: true }, UFAKEBOTUSER: { is_bot: true } } });
  await f.deliver(f.bridge, mention('217.1', { user: 'UFAKETRUSTED', bot_id: 'BFAKEOTHER', subtype: 'bot_message' }));
  await f.deliver(f.bridge, mention('217.2', { user: undefined, bot_id: 'BFAKETRUSTED', subtype: 'bot_message' }));
  await f.deliver(f.bridge, mention('217.3', { user: 'UFAKEBOTUSER', bot_id: 'BFAKE', subtype: 'bot_message' }));
  await f.deliver(f.bridge, mention('217.4', { user: 'UFAKEBOTUSER', bot_id: 'BFAKE' }));
  assert.deepEqual(f.rows().map((r) => [r.message_ts, r.requester_kind]), [['217.1', 'member'], ['217.2', 'member']]);
  assert.equal(f.wakes.length, 2);
});

test("nobody is called a member when Owner's own workspace cannot be read", async (t) => {
  const f = fixture(t, {}, { users: { [OWNER]: null } });
  await f.deliver(f.bridge, mention('215.1'));
  assert.equal(f.wakes[0].items[0].requester_kind, 'unknown');
  assert.equal(f.rows()[0].requester_kind, 'unknown');
});

test('direct messages are picked up only outside working hours and only when the entry is on; they never wake one by one and go out as one batch', async (t) => {
  const f = fixture(t, { entries: ['mention'] });
  f.clock.t = monday21;
  await f.deliver(f.bridge, dm('230.1'));
  assert.equal(f.rows().length, 0, 'the entry is off');
  f.writeConfig({ entries: ['mention', 'dm', 'eyes'] });
  f.clock.t = monday10;
  await f.deliver(f.bridge, dm('230.2'));
  assert.equal(f.rows().length, 0, 'during working hours Owner reads his own direct messages');
  // 工作时间里 Owner 要助理接手，就在那条私聊上加 eyes。
  await f.deliver(f.bridge, eyes('230.2', { item: { type: 'message', channel: 'DFAKEDM001', ts: '230.2' } }));
  assert.deepEqual(f.rows().map((r) => r.entry), ['eyes']);
  assert.equal(f.wakes.length, 1);
  f.clock.t = monday21;
  await f.bridge.scanLedger();
  for (const ts of ['231.1', '231.2', '231.3']) await f.deliver(f.bridge, dm(ts));
  await f.deliver(f.bridge, dm('232.1', { channel: 'DFAKEDM002', user: 'UFAKEOTHER' }));
  await f.deliver(f.bridge, dm('234.1', { bot_id: 'BFAKE', subtype: 'bot_message' }));
  await f.deliver(f.bridge, dm('235.1', { channel: SELF_DM }));
  const direct = () => f.rows().filter((r) => r.entry === 'dm');
  assert.equal(direct().length, 4);
  assert.equal(f.wakes.length, 1);
  assert.deepEqual([...new Set(direct().map((r) => r.conversation))], ['DFAKEDM001', 'DFAKEDM002']);
  f.clock.t += 14 * MIN;
  await f.bridge.scanLedger();
  assert.equal(f.wakes.length, 1, 'nothing goes out before the batch interval has passed');
  f.clock.t += 1 * MIN;
  await f.bridge.scanLedger();
  // 一批按对话分开交：每个私聊各交给自己的任务，一个私聊里的几条一起交。
  assert.deepEqual(f.wakes.slice(1).map((w) => [w.trigger_reason, w.action, w.items.length]), [['batch', 'create', 3], ['batch', 'create', 1]]);
  assert.notEqual(f.wakes[1].task, f.wakes[2].task);
  await f.bridge.scanLedger();
  assert.equal(f.wakes.length, 3);
});

test('a direct message that mentions Owner is a mention like in a channel: it wakes the assistant at once, in or out of working hours', async (t) => {
  const f = fixture(t, { entries: ['mention', 'dm'] });
  await f.deliver(f.bridge, dm('238.1', { text: `<@${OWNER}> can you check this for me` }));
  f.clock.t = monday21;
  await f.deliver(f.bridge, dm('239.1', { channel: 'DFAKEDM002', user: 'UFAKEOTHER', text: `<@${OWNER}> and this one` }));
  assert.deepEqual(f.rows().map((r) => [r.entry, r.lane]), [['mention', 'immediate'], ['mention', 'immediate']]);
  assert.deepEqual(f.wakes.map((w) => w.trigger_reason), ['direct_mention', 'direct_mention']);
});

test('direct messages Owner answers himself before the assistant is woken are settled as notices without waking it', async (t) => {
  const f = fixture(t, { entries: ['mention', 'dm'] });
  f.clock.t = monday21;
  await f.bridge.scanLedger();
  for (const ts of ['236.1', '236.2']) await f.deliver(f.bridge, dm(ts));
  await f.deliver(f.bridge, dm('237.1', { channel: 'DFAKEDM002', user: 'UFAKEOTHER' }));
  // 助理替 Owner 发出的回复不算 Owner 自己回了话。
  await f.deliver(f.bridge, dm('236.3', { user: OWNER, text: "noted\n✦ Owner's Siri" }));
  assert.deepEqual(f.rows().map((r) => r.status), ['new', 'new', 'new']);
  await f.deliver(f.bridge, dm('236.4', { user: OWNER, text: 'I will take a look tomorrow' }));
  await f.deliver(f.bridge, dm('236.5'));
  assert.deepEqual(f.rows().map((r) => [r.message_ts, r.status, r.outcome]), [
    ['236.1', 'done', 'fyi'], ['236.2', 'done', 'fyi'], ['237.1', 'new', null], ['236.5', 'new', null],
  ]);
  f.clock.t += 15 * MIN;
  await f.bridge.scanLedger();
  assert.deepEqual(f.wakes.flatMap((w) => w.items.map((i) => i.ts)), ['237.1', '236.5'], 'only what Owner has not answered reaches the assistant');
  // 已经叫醒过的事由助理处理，Owner 之后再回话不改它。
  await f.deliver(f.bridge, dm('236.6', { user: OWNER, text: 'thanks' }));
  assert.equal(f.rows().find((r) => r.message_ts === '236.5').status, 'new');
});

test("Owner's eyes hand a message to the assistant once; a message already on the ledger is not started again", async (t) => {
  const f = fixture(t, { entries: ['mention', 'eyes'] });
  const acks = await f.deliver(f.bridge, eyes('100.5'));
  assert.deepEqual(acks, [1]);
  assert.equal(f.wakes.length, 1);
  assert.equal(f.wakes[0].trigger_reason, 'owner_eyes');
  assert.equal(f.wakes[0].items[0].thread_ts, '100.0');
  assert.equal(f.rows()[0].conversation, 'CFAKECHAN1:100.0');
  await f.deliver(f.bridge, eyes('100.5', { event_ts: '901.0' }));
  await f.deliver(f.bridge, mention('240.1'));
  await f.deliver(f.bridge, eyes('240.1'));
  assert.equal(f.rows().length, 2);
  assert.equal(f.wakes.length, 2);
  await f.deliver(f.bridge, eyes('241.1', { user: 'UFAKEASKER' }));
  await f.deliver(f.bridge, eyes('242.1', { reaction: 'thumbsup' }));
  assert.equal(f.rows().length, 2);
});

test('a hand-over that does not get through leaves the item for the next batch, and nothing from the command line reaches the log', async (t) => {
  const f = fixture(t, {}, { multicaFail: (n) => n === 1 });
  await f.deliver(f.bridge, mention('250.1'));
  assert.equal(f.wakes.length, 0);
  assert.equal(f.rows()[0].woken_at, null);
  assert.equal(f.rows()[0].lane, 'batch');
  assert.ok(f.logs.some((line) => line.includes('deliver_failed') && line.includes('MULTICA_FAILED')));
  assert.ok(f.logs.every((line) => !line.includes('fake-user-token') && !line.includes('synthetic failure')));
  await f.bridge.scanLedger();
  assert.deepEqual(f.wakes.map((w) => [w.trigger_reason, w.action]), [['batch', 'create']]);
  assert.notEqual(f.rows()[0].woken_at, null);
});

test("an unusable ledger loses nothing silently: Owner is told which message was not handed over", async (t) => {
  const f = fixture(t, { ownerChannel: 'slack_bot' });
  fs.mkdirSync(f.dbFile);
  const acks = await f.deliver(f.bridge, mention('260.1'));
  assert.equal(acks.length, 0, 'unusable ledger withholds Socket Mode ACK so Slack retries');
  assert.equal(f.wakes.length, 0);
  assert.ok(f.logs.some((line) => line.includes('LEDGER_OPEN_FAILED')));
  assert.ok(f.posts.some((p) => p.text.includes('账本不可用') && p.text.includes('CFAKECHAN1') && p.text.includes('260.1')));
});

test("only the configured entries reach the bot; keywords, thread follow-ups and Owner's own messages do not", async (t) => {
  const f = fixture(t);
  await f.deliver(f.bridge, mention('270.1', { thread_ts: '270.0' }));
  // 同一个 thread 里没有 @ 的后续发言、带关键词的消息、Owner 自己的发言，以及没有放开的 DM 和 eyes。
  await f.deliver(f.bridge, mention('270.2', { thread_ts: '270.0', text: 'a follow-up without a mention' }));
  await f.deliver(f.bridge, mention('271.1', { text: 'siri, the team app build is failing, please fix' }));
  await f.deliver(f.bridge, mention('272.1', { user: OWNER, text: 'siri please take this one' }));
  await f.deliver(f.bridge, dm('273.1', { text: 'please review https://github.invalid/fake/repo/pull/1' }));
  await f.deliver(f.bridge, eyes('274.1'));
  assert.deepEqual(f.rows().map((r) => r.message_ts), ['270.1']);
  assert.equal(f.wakes.length, 1);
  assert.ok(f.lookups.every((url) => url.includes('users.info')), 'ignored events make no Slack lookups');
});

test('without the Multica settings nothing is handed over and the item waits; the next batch hands it over once they are back', async (t) => {
  const f = fixture(t, { entries: ['mention', 'eyes'] });
  f.writeConfig({ entries: ['mention', 'eyes'] }, { multica: false });
  await f.deliver(f.bridge, eyes('100.5'));
  assert.equal(f.rows().length, 1);
  assert.equal(f.wakes.length, 0);
  assert.equal(f.cliCalls.length, 0);
  assert.equal(f.rows()[0].lane, 'batch');
  f.writeConfig({ entries: ['mention', 'eyes'] });
  f.clock.t += 15 * MIN;
  await f.bridge.scanLedger();
  assert.deepEqual(f.wakes.map((w) => [w.trigger_reason, w.action]), [['batch', 'create']]);
});

test('the bridge does not start without the Multica settings', async (t) => {
  const f = fixture(t);
  f.writeConfig({}, { multica: false });
  assert.equal(await f.bridge.start(), 1);
  assert.ok(f.logs.some((line) => line.includes('MULTICA_CONFIG_MISSING')));
  assert.ok(f.lookups.every((url) => !url.includes('apps.connections.open')), 'Slack is not connected');
});

test('an item nobody decided on is woken again once on its task, then Owner is reminded once after two working hours', async (t) => {
  const f = fixture(t, { rewakeMinutes: 30, ownerChannel: 'slack_bot' });
  await f.deliver(f.bridge, mention('280.1'));
  f.clock.t += 29 * MIN;
  await f.bridge.scanLedger();
  assert.equal(f.wakes.length, 1);
  f.clock.t += 1 * MIN;
  await f.bridge.scanLedger();
  assert.deepEqual(f.wakes.map((w) => [w.trigger_reason, w.action]), [['direct_mention', 'create'], ['rewake', 'comment']]);
  assert.ok(f.tasks.get(f.wakes[0].task).comments[0].includes('一直没有结局'));
  f.clock.t += 60 * MIN;
  await f.bridge.scanLedger();
  assert.equal(f.wakes.length, 2, 're-wake happens once');
  assert.equal(f.posts.length, 0);
  f.clock.t += 60 * MIN;
  await f.bridge.scanLedger();
  assert.equal(f.posts.length, 1);
  assert.match(f.posts[0].text, /^\*\*⏰ 提醒：叫了助理两次都没有结局，需要你看一下/);
  f.clock.t += 600 * MIN;
  await f.bridge.scanLedger();
  assert.deepEqual([f.wakes.length, f.posts.length], [2, 1], 'one reminder per item');
});

test('work handed to a sub-session is looked at on the Fibonacci schedule until it is closed', async (t) => {
  const f = fixture(t);
  await f.deliver(f.bridge, mention('290.1'));
  const id = f.rows()[0].id;
  f.withStore((store) => store.dispatch(id, 'fake-session', f.clock.t + 20 * MIN));
  const start = f.clock.t;
  const seen = [];
  for (let minute = 1; minute <= 75; minute++) {
    f.clock.t = start + minute * MIN;
    const before = f.wakes.length;
    await f.bridge.scanLedger();
    if (f.wakes.length > before) seen.push(minute);
  }
  assert.deepEqual(seen, [20, 30, 40, 60]);
  assert.ok(f.wakes.slice(1).every((w) => w.trigger_reason === 'lookback' && w.action === 'comment' && w.task === f.wakes[0].task && w.items[0].id === id),
    'look-backs go to the conversation task, not to whatever session the work was handed to');
  f.withStore((store) => store.close(id));
  f.clock.t += 300 * MIN;
  await f.bridge.scanLedger();
  assert.equal(f.wakes.length, 5);
});

test('items waiting on Owner are reminded once at their time, without waking the assistant', async (t) => {
  const f = fixture(t, { ownerChannel: 'slack_bot' });
  await f.deliver(f.bridge, mention('300.1'));
  const id = f.rows()[0].id;
  f.withStore((store) => store.setOutcome(id, 'manual', { remindAt: f.clock.t + 120 * MIN }));
  f.clock.t += 119 * MIN;
  await f.bridge.scanLedger();
  assert.equal(f.posts.length, 0);
  f.clock.t += 1 * MIN;
  await f.bridge.scanLedger();
  assert.match(f.posts[0].text, new RegExp(`^\\*\\*⏰ 提醒：还在等你处理[^\\n]*\\*\\*\\n[^\\n]*#${id}`));
  f.clock.t += 500 * MIN;
  await f.bridge.scanLedger();
  assert.deepEqual([f.posts.length, f.wakes.length], [1, 1]);
});

test('without the bot channel there is no brief and no reminder, and nothing wakes the assistant for them', async (t) => {
  const f = fixture(t, { briefAt: '09:00' });
  await f.deliver(f.bridge, mention('305.1'));
  f.withStore((store) => store.setOutcome(f.rows()[0].id, 'manual', { remindAt: f.clock.t - MIN }));
  await f.bridge.scanLedger();
  assert.deepEqual([f.posts.length, f.wakes.length], [0, 1]);
  assert.equal(f.rows()[0].reminded, 0, 'the reminder is kept until there is a channel to send it on');
});

test("Owner mentioning himself hands that message over at once, in a thread or in his own DM; nothing else in his own DM counts", async (t) => {
  const f = fixture(t, { entries: ['mention', 'dm', 'eyes', 'self'] });
  // 在别人的 thread 里 @自己：立即唤醒，对话是那个 thread，请求方是 Owner 本人。
  await f.deliver(f.bridge, mention('280.1', { user: OWNER, thread_ts: '280.0', text: `<@${OWNER}> reply to this for me` }));
  assert.equal(f.wakes.length, 1);
  assert.equal(f.wakes[0].trigger_reason, 'owner_self_mention');
  assert.equal(f.wakes[0].items[0].requester_kind, 'owner');
  assert.equal(f.wakes[0].items[0].thread_ts, '280.0');
  // 在自 DM 里 @自己：同样立即唤醒；对话只是这一条，不是整个自 DM。
  await f.deliver(f.bridge, dm('281.1', { channel: SELF_DM, user: OWNER, text: `<@${OWNER}> check why the build failed` }));
  assert.equal(f.wakes.length, 2);
  assert.equal(f.wakes[1].items[0].id, f.rows()[1].id);
  assert.deepEqual(f.rows().map((r) => [r.entry, r.conversation]), [['self', 'CFAKECHAN1:280.0'], ['self', `${SELF_DM}:281.1`]]);
  // 自 DM 里没有 @ 的笔记、在自 DM 里加的 eyes、Owner 在别处没有 @自己 的发言、助理以 Owner 的身份发出的带标识的回复，都不入账。
  await f.deliver(f.bridge, dm('282.1', { channel: SELF_DM, user: OWNER, text: 'a private note' }));
  await f.deliver(f.bridge, eyes('282.1', { item: { type: 'message', channel: SELF_DM, ts: '282.1' }, item_user: OWNER }));
  await f.deliver(f.bridge, mention('283.1', { user: OWNER, text: 'just talking in a channel' }));
  await f.deliver(f.bridge, dm('284.1', { channel: SELF_DM, user: OWNER, thread_ts: '281.1', text: `<@${OWNER}> done\n✦ Owner's Siri` }));
  // 交办之后他在同一个 thread 里接着说的话，没有 @自己 就不算，在自 DM 里和在别处一样。
  await f.deliver(f.bridge, dm('284.2', { channel: SELF_DM, user: OWNER, thread_ts: '281.1', text: 'one more detail' }));
  await f.deliver(f.bridge, mention('284.3', { user: OWNER, thread_ts: '280.0', text: 'one more detail' }));
  assert.equal(f.rows().length, 2);
  assert.equal(f.wakes.length, 2);
  // 再 @自己 一次才是新的一件事，记在同一个对话里，直接评论到那个对话的任务上。
  await f.deliver(f.bridge, dm('284.4', { channel: SELF_DM, user: OWNER, thread_ts: '281.1', text: `<@${OWNER}> and one more thing` }));
  assert.deepEqual(f.rows().slice(2).map((r) => [r.entry, r.conversation, r.lane]), [['self', `${SELF_DM}:281.1`, 'immediate']]);
  assert.deepEqual([f.wakes[2].action, f.wakes[2].task], ['comment', f.wakes[1].task]);
});

test("Owner mentioning Siri hands a message over like mentioning himself, anywhere he is, even where the bot is not; others mentioning Siri are not heard", async (t) => {
  const f = fixture(t, { entries: ['mention', 'dm', 'eyes', 'self'] });
  // 频道里、和同事的私聊里、自 DM 里 @Siri：都立即唤醒，请求方是 Owner 本人。
  await f.deliver(f.bridge, mention('285.1', { user: OWNER, thread_ts: '285.0', text: `<@${ASSISTANT_BOT}> reply to this for me` }));
  await f.deliver(f.bridge, dm('286.1', { user: OWNER, text: `<@${ASSISTANT_BOT}> follow this up` }));
  await f.deliver(f.bridge, dm('287.1', { channel: SELF_DM, user: OWNER, text: `<@${ASSISTANT_BOT}> check the build` }));
  assert.deepEqual(f.rows().map((r) => [r.entry, r.requester_kind, r.conversation]), [
    ['self', 'owner', 'CFAKECHAN1:285.0'], ['self', 'owner', 'DFAKEDM001'], ['self', 'owner', `${SELF_DM}:287.1`],
  ]);
  assert.equal(f.wakes.length, 3);
  // 同事 @Siri 不入账；同事 @Owner 照旧。
  await f.deliver(f.bridge, mention('288.1', { text: `<@${ASSISTANT_BOT}> can you do this` }));
  assert.equal(f.rows().length, 3);
  await f.deliver(f.bridge, mention('288.2', { text: `<@${ASSISTANT_BOT}> <@${OWNER}> can you do this` }));
  assert.deepEqual(f.rows().at(-1).entry, 'mention');
});

test("with the bot channel on, Owner mentioning Siri or himself gets the bot's :eyes: on handoff, like the bot's DM; only where the bot is, never as Owner", async (t) => {
  const notIn = new Set(['DFAKEDM001', SELF_DM]);
  const f = fixture(t, { entries: ['mention', 'dm', 'eyes', 'self'], ownerChannel: 'slack_bot' }, { reactionError: (channel) => (notIn.has(channel) ? 'channel_not_found' : null) });
  await f.bridge.scanLedger();
  await f.deliver(f.bridge, mention('291.1', { user: OWNER, thread_ts: '291.0', text: `<@${ASSISTANT_BOT}> reply to this for me` }));
  assert.deepEqual(f.reactions, [{ channel: 'CFAKECHAN1', timestamp: '291.1', name: 'eyes', token: 'Bearer fake-bot-token' }]);
  assert.equal(f.rows().at(-1).eyes_by, 'bot', 'recorded as the bot\'s, so closing the item takes it off');
  // bot 不在的会话（和同事的私聊、自 DM）不加，也不改用 Owner 的账号，不算故障。
  await f.deliver(f.bridge, dm('292.1', { user: OWNER, text: `<@${ASSISTANT_BOT}> follow this up` }));
  await f.deliver(f.bridge, dm('293.1', { channel: SELF_DM, user: OWNER, text: `<@${ASSISTANT_BOT}> check the build` }));
  assert.equal(f.reactions.length, 1);
  assert.equal(f.logs.filter((l) => l.includes('Owner channel error')).length, 0);
  // 同事 @Owner 不由 bot 加。
  await f.deliver(f.bridge, mention('294.1'));
  assert.equal(f.reactions.length, 1);
  assert.equal(f.wakes.length, 4);
});

test("trustedBots mentions get the bot's :eyes: immediately on handoff (both user-id and bot-id matched), without duplicating on retry or failing outside channels", async (t) => {
  const f = fixture(t, {
    entries: ['mention'],
    ownerChannel: 'slack_bot',
    trustedBots: ['UFAKETRUSTED', 'BFAKETRUSTED'],
    rewakeMinutes: 30,
  }, {
    users: { UFAKETRUSTED: { is_bot: true }, UFAKEASKER: {} },
    reactionError: (channel) => (channel === 'CFAKEOUTSIDE' ? 'not_in_channel' : null),
  });
  await f.bridge.scanLedger();
  // user ID 命中 trustedBots（如告警 bot）：交接给 Siri 后 bot 立刻加 :eyes: 并记 eyes_by='bot'。
  await f.deliver(f.bridge, mention('294.10', { user: 'UFAKETRUSTED', bot_id: 'BFAKEOTHER', subtype: 'bot_message' }));
  // 仅 bot_id 命中 trustedBots（无 user）：同样在交接时立刻加 :eyes:。
  await f.deliver(f.bridge, mention('294.11', { user: undefined, bot_id: 'BFAKETRUSTED', subtype: 'bot_message' }));
  // bot 不在的频道：跳过加 :eyes: 且不报错。
  await f.deliver(f.bridge, mention('294.12', { channel: 'CFAKEOUTSIDE', user: 'UFAKETRUSTED', bot_id: 'BFAKEOTHER', subtype: 'bot_message' }));
  // 普通同事 @Owner：不由 bridge 抢先加 :eyes:。
  await f.deliver(f.bridge, mention('294.13', { user: 'UFAKEASKER' }));
  assert.deepEqual(
    f.reactions.map((r) => [r.channel, r.timestamp, r.name, r.token]),
    [
      ['CFAKECHAN1', '294.10', 'eyes', 'Bearer fake-bot-token'],
      ['CFAKECHAN1', '294.11', 'eyes', 'Bearer fake-bot-token'],
    ],
  );
  assert.deepEqual(
    f.rows().map((r) => [r.message_ts, r.eyes_by]),
    [['294.10', 'bot'], ['294.11', 'bot'], ['294.12', null], ['294.13', null]],
  );
  assert.equal(f.logs.filter((l) => l.includes('Owner channel error')).length, 0);
  // 重新唤醒时不重复加 :eyes:。
  f.clock.t += 31 * MIN;
  await f.bridge.scanLedger();
  assert.equal(f.reactions.length, 2);
});

test("someone else mentioning Siri is not taken on; the bot marks that message with :x:, only where the bot is", async (t) => {
  const f = fixture(t, { entries: ['mention', 'dm', 'eyes', 'self'], ownerChannel: 'slack_bot' }, { reactionError: (channel) => (channel === 'DFAKEDM001' ? 'channel_not_found' : null) });
  await f.bridge.scanLedger();
  await f.deliver(f.bridge, mention('295.1', { text: `<@${ASSISTANT_BOT}> can you do this` }));
  assert.equal(f.rows().length, 0);
  assert.equal(f.wakes.length, 0);
  assert.deepEqual(f.reactions, [{ channel: 'CFAKECHAN1', timestamp: '295.1', name: 'x', token: 'Bearer fake-bot-token' }]);
  // 同时 @了 Owner：照常按 @Owner 入账，不加 :x:。
  await f.deliver(f.bridge, mention('295.2', { text: `<@${ASSISTANT_BOT}> <@${OWNER}> can you do this` }));
  assert.deepEqual(f.rows().map((r) => r.entry), ['mention']);
  // bot 不在的私聊、bot 自己的消息、编辑、没有 @Siri 的话、Owner 本人 @Siri，都不加 :x:，也不算故障。
  await f.deliver(f.bridge, dm('295.3', { text: `<@${ASSISTANT_BOT}> follow this up` }));
  await f.deliver(f.bridge, mention('295.4', { user: 'UFAKEOTHERBOT', bot_id: 'BFAKEOTHER', text: `<@${ASSISTANT_BOT}> synthetic` }));
  await f.deliver(f.bridge, mention('295.5', { subtype: 'message_changed', text: `<@${ASSISTANT_BOT}> edited` }));
  await f.deliver(f.bridge, mention('295.6', { text: 'no mention here' }));
  await f.deliver(f.bridge, mention('295.7', { user: OWNER, text: `<@${ASSISTANT_BOT}> mine` }));
  assert.deepEqual(f.reactions.filter((r) => r.name === 'x').map((r) => r.timestamp), ['295.1']);
  assert.equal(f.logs.filter((l) => l.includes('Owner channel error')).length, 0);
  // bot 通道关掉时不加。
  const off = fixture(t, { entries: ['mention'] });
  await off.deliver(off.bridge, mention('296.1', { text: `<@${ASSISTANT_BOT}> can you do this` }));
  assert.equal(off.reactions.length, 0);
});

test('a mention of a user group Owner is in counts only for the groups listed, and is recorded apart from a direct mention', async (t) => {
  const f = fixture(t, { entries: ['mention'], mentionGroups: ['SFAKEGROUP1'] });
  await f.deliver(f.bridge, mention('289.1', { text: '<!subteam^SFAKEGROUP1|@fe-team> please look at this' }));
  await f.deliver(f.bridge, mention('289.2', { text: 'see below', blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'usergroup', usergroup_id: 'SFAKEGROUP1' }] }] }] }));
  await f.deliver(f.bridge, mention('289.3', { text: '<!subteam^SFAKEOTHER1|@other-team> please look at this' }));
  await f.deliver(f.bridge, mention('289.4', { text: `<!subteam^SFAKEGROUP1|@fe-team> <@${OWNER}> please look` }));
  assert.deepEqual(f.rows().map((r) => [r.message_ts, r.entry]), [['289.1', 'group'], ['289.2', 'group'], ['289.4', 'mention']]);
  assert.deepEqual(f.wakes.map((w) => w.trigger_reason), ['group_mention', 'group_mention', 'direct_mention']);
  assert.ok([...f.tasks.values()][0].description.includes('@Owner 所在的用户组'), 'the task says the mention was for the group, so the assistant can judge');
  // 没配置用户组时，@用户组 不入账。
  const plain = fixture(t, { entries: ['mention'] });
  await plain.deliver(plain.bridge, mention('290.1', { text: '<!subteam^SFAKEGROUP1|@fe-team> please look at this' }));
  assert.equal(plain.rows().length, 0);
});

test('without dm, nothing others say in a 1:1 or group DM is recorded, @Owner included; Owner handing it over himself still is', async (t) => {
  const f = fixture(t, { entries: ['mention', 'self'], mentionGroups: ['SFAKEGROUP1'] });
  await f.deliver(f.bridge, dm('291.1', { text: `<@${OWNER}> can you check this` }));
  await f.deliver(f.bridge, mention('291.2', { channel: 'GFAKEMPIM1', channel_type: 'mpim' }));
  await f.deliver(f.bridge, mention('291.3', { channel: 'GFAKEMPIM1', channel_type: 'mpim', text: '<!subteam^SFAKEGROUP1|@fe-team> please look' }));
  assert.equal(f.rows().length, 0, 'others in private conversations need Owner to hand the message over');
  // 频道里的 @Owner 照常入账；Owner 在私聊里 @自己 仍是交办。
  await f.deliver(f.bridge, mention('291.4'));
  await f.deliver(f.bridge, dm('291.5', { user: OWNER, text: `<@${OWNER}> look into this for me` }));
  assert.deepEqual(f.rows().map((r) => [r.message_ts, r.entry]), [['291.4', 'mention'], ['291.5', 'self']]);
  // 开了 dm 时，私聊里的 @Owner 按 @ 立即处理。
  const on = fixture(t, { entries: ['mention', 'dm'] });
  await on.deliver(on.bridge, dm('292.1', { text: `<@${OWNER}> can you check this` }));
  assert.deepEqual(on.rows().map((r) => r.entry), ['mention']);
});

test("the bridge notes when Owner himself speaks in a conversation, but not for what the assistant sends as him or for the bot's DM", async (t) => {
  const f = fixture(t, { entries: ['mention', 'self'], ownerChannel: 'slack_bot' });
  await f.bridge.scanLedger();
  const spoke = (conversation) => f.withStore((store) => store.getMeta(`owner_spoke:${conversation}`));
  await f.deliver(f.bridge, mention('291.1', { user: OWNER, thread_ts: '290.0', text: 'I am on it here' }));
  assert.equal(Number(spoke('CFAKECHAN1:290.0')), f.clock.t);
  await f.deliver(f.bridge, mention('292.1', { user: OWNER, thread_ts: '292.0', text: "synthetic\n✦ Owner's Siri" }));
  assert.equal(spoke('CFAKECHAN1:292.0'), null, 'what the assistant sends as Owner does not count');
  await f.deliver(f.bridge, toBot('293.1'));
  assert.equal(spoke(`${BOT_DM}:293.1`), null);
});

test("a question the assistant put to the requester is answered by the requester's next message in the thread, without @Owner; nobody else's counts", async (t) => {
  const f = fixture(t, { entries: ['mention'] });
  await f.deliver(f.bridge, mention('300.1'));
  const [item] = f.rows();
  f.withStore((store) => store.ask(item.id, 'which page do you mean?', f.clock.t + 60 * MIN));
  assert.equal(f.rows()[0].status, 'awaiting_requester');
  // 别人在 thread 里插话：不算回答，也不入账。
  await f.deliver(f.bridge, mention('300.2', { user: 'UFAKEOTHER', thread_ts: '300.1', text: 'not me' }));
  assert.deepEqual([f.rows().length, f.rows()[0].status, f.wakes.length], [1, 'awaiting_requester', 1]);
  // 请求方在 thread 里回答，没有 @Owner：回到处理中，交回给同一条任务。
  await f.deliver(f.bridge, mention('300.3', { thread_ts: '300.1', text: 'the edit page' }));
  assert.deepEqual([f.rows().length, f.rows()[0].status], [1, 'in_progress']);
  assert.deepEqual([f.wakes[1].trigger_reason, f.wakes[1].action, f.wakes[1].items.map((i) => i.id)], ['answered', 'comment', [item.id]]);
  assert.ok([...f.tasks.values()][0].comments.at(-1).includes('请求方回答了你的追问'));
  // 再问一次，到点没回答：叫助理回头看，说法不同。
  f.withStore((store) => store.ask(item.id, 'and which date?', f.clock.t + 10 * MIN));
  f.clock.t += 11 * MIN;
  await f.bridge.scanLedger();
  assert.equal(f.wakes.at(-1).trigger_reason, 'unanswered');
  assert.ok([...f.tasks.values()][0].comments.at(-1).includes('到时间还没有回答'));
});

test("in a channel that listens only to Owner, colleagues' mentions are ignored and Owner's own handovers still count", async (t) => {
  const f = fixture(t, { entries: ['mention', 'self'], mentionGroups: ['SFAKEGROUP1'], ownerOnlyChannels: ['CFAKECHAN1'] });
  await f.deliver(f.bridge, mention('302.1'));
  await f.deliver(f.bridge, mention('302.2', { text: '<!subteam^SFAKEGROUP1|@fe-team> look' }));
  assert.equal(f.rows().length, 0);
  await f.deliver(f.bridge, mention('302.3', { user: OWNER, text: `<@${ASSISTANT_BOT}> handle this` }));
  assert.deepEqual(f.rows().map((r) => [r.message_ts, r.entry]), [['302.3', 'self']]);
  // 别的频道照常。
  await f.deliver(f.bridge, mention('303.1', { channel: 'CFAKECHAN2' }));
  assert.equal(f.rows().length, 2);
});

test("the assistant's signature only marks a message as its own when it comes from Owner's account; a colleague quoting it is still heard", async (t) => {
  const f = fixture(t, { entries: ['mention', 'self'] });
  // 助理以 Owner 的账号发出的带标识的消息（正文或 blocks 里）不入账，哪怕里面 @ 了 Owner。
  await f.deliver(f.bridge, mention('315.1', { user: OWNER, text: `<@${OWNER}> done\n✦ Owner's Siri` }));
  await f.deliver(f.bridge, mention('315.2', { user: OWNER, text: `<@${OWNER}> done`, blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: "✦ Owner's Siri" }] }] }));
  assert.equal(f.rows().length, 0);
  // 同事引用助理的回复来追问：照常入账、唤醒。
  await f.deliver(f.bridge, mention('316.1', { text: `<@${OWNER}> the reply signed "Owner's Siri" above looks wrong` }));
  assert.deepEqual(f.rows().map((r) => [r.message_ts, r.entry]), [['316.1', 'mention']]);
  assert.equal(f.wakes.length, 1);
});

test("the assistant bot's own messages in a channel are not recorded, even when trusted; a trusted other bot's mention still is, while untrusted bots are filtered", async (t) => {
  const f = fixture(t, { entries: ['mention'], trustedBots: ['UFAKEOTHERBOT'] }, { users: { UFAKEOTHERBOT: { is_bot: true }, UFAKEUNTRUSTED: { is_bot: true } } });
  await f.deliver(f.bridge, mention('317.1', { user: ASSISTANT_BOT, bot_id: 'BFAKESIRI1', subtype: 'bot_message', text: `<@${OWNER}> synthetic result` }));
  await f.deliver(f.bridge, mention('317.2', { user: 'UFAKEUNTRUSTED', bot_id: 'BFAKEUNTRUSTED', subtype: 'bot_message', text: `<@${OWNER}> synthetic noise` }));
  assert.equal(f.rows().length, 0);
  await f.deliver(f.bridge, mention('318.1', { user: 'UFAKEOTHERBOT', bot_id: 'BFAKEOTHER', subtype: 'bot_message', text: `<@${OWNER}> synthetic review done` }));
  assert.deepEqual(f.rows().map((r) => r.message_ts), ['318.1']);
});

test('paused channels and messages sent by the assistant are not recorded', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.baseDir, 'config.json'), JSON.stringify({ owner: OWNER_CONFIG, multica: MULTICA, pausedChannels: ['CFAKEPAUSE'] }));
  fs.writeFileSync(path.join(f.baseDir, 'sent-ts.json'), JSON.stringify(['311.1']));
  await f.deliver(f.bridge, mention('310.1', { channel: 'CFAKEPAUSE' }));
  await f.deliver(f.bridge, mention('311.1'));
  await f.deliver(f.bridge, mention('313.1', { user: OWNER }));
  await f.deliver(f.bridge, mention('314.1', { subtype: 'message_changed' }));
  assert.equal(f.rows().length, 0);
  assert.equal(f.wakes.length, 0);
});

const BOT_DM = 'DFAKEBOT01';
const toBot = (ts, extra = {}) => ({ type: 'message', channel: BOT_DM, channel_type: 'im', user: OWNER, text: 'synthetic instruction', ts, event_ts: ts, ...extra });

test("with the bot channel on, whatever Owner says in the bot's DM is handed over; a reply under a notice joins the conversation the notice is about", async (t) => {
  const ledger = { entries: ['mention', 'eyes', 'self'], ownerChannel: 'slack_bot' };
  const f = fixture(t, ledger);
  await f.bridge.scanLedger(); // 认出 bot 私聊
  await f.deliver(f.bridge, toBot('300.1'));
  assert.deepEqual(f.rows().map((r) => [r.entry, r.conversation, r.lane]), [['self', `${BOT_DM}:300.1`, 'immediate']]);
  assert.equal(f.wakes[0].trigger_reason, 'owner_bot_message');
  assert.equal(f.wakes[0].items[0].requester_kind, 'owner');
  assert.ok(f.tasks.get(f.wakes[0].task).description.includes('Owner 在 bot 私聊里说的'));
  // 交给 Siri 之后，bot 在他那条消息上加 eyes，表示收到了。
  assert.deepEqual(f.reactions, [{ channel: BOT_DM, timestamp: '300.1', name: 'eyes', token: 'Bearer fake-bot-token' }]);
  // bot 自己发的、Owner 在 bot 私聊里加的 eyes，都不算。
  await f.deliver(f.bridge, toBot('300.2', { user: 'UFAKEBOTUSER', bot_id: 'BFAKE', text: 'synthetic notice' }));
  await f.deliver(f.bridge, eyes('300.2', { item: { type: 'message', channel: BOT_DM, ts: '300.2' } }));
  assert.equal(f.rows().length, 1);
  // 接着在自己那条下面说：同一个对话，评论到它的任务上，同样加 eyes。
  await f.deliver(f.bridge, toBot('300.3', { thread_ts: '300.1' }));
  assert.deepEqual(f.reactions.map((r) => r.timestamp), ['300.1', '300.3']);
  assert.deepEqual(f.rows().map((r) => [r.conversation, r.lane]).at(-1), [`${BOT_DM}:300.1`, 'immediate']);
  assert.deepEqual([f.wakes.at(-1).action, f.wakes.at(-1).task], ['comment', f.wakes[0].task]);
  // 在一条通知下面回复：归到那件事所在的对话，评论到那个对话的任务上。
  await f.deliver(f.bridge, mention('301.1'));
  const asked = f.rows().at(-1);
  f.withStore((store) => {
    store.setOutcome(asked.id, 'semi', { summary: 'synthetic plan' });
    store.recordNotice(BOT_DM, '302.1', '302.1', asked.id, 'approval');
  });
  await f.deliver(f.bridge, toBot('302.2', { thread_ts: '302.1', text: 'synthetic: go ahead' }));
  assert.deepEqual(f.rows().map((r) => [r.entry, r.conversation, r.lane]).at(-1), ['self', 'CFAKECHAN1:301.1', 'immediate']);
  assert.equal(f.wakes.at(-1).trigger_reason, 'owner_bot_message');
  assert.equal(f.wakes.at(-1).task, f.wakes.find((w) => w.items[0].ts === '301.1').task);
  // 通道关掉之后，bot 私聊里的话不再入账。
  f.writeConfig({ entries: ['mention', 'eyes', 'self'] });
  const count = f.rows().length;
  await f.deliver(f.bridge, toBot('303.1'));
  assert.equal(f.rows().length, count);
});

test('with the bot channel on, reminders and the daily brief go straight to Owner without waking the assistant', async (t) => {
  const f = fixture(t, { entries: ['mention'], briefAt: '09:00', ownerChannel: 'slack_bot' });
  const ids = f.withStore((store) => {
    const add = (ts) => store.enrich(store.record({ channel: 'CFAKECHAN1', messageTs: ts, threadTs: ts, conversation: `CFAKECHAN1:${ts}`, requester: 'UFAKEASKER', entry: 'mention' }).item.id, { requesterKind: 'member' });
    const waiting = add('310.1');
    store.setOutcome(waiting.id, 'semi', { summary: 'synthetic merge plan', remindAt: f.clock.t - MIN });
    const answered = add('311.1');
    store.setOutcome(answered.id, 'auto');
    store.close(answered.id, 'synthetic answer sent');
    store.setOutcome(add('312.1').id, 'fyi', { summary: 'synthetic notice' });
    return { waiting: waiting.id };
  });
  f.clock.t += MIN;
  await f.bridge.scanLedger();
  assert.equal(f.wakes.length, 0, 'the assistant is not woken for either');
  const [remindHead, remindDetail, briefHead, briefDetail] = f.posts;
  assert.equal(remindHead.token, 'Bearer fake-bot-token');
  assert.equal(remindHead.channel, BOT_DM);
  assert.match(remindHead.text, new RegExp(`^\\*\\*⏰ 提醒：还在等你确认[^\\n]*\\*\\*\\n[^\\n]*#${ids.waiting}[^\\n]*\\n\\*\\*方案\\*\\*：synthetic merge plan`));
  assert.equal(remindDetail.thread_ts, remindHead.ts);
  assert.match(briefHead.text, /^📋 \*\*每日简报 2026-11-16\*\* · 等你确认 1 · 助理自动办完 1 · 知会 1（明细见 thread）$/);
  assert.equal(briefDetail.thread_ts, briefHead.ts);
  for (const part of ['**等你确认** 1', 'synthetic merge plan', '[原消息](https://slack.invalid/fake-permalink)', '**已归档**：助理自动办完 1 · 知会 1']) assert.ok(briefDetail.text.includes(part), part);
  assert.ok(!briefDetail.text.includes('synthetic answer sent'), 'archived items keep counts only without per-item expansion');
  assert.ok(!briefDetail.text.includes('synthetic notice'), 'fyi items keep counts only without per-item expansion');
  assert.equal(briefDetail.markdown_text, briefDetail.text, 'the brief detail is sent as standard Markdown in thread');
  await f.bridge.scanLedger();
  assert.equal(f.posts.length, 4, "each reminder and each day's brief go out once");
  // 第二天什么都没有，也发一句：Owner 据此知道通道和 bridge 都还在。
  f.withStore((store) => store.stop(ids.waiting));
  f.clock.t += 24 * 60 * MIN;
  await f.bridge.scanLedger();
  assert.equal(f.posts[4].text, '📋 **每日简报 2026-11-17**：没有需要你看的事。');
});

test("a wake that does not get through is reported to Owner in the bot's DM, at most once an hour", async (t) => {
  const f = fixture(t, { ownerChannel: 'slack_bot' }, { multicaFail: () => true });
  await f.deliver(f.bridge, mention('320.1'));
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].text, '⚠️ **故障**｜叫不醒助理（MULTICA_FAILED）。账上的事都还在，恢复后会自动补叫。');
  await f.deliver(f.bridge, mention('321.1'));
  assert.equal(f.posts.length, 1);
  f.clock.t += 61 * MIN;
  await f.bridge.scanLedger();
  assert.equal(f.posts.length, 2);
});

test("a message in the bot's DM that cannot be handed over gets no eyes, so Owner can tell; nothing else gets the bot's eyes", async (t) => {
  const f = fixture(t, { entries: ['mention', 'self'], ownerChannel: 'slack_bot' }, { multicaFail: (n) => n === 1 });
  await f.bridge.scanLedger();
  await f.deliver(f.bridge, toBot('340.1'));
  assert.equal(f.reactions.length, 0);
  assert.ok(f.posts.some((p) => p.text.startsWith('⚠️ **故障**｜叫不醒助理')));
  await f.deliver(f.bridge, mention('341.1'));
  f.clock.t += 15 * MIN;
  await f.bridge.scanLedger();
  assert.deepEqual(f.reactions.map((r) => r.timestamp), ['340.1'], 'eyes once it gets through; a colleague mention gets none from the bot');
  // 记下这个 eyes 是 bot 加的，结掉时据此去掉。
  assert.deepEqual(f.rows().map((r) => [r.message_ts, r.eyes_by]), [['340.1', 'bot'], ['341.1', null]]);
});

test("only Owner can talk to the assistant through the bot: other people's direct messages to the bot are ignored", async (t) => {
  const f = fixture(t, { entries: ['mention', 'dm', 'eyes', 'self'], ownerChannel: 'slack_bot' });
  await f.bridge.scanLedger();
  f.clock.t = monday21; // 下班后私聊照常入账，排除工作时间的影响
  // 同事私聊 bot：只有 bot 看得见，以 bot 的身份投递。@ 了 Owner 也不算。
  await f.deliver(f.bridge, dm('330.1', { channel: 'DFAKEOTHERBOT' }), { asBot: true });
  await f.deliver(f.bridge, dm('330.2', { channel: 'DFAKEOTHERBOT', text: `<@${OWNER}> please` }), { asBot: true });
  assert.equal(f.rows().length, 0);
  assert.equal(f.wakes.length, 0);
  // bot 回对方一句英文说明，同一个私聊一天一次；bot 自己那句话的事件不再回。
  assert.deepEqual(f.posts.map((p) => [p.channel, p.text]), [['DFAKEOTHERBOT',
    `Hi, this is Owner's personal agent, and only Owner can use it. If you'd like to use it, please contact <@${OWNER}>.`]]);
  await f.deliver(f.bridge, dm('330.3', { channel: 'DFAKEOTHERBOT', user: 'UFAKEBOTUSER', bot_id: 'BFAKE' }), { asBot: true });
  assert.equal(f.posts.length, 1);
  f.clock.t += 25 * 60 * MIN;
  await f.deliver(f.bridge, dm('330.4', { channel: 'DFAKEOTHERBOT' }), { asBot: true });
  assert.equal(f.posts.length, 2);
  assert.equal(f.rows().length, 0);
  // Owner 和 bot 的私聊照常处理，不管以谁的身份投递；同事发给 Owner 本人的私聊也照常。
  await f.deliver(f.bridge, toBot('331.1'), { asBot: true });
  await f.deliver(f.bridge, dm('332.1'));
  assert.deepEqual(f.rows().map((r) => r.entry), ['self', 'dm']);
});

// 改规则的守护和例行任务的到点检查：Multica 里的 skill 和定时任务运行记录用内存替身。
const GUARDED_SKILL = '0fa4e000-0000-4000-8000-0000000051a1';
const SYNTH_ROUTINE = '0fa4e000-0000-4000-8000-0000000051a2';
function guardCli(live, runs = []) {
  return (noun, verb, rest) => {
    if (noun === 'skill' && verb === 'get') return { code: 0, stdout: JSON.stringify({ content: live[rest[0]] }) };
    if (noun === 'skill' && verb === 'update') {
      live[rest[0]] = fs.readFileSync(rest[rest.indexOf('--content-file') + 1], 'utf8');
      return { code: 0, stdout: '{}' };
    }
    if (noun === 'autopilot' && verb === 'runs') return { code: 0, stdout: JSON.stringify({ runs }) };
    return null;
  };
}
function writeGuardConfig(f, extra = {}) {
  fs.writeFileSync(path.join(f.baseDir, 'config.json'), JSON.stringify({
    ledger: { entries: ['mention', 'eyes', 'self'], ownerChannel: 'slack_bot' }, multica: MULTICA,
    guard: { targets: [{ name: 'synthetic-skill', kind: 'skill', id: GUARDED_SKILL, path: 'skills/synthetic/SKILL.md' }] }, ...extra,
  }));
}

test("Owner's 批准 under a request to change a protected rule installs it; nothing is handed to the assistant", async (t) => {
  const live = { [GUARDED_SKILL]: 'old rules' };
  const f = fixture(t, {}, { extraCli: guardCli(live) });
  writeGuardConfig(f);
  fs.writeFileSync(path.join(f.baseDir, 'guard.json'), JSON.stringify({
    targets: { 'synthetic-skill': { approvedGuard: 'old', synced: { content: 'old rules', commit: null, at: 1 } } },
    pending: { abcd1234: { target: 'synthetic-skill', content: 'new rules', guard: 'new', commit: null, reason: 'synthetic', at: 2, noticeTs: '880.1' } },
    closed: { '870.1': 'replaced' },
  }));
  await f.bridge.scanLedger(); // 认出 bot 私聊
  const before = f.posts.length;
  await f.deliver(f.bridge, toBot('881.1', { thread_ts: '880.1', text: '好的吧' }));
  assert.match(f.posts.at(-1).text, /回复"批准"生效/);
  assert.equal(live[GUARDED_SKILL], 'old rules');
  await f.deliver(f.bridge, toBot('881.2', { thread_ts: '880.1', text: '批准' }));
  assert.equal(live[GUARDED_SKILL].trimEnd(), 'new rules');
  assert.match(f.posts.at(-1).text, /已生效：skill synthetic-skill/);
  assert.equal(f.posts.at(-1).thread_ts, '880.1');
  await f.deliver(f.bridge, toBot('881.3', { thread_ts: '870.1', text: '批准' }));
  assert.match(f.posts.at(-1).text, /已经被新的申请替代/);
  assert.equal(f.posts.length, before + 3);
  assert.equal(f.rows().length, 0, 'replies about rule changes are not items');
  assert.equal(f.wakes.length, 0);
  // 批准后，新的受保护部分成为下一次同步比对的基准。
  const state = JSON.parse(fs.readFileSync(path.join(f.baseDir, 'guard.json'), 'utf8'));
  assert.equal(state.targets['synthetic-skill'].approvedGuard, 'new');
});

test('a rule changed online without a sync is put back within the hour and Owner is told', async (t) => {
  const live = { [GUARDED_SKILL]: 'synced rules' };
  const f = fixture(t, {}, { extraCli: guardCli(live) });
  writeGuardConfig(f);
  fs.writeFileSync(path.join(f.baseDir, 'guard.json'), JSON.stringify({
    targets: { 'synthetic-skill': { approvedGuard: '', synced: { content: 'synced rules', commit: 'b'.repeat(40), at: 1 } } }, pending: {},
  }));
  await f.bridge.scanLedger();
  assert.equal(f.posts.filter((p) => /被直接改过/.test(p.text)).length, 0);
  live[GUARDED_SKILL] = 'edited online';
  await f.bridge.scanLedger();
  assert.equal(live[GUARDED_SKILL], 'edited online', 'checked at most once an hour');
  f.clock.t += 61 * MIN;
  await f.bridge.scanLedger();
  assert.equal(live[GUARDED_SKILL].trimEnd(), 'synced rules');
  const alert = f.posts.find((p) => /被直接改过/.test(p.text));
  assert.match(alert.text, /skill synthetic-skill/);
  assert.match(alert.text, /commit bbbbbbb/);
  assert.equal(fs.readdirSync(path.join(f.baseDir, 'guard-drift')).length, 1);
});

test('a routine not done by its due time is reported to Owner once that day', async (t) => {
  const runs = [];
  const f = fixture(t, {}, { extraCli: guardCli({}, runs) });
  const routine = { name: 'Synthetic Daily', autopilotId: SYNTH_ROUTINE, days: [1, 2, 3, 4, 5], dueBy: '11:00' };
  writeGuardConfig(f, { routines: [routine], guard: undefined });
  const alerts = () => f.posts.filter((p) => /例行任务/.test(p.text));
  await f.bridge.scanLedger(); // 10:00，还没到点
  assert.equal(alerts().length, 0);
  f.clock.t += 61 * MIN;
  await f.bridge.scanLedger();
  assert.match(alerts()[0].text, /例行任务「Synthetic Daily」今天没有运行/);
  await f.bridge.scanLedger();
  assert.equal(alerts().length, 1, 'once a day');
  // 第二天：运行了，任务还没做完；做完了就不说。
  f.clock.t += 24 * 60 * MIN;
  const task = '00000000-0000-4000-8000-0000000000aa';
  f.tasks.set(task, { id: task, status: 'in_progress', updated_at: new Date(f.clock.t).toISOString() });
  runs.push({ triggered_at: new Date(f.clock.t - 2 * 60 * MIN).toISOString(), issue_id: task, status: 'completed' });
  await f.bridge.scanLedger();
  assert.match(alerts()[1].text, /到 11:00 还没做完（任务状态 in_progress）/);
  f.clock.t += 24 * 60 * MIN;
  f.tasks.get(task).status = 'done';
  runs.unshift({ triggered_at: new Date(f.clock.t - 2 * 60 * MIN).toISOString(), issue_id: task, status: 'completed' });
  await f.bridge.scanLedger();
  assert.equal(alerts().length, 2);
});

test('a local routine checked via statusFile reports missing, failed, or report-less runs and stays quiet when healthy', async (t) => {
  const f = fixture(t);
  const statusFile = path.join(f.baseDir, 'daily-last-run.json');
  const routine = { name: 'Local Brain Daily', statusFile, days: [1, 2, 3, 4, 5], dueBy: '11:00' };
  writeGuardConfig(f, { routines: [routine], guard: undefined });
  const alerts = () => f.posts.filter((p) => /例行任务/.test(p.text));
  f.clock.t += 61 * MIN; // 11:01
  await f.bridge.scanLedger();
  assert.match(alerts()[0].text, /例行任务「Local Brain Daily」今天没有运行/);
  // 第二天：跑失败了
  f.clock.t += 24 * 60 * MIN;
  const day2 = new Date(f.clock.t + 8 * 3600_000).toISOString().slice(0, 10);
  fs.writeFileSync(statusFile, JSON.stringify({ date: day2, finishedAt: new Date(f.clock.t).toISOString(), exitCode: 1, reportWritten: false }));
  await f.bridge.scanLedger();
  assert.match(alerts()[1].text, /今天运行失败（exit 1）/);
  // 第三天：成功且写出了报告，不打扰
  f.clock.t += 24 * 60 * MIN;
  const day3 = new Date(f.clock.t + 8 * 3600_000).toISOString().slice(0, 10);
  fs.writeFileSync(statusFile, JSON.stringify({ date: day3, finishedAt: new Date(f.clock.t).toISOString(), exitCode: 0, reportWritten: true }));
  await f.bridge.scanLedger();
  assert.equal(alerts().length, 2);
});

test('switching Multica workspace ignores task mappings from the old workspace and creates a new task', async (t) => {
  const f = fixture(t, { entries: ['mention'] });
  const conv = 'CFAKECHAN1:888.0';
  f.withStore((store) => store.setConversationTask(conv, 'old-ws-task-id', '11111111-1111-4111-8111-111111111111'));
  await f.deliver(f.bridge, mention('888.1', { thread_ts: '888.0' }));
  assert.equal(f.wakes.length, 1);
  assert.equal(f.wakes[0].action, 'create', 'must create a new task instead of commenting on the old workspace task');
  assert.notEqual(f.wakes[0].task, 'old-ws-task-id');
  assert.equal(f.withStore((store) => store.conversationTask(conv, 'fake-workspace')), f.wakes[0].task);
});

// —— 按配置结掉（ledger.autoResolve）——
// 发布确认这类事：等 Owner 处理，thread 里随后出现一条匹配配置的消息，就说明已经有了结果。全部是虚构的频道、bot 和正文。
const DEPLOYED = { pattern: '^Synthetic deploy finished', note: '已部署到生产' };
const RELEASE = 'CFAKERELEASE';
const releaseBot = (ts, threadTs, text, extra = {}) => ({ type: 'message', subtype: 'bot_message', channel: RELEASE, channel_type: 'channel', bot_id: 'BFAKERELEASE', username: 'Fake Release Bot', text, ts, thread_ts: threadTs, event_ts: ts, ...extra });
// 一件等 Owner 的事：bot 发的发布确认 @了 Owner，助理记成手动，第一条通知发在 bot 私聊里。
function waitingRelease(f, ts, { status = 'manual', eyesBy = null } = {}) {
  return f.withStore((store) => {
    store.setMeta('owner_bot_channel', BOT_DM);
    const { item } = store.record({ channel: RELEASE, messageTs: ts, threadTs: ts, conversation: `${RELEASE}:${ts}`, requester: 'UFAKERELEASEBOT', entry: 'mention' });
    store.enrich(item.id, { requesterKind: 'bot' });
    store.setOutcome(item.id, status, { summary: 'synthetic deploy waiting for approval', topic: 'synthetic deploy', remindAt: f.clock.t + 120 * MIN });
    if (eyesBy) store.setEyes(item.id, eyesBy);
    store.recordNotice(BOT_DM, `9${ts}`, `9${ts}`, item.id, status === 'semi' ? 'approval' : 'owner');
    return item.id;
  });
}

test('a matching message in the thread of an item waiting on Owner closes it as done, takes off the eyes, rewrites the first notice, and does not message Owner', async (t) => {
  const f = fixture(t, { entries: ['mention'], ownerChannel: 'slack_bot', autoResolve: [DEPLOYED] });
  const manual = waitingRelease(f, '400.1', { eyesBy: 'user' });
  const semi = waitingRelease(f, '401.1', { status: 'semi' });
  await f.deliver(f.bridge, releaseBot('400.5', '400.1', 'Synthetic deploy finished.'));
  await f.deliver(f.bridge, releaseBot('401.5', '401.1', 'Synthetic deploy finished.'));
  const [a, b] = f.withStore((store) => [store.get(manual), store.get(semi)]);
  assert.deepEqual([a.status, a.closed_by, a.evidence], ['done', 'rule', '已部署到生产（Synthetic deploy finished.）']);
  assert.deepEqual([b.status, b.closed_by], ['done', 'rule'], 'an item waiting for approval is closed the same way');
  assert.equal(a.eyes_by, null);
  assert.deepEqual(f.removals.map((r) => [r.channel, r.timestamp, r.name, r.token]), [[RELEASE, '400.1', 'eyes', 'Bearer fake-user-token']]);
  assert.deepEqual(f.updates.map((u) => [u.channel, u.ts]), [[BOT_DM, '9400.1'], [BOT_DM, '9401.1']]);
  assert.match(f.updates[0].text, /^\*\*✅ 已办完｜synthetic deploy\*\*/);
  assert.ok(f.updates[0].text.includes('**结果**：已部署到生产（Synthetic deploy finished.）'));
  assert.deepEqual([f.posts.length, f.wakes.length], [0, 0], 'no new message to Owner and nothing for the assistant');
  // 结掉的事不再提醒；每日简报只有已归档计数、无未结待办时只发主楼一行，不开空 thread。
  f.writeConfig({ entries: ['mention'], ownerChannel: 'slack_bot', autoResolve: [DEPLOYED], briefAt: '09:00' });
  f.clock.t += 200 * MIN;
  await f.bridge.scanLedger();
  assert.equal(f.posts.length, 1);
  assert.match(f.posts[0].text, /^📋 \*\*每日简报[^*]+\*\* · 已结（外面已有结果） 2$/);
});

test('nothing is closed when the message does not match, the rules are empty, the item is not waiting on Owner, the message is earlier or is the assistant\'s own', async (t) => {
  const check = async (ledger, setup, event) => {
    const f = fixture(t, { entries: ['mention'], ownerChannel: 'slack_bot', ...ledger });
    const id = waitingRelease(f, '410.1');
    setup?.(f, id);
    const before = f.withStore((store) => store.get(id));
    await f.deliver(f.bridge, event);
    await f.bridge.scanLedger();
    const after = f.withStore((store) => store.get(id));
    assert.deepEqual([after.status, after.closed_by, after.evidence], [before.status, null, before.evidence]);
    assert.deepEqual([f.updates.length, f.removals.length], [0, 0]);
    return f;
  };
  await check({ autoResolve: [DEPLOYED] }, null, releaseBot('410.5', '410.1', 'Synthetic deploy failed.'));
  // 正则锚在开头：引用了这句的消息不算。
  await check({ autoResolve: [DEPLOYED] }, null, releaseBot('410.5', '410.1', 'Was it "Synthetic deploy finished"?'));
  const empty = await check({}, null, releaseBot('410.5', '410.1', 'Synthetic deploy finished.'));
  assert.ok(!empty.lookups.some((u) => u.includes('conversations.replies')), 'without rules the thread is never read');
  await check({ autoResolve: [] }, null, releaseBot('410.5', '410.1', 'Synthetic deploy finished.'));
  await check({ autoResolve: [{ pattern: '(' }] }, null, releaseBot('410.5', '410.1', 'Synthetic deploy finished.'));
  await check({ autoResolve: [DEPLOYED] }, (f, id) => f.withStore((store) => store.approve(id, 'synthetic go')), releaseBot('410.5', '410.1', 'Synthetic deploy finished.'));
  await check({ autoResolve: [DEPLOYED] }, (f, id) => f.withStore((store) => store.setOutcome(id, 'fyi')), releaseBot('410.5', '410.1', 'Synthetic deploy finished.'));
  // 别的 thread 里的同一句、这件事之前的消息、助理 bot 自己发的，都不算。
  await check({ autoResolve: [DEPLOYED] }, null, releaseBot('410.5', '499.1', 'Synthetic deploy finished.'));
  await check({ autoResolve: [DEPLOYED] }, null, releaseBot('410.0', '410.1', 'Synthetic deploy finished.'));
  await check({ autoResolve: [DEPLOYED] }, null, releaseBot('410.5', '410.1', 'Synthetic deploy finished.', { subtype: undefined, bot_id: undefined, user: ASSISTANT_BOT }));
});

test('items already waiting when the rules are switched on are closed by the first scan, which reads each thread once; later reads happen only before a reminder or the brief', async (t) => {
  const threads = {
    '420.1': [{ ts: '420.1', text: 'synthetic confirm deploy' }, { ts: '420.5', bot_id: 'BFAKERELEASE', text: 'Synthetic deploy finished.' }],
    '421.1': [{ ts: '421.1', text: 'synthetic confirm deploy' }, { ts: '421.3', user: 'UFAKEASKER', text: 'any news?' }],
    '422.1': [{ ts: '422.1', text: 'synthetic confirm deploy' }, { ts: '422.4', bot_id: 'BFAKE', attachments: [{ text: 'Synthetic deploy finished in 3m' }] }],
  };
  const f = fixture(t, { entries: ['mention'], ownerChannel: 'slack_bot', autoResolve: [DEPLOYED] }, { replies: (channel, ts) => (channel === RELEASE ? threads[ts] : null) });
  const [done, waiting, attached] = ['420.1', '421.1', '422.1'].map((ts) => waitingRelease(f, ts));
  const reads = () => f.lookups.filter((u) => u.includes('conversations.replies')).length;
  await f.bridge.scanLedger();
  assert.equal(reads(), 3);
  const status = () => f.withStore((store) => [done, waiting, attached].map((id) => store.get(id).status));
  assert.deepEqual(status(), ['done', 'awaiting_owner', 'done']);
  assert.equal(f.withStore((store) => store.get(attached).evidence), '已部署到生产（Synthetic deploy finished in 3m）');
  assert.deepEqual([f.posts.length, f.updates.length], [0, 2]);
  // 之后每分钟的扫描不再读。
  f.clock.t += MIN;
  await f.bridge.scanLedger();
  assert.equal(reads(), 3);
  // 到了提醒时间先再读一次：这期间 bridge 没收到事件的那条也能结掉，就不提醒了。
  threads['421.1'].push({ ts: '421.9', bot_id: 'BFAKERELEASE', text: 'Synthetic deploy finished.' });
  f.clock.t += 120 * MIN;
  await f.bridge.scanLedger();
  assert.equal(reads(), 4);
  assert.deepEqual(status(), ['done', 'done', 'done']);
  assert.equal(f.posts.length, 0, 'no reminder for an item that is already done');
  // bridge 重启后，还在等的事再读一次。
  const later = waitingRelease(f, '423.1');
  threads['423.1'] = [{ ts: '423.1', text: 'synthetic confirm deploy' }];
  const restarted = createBridge(f.options);
  await restarted.scanLedger();
  await restarted.scanLedger();
  assert.equal(reads(), 5);
  assert.equal(f.withStore((store) => store.get(later).status), 'awaiting_owner');
});

test('interactive buttons on owner summary cards approve, reject with optional modal reason, resolve, delegate, stop, mute, and ignore non-owners', async (t) => {
  const f = fixture(t, { entries: ['mention', 'self'], ownerChannel: 'slack_bot' });
  await f.bridge.scanLedger();
  const makeWaiting = async (ts, outcome, topic) => {
    await f.deliver(f.bridge, mention(ts));
    const item = f.rows().find((r) => r.message_ts === ts);
    f.withStore((store) => {
      store.setOutcome(item.id, outcome, { topic, summary: `synthetic plan for ${topic}`, remindAt: f.clock.t + 120 * MIN });
      store.setEyes(item.id, 'user');
      store.recordNotice(BOT_DM, `8${ts}`, `8${ts}`, item.id, outcome === 'semi' ? 'approval' : 'owner');
    });
    return item.id;
  };
  const blockAction = (user, action_id, value, message_ts) => ({
    type: 'block_actions', trigger_id: `trig-${action_id}-${value}`,
    user: { id: user }, channel: { id: BOT_DM }, message: { ts: message_ts },
    actions: [{ action_id, value: String(value) }],
  });

  // 1. 半自动批准 + 防连点 + 非 owner 忽略。
  const semiApprove = await makeWaiting('501.1', 'semi', 'approve-case');
  const wakesBefore = f.wakes.length;
  await f.interact(f.bridge, blockAction('UFAKEOTHER', 'item_approve', semiApprove, '8501.1'));
  assert.equal(f.withStore((s) => s.get(semiApprove).status), 'awaiting_approval', 'non-owner clicks are ignored');

  const postsBeforeApprove = f.posts.length;
  const acks = await f.interact(f.bridge, blockAction(OWNER, 'item_approve', semiApprove, '8501.1'));
  assert.equal(acks.length, 1, 'socket envelope is acknowledged');
  assert.equal(f.withStore((s) => s.get(semiApprove).status), 'in_progress');
  assert.equal(f.wakes.length, wakesBefore + 1, 'wakes Siri to execute the approved plan');
  assert.equal(f.wakes.at(-1).trigger_reason, 'owner_approved');
  assert.match(f.updates.at(-1).text, /^\*\*🔵 已确认，在办｜approve-case\*\*/);
  assert.equal(f.updates.at(-1).blocks.some((b) => b.type === 'actions'), false, 'buttons are removed once approved');
  assert.equal(f.posts.length, postsBeforeApprove, 'plain button clicks update head card in-place without thread clutter');
  // 再次点击幂等，不重复唤醒或发 thread。
  await f.interact(f.bridge, blockAction(OWNER, 'item_approve', semiApprove, '8501.1'));
  assert.equal(f.wakes.length, wakesBefore + 1);
  assert.equal(f.posts.length, postsBeforeApprove);

  // 2. 半自动拒绝：点按钮弹出可选原因小窗，提交原因后 stop、去 eyes、改主楼并把原因留在 thread。
  const semiReject = await makeWaiting('502.1', 'semi', 'p1-override');
  await f.interact(f.bridge, blockAction(OWNER, 'item_reject', semiReject, '8502.1'));
  assert.equal(f.modals.length, 1);
  assert.equal(f.modals[0].view.callback_id, 'item_reject_modal');
  assert.equal(f.withStore((s) => s.get(semiReject).status), 'awaiting_approval', 'not stopped before modal submit');
  await f.interact(f.bridge, {
    type: 'view_submission', user: { id: OWNER },
    view: {
      callback_id: 'item_reject_modal',
      private_metadata: JSON.stringify({ itemId: semiReject }),
      state: { values: { reason_block: { reason_input: { value: 'P1 未修完，先补单测再审' } } } },
    },
  });
  const rejected = f.withStore((s) => s.get(semiReject));
  assert.deepEqual([rejected.status, rejected.evidence, rejected.eyes_by], ['stopped', 'Owner 不执行：P1 未修完，先补单测再审', null]);
  assert.match(f.updates.at(-1).text, /^\*\*⚪ 已停｜p1-override\*\*/);
  assert.equal(f.updates.at(-1).blocks.some((b) => b.type === 'actions'), false);
  assert.deepEqual([f.posts.at(-1).thread_ts, f.posts.at(-1).text], ['8502.1', '❌ **Owner 选择不执行此方案**\n\n**原因**：P1 未修完，先补单测再审']);

  // 3. 手动事项：静音提醒（不发 thread，主楼去掉静音按钮，到点不再提醒）→ 我已办完。
  const manualResolve = await makeWaiting('503.1', 'manual', 'manual-done');
  const postsBeforeMute = f.posts.length;
  await f.interact(f.bridge, blockAction(OWNER, 'item_mute', manualResolve, '8503.1'));
  assert.equal(f.withStore((s) => s.get(manualResolve).reminded), 1);
  assert.equal(f.posts.length, postsBeforeMute, 'muting only updates the summary card');
  assert.match(f.updates.at(-1).text, /已静音提醒/);
  assert.deepEqual(f.updates.at(-1).blocks.find((b) => b.type === 'actions').elements.map((e) => e.action_id), ['item_resolve', 'item_delegate', 'item_revise', 'item_stop']);
  f.clock.t += 150 * MIN;
  await f.bridge.scanLedger();
  assert.equal(f.posts.length, postsBeforeMute, 'muted item is not reminded');

  await f.interact(f.bridge, blockAction(OWNER, 'item_resolve', manualResolve, '8503.1'));
  assert.deepEqual([f.withStore((s) => s.get(manualResolve).status), f.withStore((s) => s.get(manualResolve).closed_by)], ['done', 'verified']);
  assert.match(f.updates.at(-1).text, /^\*\*✅ 已办完｜manual-done\*\*/);
  assert.equal(f.updates.at(-1).blocks.some((b) => b.type === 'actions'), false);

  // 4. 手动事项：交给 Siri 办 & 不用处理。
  const manualDelegate = await makeWaiting('504.1', 'manual', 'delegate-case');
  const wakesBeforeDelegate = f.wakes.length;
  await f.interact(f.bridge, blockAction(OWNER, 'item_delegate', manualDelegate, '8504.1'));
  assert.equal(f.withStore((s) => s.get(manualDelegate).status), 'in_progress');
  assert.equal(f.wakes.length, wakesBeforeDelegate + 1);

  const manualStop = await makeWaiting('505.1', 'manual', 'stop-case');
  await f.interact(f.bridge, blockAction(OWNER, 'item_stop', manualStop, '8505.1'));
  assert.equal(f.withStore((s) => s.get(manualStop).status), 'stopped');

  // 5. 半自动「我来手动办」：原地从 semi 切到 manual（不取消、保留原提醒时间，也不发 thread 噪音）。
  const semiTakeover = await makeWaiting('506.1', 'semi', 'takeover-case');
  const remindBeforeTakeover = f.withStore((s) => s.get(semiTakeover).remind_at);
  const postsBeforeTakeover = f.posts.length;
  await f.interact(f.bridge, blockAction(OWNER, 'item_takeover', semiTakeover, '8506.1'));
  assert.deepEqual([f.withStore((s) => s.get(semiTakeover).outcome), f.withStore((s) => s.get(semiTakeover).status)], ['manual', 'awaiting_owner']);
  assert.equal(f.withStore((s) => s.get(semiTakeover).remind_at), remindBeforeTakeover, 'takeover preserves remind_at');
  assert.equal(f.posts.length, postsBeforeTakeover, 'takeover updates card quietly');
  assert.match(f.updates.at(-1).text, /^\*\*🔴 交给你处理｜takeover-case\*\*/);
  assert.deepEqual(f.updates.at(-1).blocks.find((b) => b.type === 'actions').elements.map((e) => e.action_id), ['item_resolve', 'item_delegate', 'item_revise', 'item_stop']);

  // 6. 半自动「改指令」：revise 模式立刻将卡片切为「🔵 按意见处理中」（撤按钮、会话切 processing、清提醒并排 lookback），
  //    但保持未放行硬锁；助理重新推 semi 后，approve 模式可附条件批准放行。
  const semiRevise = await makeWaiting('507.1', 'semi', 'revise-case');
  await f.interact(f.bridge, blockAction(OWNER, 'item_revise', semiRevise, '8507.1'));
  assert.equal(f.modals.at(-1).view.callback_id, 'item_revise_modal');
  const wakesBeforeRevise = f.wakes.length;
  await f.interact(f.bridge, {
    type: 'view_submission', user: { id: OWNER },
    view: {
      callback_id: 'item_revise_modal',
      private_metadata: JSON.stringify({ itemId: semiRevise }),
      state: { values: { note_block: { note_input: { value: '先等我配好白名单再发' } }, mode_block: { mode_input: { selected_option: { value: 'revise' } } } } },
    },
  });
  const revisingState = f.withStore((s) => s.get(semiRevise));
  assert.deepEqual([revisingState.outcome, revisingState.status, revisingState.approved_at, revisingState.remind_at], ['semi', 'in_progress', null, null], 'revise transitions to in_progress without bypassing approval');
  assert.ok(revisingState.lookback_at > f.clock.t, 'revise arms lookback');
  assert.match(f.updates.at(-1).text, /^\*\*🔵 按意见处理中｜revise-case\*\*/);
  assert.equal(f.updates.at(-1).blocks.some((b) => b.type === 'actions'), false, 'revise clears approval buttons on head card');
  assert.equal(f.wakes.length, wakesBeforeRevise + 1);
  assert.equal(f.wakes.at(-1).trigger_reason, 'owner_feedback');
  assert.match(f.posts.at(-1).text, /先等我配好白名单再发/);

  f.withStore((s) => s.setOutcome(semiRevise, 'semi', { topic: 'revise-case', summary: '已调整方案', remindAt: f.clock.t + 120 * MIN }));
  await f.interact(f.bridge, {
    type: 'view_submission', user: { id: OWNER },
    view: {
      callback_id: 'item_revise_modal',
      private_metadata: JSON.stringify({ itemId: semiRevise }),
      state: { values: { note_block: { note_input: { value: '白名单已开，可以发了' } }, mode_block: { mode_input: { selected_option: { value: 'approve' } } } } },
    },
  });
  assert.equal(f.withStore((s) => s.get(semiRevise).status), 'in_progress');
  assert.ok(f.withStore((s) => s.get(semiRevise).approved_at));
  assert.equal(f.wakes.at(-1).trigger_reason, 'owner_approved');
  assert.match(f.posts.at(-1).text, /白名单已开，可以发了/);

  // 7. Owner 在原 thread 自己回复后，自动静音该对话下等待卡片的后续提醒并在主楼标注。
  const spokeCase = await makeWaiting('508.1', 'manual', 'owner-spoke-case');
  const postsBeforeSpoke = f.posts.length;
  await f.deliver(f.bridge, { type: 'message', channel: 'CFAKECHAN1', channel_type: 'channel', user: OWNER, text: '我来跟进', ts: '508.2', thread_ts: '508.1', event_ts: '508.2' });
  assert.equal(f.withStore((s) => s.get(spokeCase).reminded), 1, 'owner reply in thread auto-mutes waiting card reminder');
  assert.match(f.updates.at(-1).text, /原 thread 已回复 · 已静音提醒/);
  f.clock.t += 150 * MIN;
  await f.bridge.scanLedger();
  const afterScanPosts = f.posts.slice(postsBeforeSpoke);
  assert.equal(afterScanPosts.some((p) => String(p.text).includes('owner-spoke-case')), false, 'no follow-up reminder after owner already replied in thread');
  assert.equal(f.withStore((s) => s.get(semiTakeover).reminded), 1, 'taken-over item still triggers its preserved reminder');
});

test('interactive buttons on protected rule requests approve and clear buttons on the head notice', async (t) => {
  const live = { [GUARDED_SKILL]: 'old rules' };
  const f = fixture(t, {}, { extraCli: guardCli(live) });
  writeGuardConfig(f);
  fs.writeFileSync(path.join(f.baseDir, 'guard.json'), JSON.stringify({
    targets: { 'synthetic-skill': { approvedGuard: 'old', synced: { content: 'old rules', commit: null, at: 1 } } },
    pending: { beef5678: { target: 'synthetic-skill', content: 'new rules', guard: 'new', commit: null, reason: 'synthetic', at: 2, noticeTs: '890.1', noticeChannel: BOT_DM } },
    closed: {},
  }));
  await f.bridge.scanLedger();
  await f.interact(f.bridge, {
    type: 'block_actions', trigger_id: 'trig-guard', user: { id: OWNER },
    channel: { id: BOT_DM }, message: { ts: '890.1' },
    actions: [{ action_id: 'guard_approve', value: 'beef5678' }],
  });
  assert.equal(live[GUARDED_SKILL].trimEnd(), 'new rules');
  assert.match(f.updates.at(-1).text, /^\*\*✅ 已批准｜改 skill synthetic-skill 的受保护部分\*\*/);
  assert.equal(f.updates.at(-1).blocks.some((b) => b.type === 'actions'), false);
  assert.match(f.posts.at(-1).text, /Owner 点击了「批准」/);
  assert.equal(f.posts.at(-1).thread_ts, '890.1');
});

test('thread follow-up reminders in Bot DM mention the owner via mrkdwn section block so Slack triggers notifications', async (t) => {
  const f = fixture(t, { entries: ['mention'], ownerChannel: 'slack_bot' });
  await f.bridge.scanLedger();
  await f.deliver(f.bridge, mention('601.1'));
  const id = f.rows().find((r) => r.message_ts === '601.1').id;
  f.withStore((store) => {
    store.setOutcome(id, 'manual', {
      topic: 'synthetic reminder',
      summary: 'synthetic waiting decision',
      remindAt: f.clock.t + 120 * MIN,
    });
    store.recordNotice(BOT_DM, '8601.1', '8601.1', id, 'owner');
  });

  // 到点在已有 thread 里发提醒：必须带 mrkdwn <@OWNER> section block 触发通知
  f.clock.t += 125 * MIN;
  await f.bridge.scanLedger();
  assert.equal(f.posts.length, 1);
  const remindPost = f.posts[0];
  assert.equal(remindPost.thread_ts, '8601.1');
  assert.equal(remindPost.blocks[0].type, 'markdown');
  assert.deepEqual(remindPost.blocks[1], { type: 'section', text: { type: 'mrkdwn', text: `<@${OWNER}>` } });
  assert.match(remindPost.text, /⏰ 提醒：还在等你处理/);
});

test('with agent sessions on, a hand-over in the bot DM shows the assistant working on that thread; with them off nothing is sent', async (t) => {
  const f = fixture(t, { entries: ['self'], ownerChannel: 'slack_bot', agentSessions: true });
  await f.bridge.scanLedger(); // 认出 bot 私聊
  await f.deliver(f.bridge, toBot('320.1'));
  assert.deepEqual(f.sessions.map((s) => [s.method, s.channel_id, s.thread_ts, s.status, s.initiator_user_id, s.token]),
    [['agents.sessions.setStatus', BOT_DM, '320.1', 'processing', OWNER, 'Bearer fake-bot-token']]);
  // 频道里的事还没有 bot 私聊 thread：不建会话，也不碰同事看得到的频道 thread。
  f.writeConfig({ entries: ['mention'], ownerChannel: 'slack_bot', agentSessions: true });
  await f.deliver(f.bridge, mention('321.1'));
  assert.equal(f.sessions.length, 1);
  assert.equal(f.logs.filter((l) => l.includes('Owner channel error')).length, 0);
  // 开关关掉：照常交接，不调会话接口。
  f.writeConfig({ entries: ['self'], ownerChannel: 'slack_bot' });
  await f.deliver(f.bridge, toBot('322.1'));
  assert.equal(f.wakes.length, 3);
  assert.equal(f.sessions.length, 1);
});

// —— 主人身份来自 config.json 的 owner 段 ——
test('the bridge refuses to start without owner.userId, and messages mentioning an ignored bot are not recorded', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.baseDir, 'config.json'), JSON.stringify({ ledger: {}, multica: MULTICA }));
  assert.throws(() => createBridge(f.options), /OWNER_NOT_CONFIGURED/);
  f.writeConfig({});
  await f.deliver(f.bridge, mention('330.1', { text: `<@${OWNER}> <@${IGNORED_BOT}> synthetic` }));
  assert.equal(f.rows().length, 0);
  await f.deliver(f.bridge, mention('330.2', { text: `<@${OWNER}> synthetic` }));
  assert.equal(f.rows().length, 1);
});
