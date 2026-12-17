import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { openItems, lookbackMinutes, addWorkMinutes, briefDueDate, isWorkTime, readLedgerConfig, readOwnerConfig } from '../payload/items.mjs';
import { runItemCli } from '../payload/item-cli.mjs';

// 全部使用虚构的频道、用户与时间。2026-11-16 是周一。
const here = path.dirname(fileURLToPath(import.meta.url));
const MIN = 60000;
const sgt = (day, hour, minute = 0) => Date.UTC(2026, 10, day, hour - 8, minute);
const WORK = { start: '09:00', end: '19:45', timezone: 'Asia/Singapore' };

function fixture(t, config = {}) {
  const baseDir = fs.mkdtempSync(path.join(here, '.bridge-fake-'));
  fs.writeFileSync(path.join(baseDir, 'config.json'), JSON.stringify(config));
  const clock = { t: sgt(16, 10) };
  const now = () => clock.t;
  const store = openItems(path.join(baseDir, 'items.sqlite'), { now });
  t.after(() => { store.closeDb(); fs.rmSync(baseDir, { recursive: true, force: true }); });
  // 没有特别指定时，请求方是公司成员，入口是 @。
  const add = (ts, thread = ts, channel = 'CFAKE0001', { kind = 'member', entry = 'mention' } = {}) => {
    const { item } = store.record({ channel, messageTs: ts, threadTs: thread, conversation: `${channel}:${thread}`, requester: 'UFAKE0001', entry });
    return kind ? store.enrich(item.id, { requesterKind: kind }) : item;
  };
  const cli = (...argv) => runItemCli(argv, { baseDir, now });
  return { baseDir, clock, store, add, cli };
}

test('a ledger file created before a column was added is upgraded when it is opened', (t) => {
  const dir = fs.mkdtempSync(path.join(here, '.bridge-fake-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'items.sqlite');
  let store = openItems(file);
  const { item } = store.record({ channel: 'CFAKE0001', messageTs: '5.1', threadTs: '5.1', conversation: 'CFAKE0001:5.1', entry: 'mention' });
  store.closeDb();
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const raw = new DatabaseSync(file);
  raw.exec('ALTER TABLE items DROP COLUMN woken_agent');
  raw.close();
  store = openItems(file);
  store.markWoken([item.id], 'w1', 'siri');
  assert.equal(store.get(item.id).woken_agent, 'siri');
  store.closeDb();
});

test('the same message is recorded once, whatever arrives again', (t) => {
  const f = fixture(t);
  const first = f.store.record({ channel: 'CFAKE0001', messageTs: '10.1', threadTs: '10.1', conversation: 'CFAKE0001:10.1', requester: 'UFAKE0001', entry: 'mention' });
  const again = f.store.record({ channel: 'CFAKE0001', messageTs: '10.1', threadTs: '10.1', conversation: 'CFAKE0001:10.1', requester: 'UFAKE0001', entry: 'eyes' });
  assert.equal(first.created, true);
  assert.equal(again.created, false);
  assert.equal(again.item.id, first.item.id);
  assert.equal(f.store.list().length, 1);
});

test('each outcome leaves the item in the state its owner acts on', (t) => {
  const f = fixture(t);
  const [a, b, c, d] = ['1.1', '2.1', '3.1', '4.1'].map((ts) => f.add(ts));
  const remindAt = f.clock.t + 120 * MIN;
  assert.equal(f.store.setOutcome(a.id, 'auto').status, 'in_progress');
  assert.equal(f.store.setOutcome(b.id, 'semi', { remindAt }).status, 'awaiting_approval');
  assert.equal(f.store.setOutcome(c.id, 'manual', { remindAt }).status, 'awaiting_owner');
  const fyi = f.store.setOutcome(d.id, 'fyi');
  assert.equal(fyi.status, 'done');
  assert.equal(fyi.closed_at, f.clock.t);
  assert.equal(f.store.get(b.id).remind_at, remindAt);
  assert.throws(() => f.store.setOutcome(a.id, 'maybe'), { code: 'OUTCOME_INVALID' });
  assert.deepEqual(f.store.list({ open: true }).map((item) => item.id), [a.id, b.id, c.id]);
});

test('a conversation already being handled sends later messages to the batch', (t) => {
  const f = fixture(t);
  const first = f.add('5.1', '5.1');
  const second = f.add('5.2', '5.1');
  const elsewhere = f.add('6.1', '6.1');
  assert.equal(f.store.claimImmediate(first.id, 'w1'), true);
  assert.equal(f.store.claimImmediate(second.id, 'w2'), false);
  assert.equal(f.store.get(second.id).lane, 'batch');
  assert.equal(f.store.claimImmediate(elsewhere.id, 'w3'), true);
  // 第一件进入处理中，仍然算在处理；结掉之后对话才空出来。
  f.store.setOutcome(first.id, 'auto');
  const third = f.add('5.3', '5.1');
  assert.equal(f.store.claimImmediate(third.id, 'w4'), false);
  f.store.close(first.id);
  const fourth = f.add('5.4', '5.1');
  assert.equal(f.store.claimImmediate(fourth.id, 'w5'), true);
});

test('each Slack conversation remembers its Multica task, and a conversation with a task takes new items even while it is busy', (t) => {
  const f = fixture(t);
  assert.equal(f.store.conversationTask('CFAKE0001:60.0'), null);
  f.store.setConversationTask('CFAKE0001:60.0', 'fake-task-1', 'ws-old');
  f.store.setConversationTask('CFAKE0001:60.0', 'fake-task-2', 'ws-old');
  assert.equal(f.store.conversationTask('CFAKE0001:60.0'), 'fake-task-2', 'a replaced task wins');
  assert.equal(f.store.conversationTask('CFAKE0001:60.0', 'ws-old'), 'fake-task-2', 'same workspace returns the task');
  assert.equal(f.store.conversationTask('CFAKE0001:60.0', 'ws-new'), null, 'different workspace starts a fresh task');
  f.store.setConversationTask('CFAKE0001:60.1', 'legacy-task');
  assert.equal(f.store.conversationTask('CFAKE0001:60.1', 'ws-new'), null, 'legacy rows without workspace_id do not match a new workspace');
  f.store.setConversationTask('CFAKE0001:60.0', 'fake-task-3', 'ws-new');
  assert.equal(f.store.conversationTask('CFAKE0001:60.0', 'ws-new'), 'fake-task-3');
  const first = f.add('60.1', '60.0');
  const second = f.add('60.2', '60.0');
  assert.equal(f.store.claimImmediate(first.id, 'w1'), true);
  assert.equal(f.store.claimImmediate(second.id, 'w2'), false, 'busy: waits for the batch');
  assert.equal(f.store.claimImmediate(second.id, 'w3', null, { evenIfBusy: true }), true);
  assert.equal(f.store.get(second.id).lane, 'immediate');
});

test('a batch takes queued items and immediate ones that were never woken', (t) => {
  const f = fixture(t);
  const queued = f.add('7.1');
  f.store.queueForBatch(queued.id);
  const lost = f.add('8.1');
  const fresh = f.add('9.1');
  f.clock.t += 3 * MIN;
  const justArrived = f.add('9.2');
  const stale = f.clock.t - 2 * MIN;
  assert.deepEqual(f.store.dueBatch(stale).map((item) => item.id), [queued.id, lost.id, fresh.id]);
  assert.ok(!f.store.dueBatch(stale).some((item) => item.id === justArrived.id));
  f.store.markWoken([queued.id, lost.id, fresh.id], 'w9');
  assert.deepEqual(f.store.dueBatch(stale), []);
  f.store.releaseWake([lost.id]);
  assert.deepEqual(f.store.dueBatch(stale).map((item) => item.id), [lost.id]);
});

test('an item nobody decided on is re-woken once, then becomes a reminder for Owner', (t) => {
  const f = fixture(t);
  const item = f.add('11.1');
  f.store.claimImmediate(item.id, 'w1');
  f.clock.t += 30 * MIN;
  assert.deepEqual(f.store.dueRewake(f.clock.t - 30 * MIN).map((i) => i.id), [item.id]);
  const remindAt = f.clock.t + 120 * MIN;
  f.store.markRewoken([item.id], remindAt);
  assert.deepEqual(f.store.dueRewake(f.clock.t), []);
  assert.deepEqual(f.store.dueReminders(), []);
  f.clock.t = remindAt;
  assert.deepEqual(f.store.dueReminders().map((i) => i.id), [item.id]);
  f.store.markReminded([item.id]);
  assert.deepEqual(f.store.dueReminders(), []);
});

test('look-back intervals are Fibonacci numbers times ten minutes, without a cap', (t) => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7].map(lookbackMinutes), [10, 10, 20, 30, 50, 80, 130, 210]);
  const f = fixture(t);
  const item = f.add('12.1');
  const start = f.clock.t;
  f.store.setOutcome(item.id, 'auto');
  const seen = [];
  for (let i = 0; i < 5; i++) {
    f.clock.t = f.store.get(item.id).lookback_at;
    assert.deepEqual(f.store.dueLookback().map((x) => x.id), [item.id]);
    seen.push((f.clock.t - start) / MIN);
    f.store.rearmLookback(item.id);
  }
  assert.deepEqual(seen, [10, 20, 40, 70, 120]);
});

test("work for someone outside the company cannot start without Owner's approval, unless Owner handed it over with eyes", (t) => {
  const f = fixture(t);
  const start = (id) => [['outcome', String(id), 'auto'], ['dispatch', String(id), '--session', 'fake-session']];
  // 外部、bot、判断不了、还没查过身份：都不能直接开工。
  for (const [i, kind] of ['external', 'bot', 'unknown', null].entries()) {
    const item = f.add(`60.${i}`, undefined, undefined, { kind });
    for (const args of start(item.id)) assert.throws(() => f.cli(...args), { code: 'NOT_MEMBER' });
    assert.equal(f.cli('show', String(item.id)).item.status, 'new');
  }
  // 按规则记为手动；Owner 说可以做之后，记下他的确认就能派活。
  const approved = f.add('61.1', undefined, undefined, { kind: 'external' });
  f.cli('outcome', String(approved.id), 'manual');
  assert.equal(f.cli('approve', String(approved.id), '--note', 'synthetic confirmation').item.status, 'in_progress');
  assert.equal(f.cli('dispatch', String(approved.id), '--session', 'fake-session').item.sub_session, 'fake-session');
  // Owner 给外部的人发的消息加了 eyes：是他本人交办的。
  const eyed = f.add('62.1', undefined, undefined, { kind: 'external', entry: 'eyes' });
  assert.equal(f.cli('outcome', String(eyed.id), 'auto').item.status, 'in_progress');
  // Owner @自己 交办的事同样是他本人的意思。
  const own = f.add('62.2', undefined, undefined, { kind: 'owner', entry: 'self' });
  assert.equal(f.cli('outcome', String(own.id), 'auto').item.status, 'in_progress');
  // 手动和知会不受影响。
  const manual = f.add('63.1', undefined, undefined, { kind: 'external' });
  assert.equal(f.cli('outcome', String(manual.id), 'manual').item.status, 'awaiting_owner');
});

test('routing an item to a task records where it went without deciding anything, for members and outsiders alike', (t) => {
  const f = fixture(t);
  const outsider = f.add('70.1', '70.0', undefined, { kind: 'external' });
  const routed = f.cli('link', String(outsider.id), '--session', 'fake-task-1').item;
  assert.equal(routed.sub_session, 'fake-task-1');
  assert.equal(routed.status, 'new');
  assert.equal(routed.outcome, null);
  assert.deepEqual(f.cli('list', '--session', 'fake-task-1', '--open').items.map((i) => i.id), [outsider.id]);
  assert.throws(() => f.cli('link', String(outsider.id)), { code: 'SESSION_REQUIRED' });
});

test('a dispatched item is first checked when the bot expects it done, then on the sequence', (t) => {
  const f = fixture(t);
  const item = f.add('13.1');
  const start = f.clock.t;
  const dispatched = f.store.dispatch(item.id, 'fake-session-1', start + 45 * MIN);
  assert.equal(dispatched.status, 'in_progress');
  assert.equal(dispatched.sub_session, 'fake-session-1');
  assert.deepEqual(f.store.dueLookback(), []);
  const seen = [];
  for (let i = 0; i < 4; i++) {
    f.clock.t = f.store.get(item.id).lookback_at;
    seen.push((f.clock.t - start) / MIN);
    f.store.rearmLookback(item.id);
  }
  assert.deepEqual(seen, [45, 55, 65, 85]);
  f.store.close(item.id);
  f.clock.t += 500 * MIN;
  assert.deepEqual(f.store.dueLookback(), []);
});

test('reminders count working minutes and skip nights and weekends', () => {
  assert.equal(addWorkMinutes(sgt(16, 10), 120, WORK), sgt(16, 12));
  // 周五 19:00 只剩 45 个工作分钟，其余 75 分钟落到下周一。
  assert.equal(addWorkMinutes(sgt(20, 19), 120, WORK), sgt(23, 10, 15));
  assert.equal(addWorkMinutes(sgt(21, 15), 120, WORK), sgt(23, 11));
  assert.equal(addWorkMinutes(sgt(17, 7), 30, WORK), sgt(17, 9, 30));
});

test('working time is Monday to Friday between the configured start and end', () => {
  assert.deepEqual([sgt(16, 8, 59), sgt(16, 9), sgt(16, 19, 44), sgt(16, 19, 45), sgt(21, 10)].map((ms) => isWorkTime(ms, WORK)),
    [false, true, true, false, false]);
});

test('the daily brief is due once per workday after its time', () => {
  const config = { briefAt: '09:00', workHours: WORK };
  assert.equal(briefDueDate(sgt(16, 8, 59), config, null), null);
  assert.equal(briefDueDate(sgt(16, 9), config, null), '2026-11-16');
  assert.equal(briefDueDate(sgt(16, 15), config, '2026-11-16'), null);
  assert.equal(briefDueDate(sgt(21, 10), config, '2026-11-20'), null);
  assert.equal(briefDueDate(sgt(16, 10), { briefAt: null, workHours: WORK }, null), null);
});

test('ledger config takes mentions only by default, and timers are off unless given', (t) => {
  const f = fixture(t, { notifyAgent: 'siri' });
  const off = readLedgerConfig(path.join(f.baseDir, 'config.json'));
  assert.deepEqual(off.entries, ['mention']);
  assert.equal(off.rewakeMinutes, null);
  assert.equal(off.briefAt, null);
  fs.writeFileSync(path.join(f.baseDir, 'config.json'), JSON.stringify({ ledger: { entries: ['mention', 'dm', 'eyes', 'bogus'], rewakeMinutes: 30, briefAt: '09:00' } }));
  const on = readLedgerConfig(path.join(f.baseDir, 'config.json'));
  assert.deepEqual(on.entries, ['mention', 'dm', 'eyes']);
  assert.equal(on.batchMinutes, 15);
  assert.equal(on.rewakeMinutes, 30);
  assert.equal(on.briefAt, '09:00');
  assert.equal(on.ownerChannel, null, 'finding Owner through the bot is off unless asked for');
  fs.writeFileSync(path.join(f.baseDir, 'config.json'), JSON.stringify({ ledger: { ownerChannel: 'slack_bot' } }));
  assert.equal(readLedgerConfig(path.join(f.baseDir, 'config.json')).ownerChannel, 'slack_bot');
});

test("when Owner has already said to go ahead, the outcome and his words are recorded together", (t) => {
  const f = fixture(t);
  const handed = f.add('33.1', '33.1', 'CFAKE0001', { kind: 'owner', entry: 'self' });
  const done = f.cli('outcome', String(handed.id), 'semi', '--summary', 'synthetic meeting invite', '--confirmed', 'synthetic: book it');
  assert.equal(done.item.status, 'in_progress');
  assert.equal(done.item.evidence, 'synthetic: book it');
  assert.ok(done.item.approved_at);
  for (const args of [['fyi', '--confirmed', 'synthetic'], ['semi', '--confirmed']]) {
    assert.throws(() => f.cli('outcome', String(f.add(`34.${args.length}${args[0]}`).id), ...args), { code: 'CONFIRMED_INVALID' });
  }
});

test("notices sent to Owner remember which item they are about, and later ones join the first one's thread", (t) => {
  const f = fixture(t);
  const item = f.add('35.1');
  assert.equal(f.store.noticeThread(item.id), null);
  f.store.recordNotice('DFAKEBOT01', '900.1', '900.1', item.id, 'approval');
  f.store.recordNotice('DFAKEBOT01', '900.2', '900.1', item.id, 'done');
  assert.deepEqual({ ...f.store.noticeThread(item.id) }, { channel: 'DFAKEBOT01', thread_ts: '900.1' });
  assert.equal(f.store.noticeItem('DFAKEBOT01', '900.1').id, item.id);
  assert.equal(f.store.noticeItem('DFAKEBOT01', '901.1'), null);
});

test('every item command reports what is still open in the same conversation and batch', (t) => {
  const f = fixture(t);
  const a = f.add('20.1', '20.1');
  const b = f.add('20.2', '20.1');
  const other = f.add('21.1', '21.1');
  f.store.markWoken([a.id, b.id, other.id], 'wbatch');
  const result = f.cli('outcome', String(a.id), 'fyi', '--summary', 'synthetic note');
  assert.equal(result.ok, true);
  assert.equal(result.item.status, 'done');
  assert.equal(result.item.summary, 'synthetic note');
  assert.deepEqual(result.still_open.conversation.map((i) => i.id), [b.id]);
  assert.deepEqual(result.still_open.batch.map((i) => i.id), [other.id]);
  assert.match(result.item.arrived_at, /^2026-11-16T10:00:00\+08:00$/);
});

test('semi-auto gets a default reminder two working hours later; manual has no default reminder unless explicitly given', (t) => {
  const f = fixture(t);
  const semi = f.add('30.1');
  const manual = f.add('31.1');
  const manualExplicit = f.add('31.2');
  const semiRes = f.cli('outcome', String(semi.id), 'semi', '--summary', 'synthetic plan');
  assert.equal(semiRes.item.status, 'awaiting_approval');
  assert.equal(semiRes.item.remind_at, '2026-11-16T12:00:00+08:00');
  assert.equal(f.cli('outcome', String(manual.id), 'manual').item.remind_at, null);
  assert.equal(f.cli('outcome', String(manualExplicit.id), 'manual', '--remind-at', '2026-11-16T15:00:00+08:00').item.remind_at, '2026-11-16T15:00:00+08:00');
  f.cli('stop', String(manualExplicit.id), '--note', 'cleanup');
  assert.deepEqual(f.cli('list', '--status', 'awaiting_approval').items.map((i) => i.id), [semi.id]);
  // 还没有结局的事谈不上确认；缺 --note 也会被拦下。
  const undecided = f.add('32.1');
  assert.throws(() => f.cli('approve', String(semi.id)), { code: 'NOTE_REQUIRED' });
  assert.throws(() => f.cli('approve', String(undecided.id), '--note', 'synthetic yes'), { code: 'NOT_AWAITING_APPROVAL' });
  f.cli('outcome', String(undecided.id), 'fyi');
  // 没确认之前，不能派活、不能直接结掉、也不能改记成自动或知会。
  for (const args of [['dispatch', String(semi.id), '--session', 'fake-session'], ['close', String(semi.id)], ['outcome', String(semi.id), 'auto'], ['outcome', String(semi.id), 'fyi']]) {
    assert.throws(() => f.cli(...args), { code: 'NOT_APPROVED' });
  }
  assert.equal(f.cli('show', String(semi.id)).item.status, 'awaiting_approval');
  const approved = f.cli('approve', String(semi.id), '--note', 'synthetic confirmation');
  assert.equal(approved.item.status, 'in_progress');
  assert.equal(f.cli('close', String(semi.id), '--evidence', 'synthetic evidence').item.status, 'done');
  assert.throws(() => f.cli('outcome', String(semi.id), 'auto'), { code: 'ITEM_CLOSED' });
  assert.equal(f.cli('stop', String(manual.id)).item.status, 'stopped');
  assert.deepEqual(f.cli('list', '--open').items, []);
});

test('the brief lists open items, what the assistant finished on its own, notices and confirmed work since the given time', (t) => {
  const f = fixture(t);
  const open = f.add('40.1');
  const notice = f.add('41.1');
  const semi = f.add('42.1');
  const auto = f.add('43.1');
  f.cli('outcome', String(notice.id), 'fyi');
  f.cli('outcome', String(semi.id), 'semi');
  f.cli('approve', String(semi.id), '--note', 'synthetic confirmation');
  f.cli('outcome', String(auto.id), 'auto');
  f.cli('close', String(auto.id), '--evidence', 'synthetic reply sent');
  // Owner 自己回过而结掉的私聊只报件数。
  for (const ts of ['44.1', '44.2']) f.store.record({ channel: 'DFAKEDM001', messageTs: ts, threadTs: ts, conversation: 'DFAKEDM001', entry: 'dm' });
  assert.equal(f.store.settleOwnerReplied('DFAKEDM001', '44.3'), 2);
  f.clock.t += 60 * MIN;
  const brief = f.cli('brief', '--since', new Date(sgt(16, 9)).toISOString());
  assert.deepEqual(brief.open.map((i) => i.id), [open.id, semi.id]);
  assert.deepEqual(brief.auto_done.map((i) => i.id), [auto.id]);
  assert.deepEqual(brief.fyi.map((i) => i.id), [notice.id]);
  assert.equal(brief.owner_replied, 2);
  assert.deepEqual(brief.approved.map((i) => i.id), [semi.id]);
  const later = f.cli('brief', '--since', new Date(f.clock.t).toISOString());
  assert.deepEqual([later.auto_done, later.fyi, later.owner_replied], [[], [], 0]);
});

test('an item handed back to Owner is reminded again even if it was reminded before', (t) => {
  const f = fixture(t);
  const item = f.add('45.1');
  f.store.setOutcome(item.id, 'semi', { remindAt: f.clock.t + 10 * MIN });
  f.clock.t += 10 * MIN;
  f.store.markReminded(f.store.dueReminders().map((i) => i.id));
  f.store.approve(item.id);
  const later = f.clock.t + 120 * MIN;
  const handed = f.store.handToOwner(item.id, 'reply withheld: synthetic', later);
  assert.equal(handed.status, 'awaiting_owner');
  assert.equal(handed.outcome, 'manual');
  f.clock.t = later;
  assert.deepEqual(f.store.dueReminders().map((i) => i.id), [item.id]);
});

test('commands fail with a code instead of guessing', (t) => {
  const f = fixture(t);
  assert.throws(() => f.cli('close', '999'), { code: 'ITEM_NOT_FOUND' });
  assert.throws(() => f.cli('dispatch', String(f.add('50.1').id)), { code: 'SESSION_REQUIRED' });
  assert.throws(() => f.cli('nonsense'), { code: 'USAGE' });
});

test('an item waiting on Owner that was verified done elsewhere is resolved with its evidence, without approval, and briefed as resolved', (t) => {
  const f = fixture(t);
  const owner = f.add('60.1');
  const approval = f.add('61.1');
  f.cli('outcome', String(owner.id), 'manual');
  f.cli('outcome', String(approval.id), 'semi');
  f.clock.t += 5 * MIN;
  const a = f.cli('resolve', String(owner.id), '--evidence', 'synthetic PR merged');
  // 等 Owner 确认的事不用先 approve：只是记下外面已经办完。
  const b = f.cli('resolve', String(approval.id), '--evidence', 'synthetic deploy finished', '--quiet');
  for (const [res, evidence] of [[a, 'synthetic PR merged'], [b, 'synthetic deploy finished']]) {
    assert.deepEqual([res.ok, res.item.status, res.item.closed_by, res.item.evidence], [true, 'done', 'verified', evidence]);
    assert.equal(res.item.approved_at, null, 'resolving records a fact; it is not an approval');
  }
  assert.equal(f.store.get(owner.id).closed_at, f.clock.t);
  assert.deepEqual(f.store.dueReminders(), [], 'a resolved item is not reminded');
  const brief = f.cli('brief', '--since', new Date(sgt(16, 9)).toISOString());
  assert.deepEqual(brief.resolved.map((i) => i.id), [owner.id, approval.id]);
  assert.deepEqual([brief.open, brief.approved], [[], []]);
});

test('resolve needs evidence and only takes items waiting on Owner', (t) => {
  const f = fixture(t);
  const waiting = f.add('70.1');
  f.cli('outcome', String(waiting.id), 'manual');
  assert.throws(() => f.cli('resolve', String(waiting.id)), { code: 'EVIDENCE_REQUIRED' });
  assert.throws(() => f.cli('resolve', String(waiting.id), '--evidence'), { code: 'EVIDENCE_REQUIRED' });
  assert.throws(() => f.cli('resolve', String(waiting.id), '--evidence', '--quiet'), { code: 'EVIDENCE_REQUIRED' });
  assert.equal(f.store.get(waiting.id).status, 'awaiting_owner');
  assert.throws(() => f.cli('resolve', '999', '--evidence', 'synthetic'), { code: 'ITEM_NOT_FOUND' });

  const fresh = f.add('71.1');
  const working = f.add('72.1');
  f.cli('outcome', String(working.id), 'auto');
  const asked = f.add('73.1');
  f.cli('outcome', String(asked.id), 'auto');
  f.cli('ask', String(asked.id), '--question', 'synthetic question');
  const closed = f.add('74.1');
  f.cli('outcome', String(closed.id), 'fyi');
  const stopped = f.add('75.1');
  f.cli('stop', String(stopped.id));
  for (const item of [fresh, working, asked, closed, stopped]) {
    const before = f.store.get(item.id);
    assert.throws(() => f.cli('resolve', String(item.id), '--evidence', 'synthetic'), { code: 'NOT_AWAITING_OWNER' }, before.status);
    assert.deepEqual(f.store.get(item.id), before);
  }
});

test('owner config: identity and signature come from config.json, invalid IDs are dropped, nothing falls back to a real person', (t) => {
  const dir = fs.mkdtempSync(path.join(here, '.owner-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  const empty = readOwnerConfig(file);
  assert.equal(empty.userId, null);
  assert.equal(empty.signature, "✦ Owner's Assistant");
  fs.writeFileSync(file, JSON.stringify({ owner: {
    name: 'A.B', userId: 'UFAKEOWNER1', selfDmChannel: 'not-a-dm', assistant: { name: 'Consigliere', botUserId: 'UFAKEBOT001' },
    ignoreMentions: ['UFAKEIGNOR1', 42], unsignedDmChannels: ['DFAKEDM0001', 'CFAKECHAN1'],
  } }));
  const owner = readOwnerConfig(file);
  assert.equal(owner.userId, 'UFAKEOWNER1');
  assert.equal(owner.selfDmChannel, null);
  assert.equal(owner.assistantBotUserId, 'UFAKEBOT001');
  assert.deepEqual(owner.ignoreMentions, ['UFAKEIGNOR1']);
  assert.deepEqual(owner.unsignedDmChannels, ['DFAKEDM0001']);
  assert.equal(owner.signature, "✦ A.B's Consigliere");
  assert.ok(owner.signaturePattern.test("done\n✦ a.b's consigliere"));
  assert.ok(!owner.signaturePattern.test("✦ AxB's Consigliere"), 'the dot in the name is literal');
});

test('revise moves awaiting_approval into in_progress while preserving the unapproved semi hard lock until approve', (t) => {
  const f = fixture(t);
  const item = f.add('80.1');
  f.cli('outcome', String(item.id), 'semi', '--topic', 'merge PR #10', '--summary', 'propose merge');
  const revising = f.store.revise(item.id, 'Owner 补充意见：cr 没问题就 approve');
  assert.deepEqual([revising.outcome, revising.status, revising.approved_at, revising.remind_at], ['semi', 'in_progress', null, null]);
  assert.ok(revising.lookback_at > f.clock.t, 'revise arms lookback while assistant works on feedback');
  assert.deepEqual(f.store.dueReminders(), [], 'revising item does not trigger waiting reminder');

  assert.throws(() => f.cli('close', String(item.id), '--evidence', 'bypass'), { code: 'NOT_APPROVED' });
  assert.throws(() => f.cli('outcome', String(item.id), 'auto'), { code: 'NOT_APPROVED' });
  assert.throws(() => f.cli('outcome', String(item.id), 'fyi'), { code: 'NOT_APPROVED' });
  assert.throws(() => f.cli('dispatch', String(item.id), '--session', 'sub-1'), { code: 'NOT_APPROVED' });
  assert.throws(() => f.cli('ask', String(item.id), '--question', 'q'), { code: 'NOT_APPROVED' });

  const reProposed = f.cli('outcome', String(item.id), 'semi', '--summary', 'revised plan');
  assert.equal(reProposed.item.status, 'awaiting_approval');
  f.store.revise(item.id, 'cr 没问题就 approve');
  const approved = f.cli('approve', String(item.id), '--note', 'Owner 补充意见：cr 没问题就 approve');
  assert.equal(approved.item.status, 'in_progress');
  assert.ok(approved.item.approved_at);
  const closed = f.cli('close', String(item.id), '--evidence', 'CR PASS and approved');
  assert.equal(closed.item.status, 'done');
});

test('item-cli stdin flags preserve backticks and special shell characters verbatim', (t) => {
  const f = fixture(t);
  const item = f.add('81.1');
  const summary = '已派 `Code Review Gate`（子任务 `TASK-101`，`$HOME` / `#2045`）';
  const out = runItemCli(['outcome', String(item.id), 'semi', '--topic', 'stdin-test', '--summary-stdin'], { baseDir: f.baseDir, now: () => f.clock.t, stdin: `${summary}\n` });
  assert.equal(out.item.summary, summary);
  assert.throws(() => runItemCli(['outcome', String(item.id), 'semi', '--summary', 'a', '--summary-stdin'], { baseDir: f.baseDir, now: () => f.clock.t, stdin: 'b' }), { code: 'USAGE' });

  const approved = runItemCli(['approve', String(item.id), '--note-stdin'], { baseDir: f.baseDir, now: () => f.clock.t, stdin: 'Owner 原话：`cr 没问题就 approve`\n' });
  assert.equal(approved.item.evidence, 'Owner 原话：`cr 没问题就 approve`');
  const closed = runItemCli(['close', String(item.id), '--evidence-stdin'], { baseDir: f.baseDir, now: () => f.clock.t, stdin: '已完成 `#2045` 审查与 Approve\n' });
  assert.equal(closed.item.evidence, '已完成 `#2045` 审查与 Approve');

  const askItem = f.add('82.1');
  f.cli('outcome', String(askItem.id), 'auto');
  const asked = runItemCli(['ask', String(askItem.id), '--question-stdin'], { baseDir: f.baseDir, now: () => f.clock.t, stdin: '是否包含 `$VAR` 与 ``code``？\n' });
  assert.equal(asked.item.question, '是否包含 `$VAR` 与 ``code``？');
});
