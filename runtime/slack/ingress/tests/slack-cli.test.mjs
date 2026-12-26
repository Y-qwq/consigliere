import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 全部使用虚构的频道、用户和内容；账本建在每个用例自己的临时目录里。
const here = path.dirname(fileURLToPath(import.meta.url));
const payloadDir = path.join(here, '..', 'payload');
const { runCli, findSecret } = await import(pathToFileURL(path.join(payloadDir, 'slack-cli.mjs')));
const { openItems } = await import(pathToFileURL(path.join(payloadDir, 'items.mjs')));
const { runItemCommand } = await import(pathToFileURL(path.join(payloadDir, 'item-cli.mjs')));
const { buildPlanBlock, buildContainerBlocks, buildLinkButtonsBlock, buildTableBlock, buildContextBlock, buildRichTextBlock, oneLineMarkdown } = await import(pathToFileURL(path.join(payloadDir, 'owner-channel.mjs')));

const SIG_AUTOPILOT = "✦ Owner's Siri · AI Autopilot";
const SIG_TRIGGERED = "✦ Owner's Siri · Triggered by Owner";
// 主人与助理的身份来自 config.json 的 owner 段；测试用虚构 ID。
const OWNER_ID = 'UFAKEOWNER1';
const SELF_DM = 'DFAKESELF01';
const UNSIGNED_DM = 'DFAKEUNSIG1';
const OWNER_CONFIG = { name: 'Owner', userId: OWNER_ID, selfDmChannel: SELF_DM, assistant: { name: 'Siri', botUserId: 'UFAKESIRI01' }, unsignedDmChannels: [UNSIGNED_DM] };
const monday10 = Date.UTC(2026, 10, 16, 2, 0);
// 运行时拼出来的假凭据，仓库里不出现完整的匹配串。
const fakeToken = ['xo', 'xb-'].join('') + 'F'.repeat(24);
const bodyMarkdown = (body) => body.blocks?.find((b) => b.type === 'markdown')?.text ?? body.markdown_text ?? body.text;
const actionIds = (body) => body.blocks?.find((b) => b.type === 'actions')?.elements?.map((e) => e.action_id) ?? [];

function fixture(t, { slack = () => ({ ok: true, ts: '900.1', channel: 'CFAKECHAN1' }), bot = false, uploadOk = true, ledger = {} } = {}) {
  const baseDir = fs.mkdtempSync(path.join(here, '.bridge-fake-'));
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
  const ledgerConfig = { ...(bot ? { ownerChannel: 'slack_bot' } : {}), ...ledger };
  fs.writeFileSync(path.join(baseDir, 'config.json'), JSON.stringify({ notifyAgent: 'siri', owner: OWNER_CONFIG, ...(Object.keys(ledgerConfig).length ? { ledger: ledgerConfig } : {}) }));
  fs.writeFileSync(path.join(baseDir, 'secrets.json'), JSON.stringify({ SLACK_USER_TOKEN: 'fake-user-token', SLACK_BOT_TOKEN: 'fake-bot-token' }));
  const now = () => monday10;
  const calls = [], tokens = [];
  const fetch = async (url, options) => {
    // 图片的字节传到 Slack 给的上传地址，不经过 API。
    if (!url.startsWith('https://slack.com/api/')) {
      calls.push({ method: 'upload', url, bytes: options.body.length });
      tokens.push(options.headers.Authorization ?? null);
      return { ok: uploadOk, status: uploadOk ? 200 : 500 };
    }
    // 写接口发 JSON，只读接口发表单。
    const call = { method: url.split('/').pop(), body: options.body.startsWith('{') ? JSON.parse(options.body) : Object.fromEntries(new URLSearchParams(options.body)) };
    calls.push(call);
    tokens.push(options.headers.Authorization.replace('Bearer ', ''));
    return { json: async () => slack(call, options.headers.Authorization.replace('Bearer ', '')) };
  };
  const withStore = (fn) => {
    const store = openItems(path.join(baseDir, 'items.sqlite'), { now });
    try { return fn(store); } finally { store.closeDb(); }
  };
  const item = withStore((store) => store.record({
    channel: 'CFAKECHAN1', messageTs: '500.2', threadTs: '500.0', conversation: 'CFAKECHAN1:500.0', requester: 'UFAKEASKER', entry: 'mention',
  }).item);
  const cli = (...argv) => runCli(argv, { baseDir, env: {}, fetch, now });
  const sentTs = () => { try { return JSON.parse(fs.readFileSync(path.join(baseDir, 'sent-ts.json'), 'utf8')); } catch { return []; } };
  return { baseDir, calls, tokens, item, cli, withStore, sentTs, fetch, now };
}

// bot 通道打开时的虚构 Slack：bot 私聊是 DFAKEBOT01，每次发消息给一个新的 ts。
function botSlack() {
  let seq = 0;
  return (call) => {
    if (call.method === 'conversations.open') return { ok: true, channel: { id: 'DFAKEBOT01' } };
    if (call.method === 'chat.getPermalink') return { ok: true, permalink: `https://slack.invalid/archives/${call.body.channel}/p${call.body.message_ts.replace('.', '')}` };
    if (call.method === 'users.info') return { ok: true, user: { id: call.body.user, real_name: 'Synthetic Asker' } };
    if (call.method === 'conversations.info') return { ok: true, channel: { id: call.body.channel, name: 'synthetic-channel' } };
    if (call.method === 'chat.postMessage') return { ok: true, ts: `${800 + ++seq}.1`, channel: call.body.channel };
    return { ok: true };
  };
}
const posts = (f) => f.calls.map((c, i) => ({ ...c, token: f.tokens[i] })).filter((c) => c.method === 'chat.postMessage');

test('a reply by item number goes to the thread of that item, signed, and is noted on the item', async (t) => {
  const f = fixture(t);
  const result = await f.cli('reply-item', String(f.item.id), 'synthetic', 'conclusion');
  assert.equal(result.code, 0);
  assert.equal(result.output.ok, true);
  assert.equal(f.calls.length, 1);
  const { method, body } = f.calls[0];
  assert.equal(method, 'chat.postMessage');
  assert.equal(body.channel, 'CFAKECHAN1');
  assert.equal(body.thread_ts, '500.0');
  assert.deepEqual(body.blocks[0], { type: 'markdown', text: 'synthetic conclusion' }, 'the body is standard Markdown for Slack to render');
  assert.equal(body.blocks.at(-1).elements[0].text, SIG_AUTOPILOT);
  assert.ok(body.text.endsWith(SIG_AUTOPILOT));
  const stored = f.withStore((store) => store.get(f.item.id));
  assert.equal(stored.reply_channel, 'CFAKECHAN1');
  assert.equal(stored.reply_ts, '900.1');
  assert.deepEqual(f.sentTs(), ['900.1'], 'the bridge must recognise this message as sent by the assistant');
});

test('the caller cannot switch the signature off', async (t) => {
  const f = fixture(t);
  await f.cli('--no-sig', 'reply-item', String(f.item.id), 'synthetic conclusion');
  const raw = await f.cli('--no-sig', 'reply', 'CFAKECHAN2', '700.0', 'synthetic note');
  assert.equal(raw.output.noSigIgnored, true);
  for (const call of f.calls) assert.equal(call.body.blocks.at(-1).elements[0].text, SIG_AUTOPILOT);
  // 配置在 unsignedDmChannels 里的私聊保持不带标识。
  await f.cli('send', UNSIGNED_DM, '-', 'synthetic question');
  assert.equal(f.calls[2].body.blocks, undefined);
  assert.equal(f.calls[2].body.thread_ts, undefined);
});

test('a reply that looks like it carries a credential is not sent, and the item goes to Owner', async (t) => {
  const f = fixture(t);
  const result = await f.cli('reply-item', String(f.item.id), `the token is ${fakeToken}`);
  assert.equal(result.code, 2);
  assert.deepEqual(result.output, { ok: false, error: 'SECRET_PATTERN', rule: 'slack-token', item_id: f.item.id, handed_to_owner: true, notice: 'off' });
  assert.equal(f.calls.length, 0);
  const stored = f.withStore((store) => store.get(f.item.id));
  assert.equal(stored.status, 'awaiting_owner');
  assert.equal(stored.outcome, 'manual');
  assert.equal(stored.remind_at, monday10 + 120 * 60000);
  assert.equal(stored.reply_ts, null);
  const raw = await f.cli('send', 'CFAKECHAN2', '-', `key ${fakeToken}`);
  assert.equal(raw.code, 2);
  assert.equal(f.calls.length, 0);
});

test('credential formats are caught and ordinary engineering text is not', () => {
  const samples = {
    'private-key': '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----',
    'slack-token': fakeToken,
    'slack-app-token': ['xa', 'pp-'].join('') + '1-' + 'A'.repeat(20),
    'github-token': ['gh', 'p_'].join('') + 'a'.repeat(36),
    'provider-token': ['s', 'k-ant-'].join('') + 'b'.repeat(30),
    'aws-access-key': ['AK', 'IA'].join('') + 'ABCDEFGHIJKLMNOP',
    'slack-webhook': ['https://hooks.slack', '.com/services/'].join('') + 'TFAKE/BFAKE/fake',
    jwt: ['ey', 'J'].join('') + 'a'.repeat(14) + '.' + 'b'.repeat(14) + '.' + 'c'.repeat(14),
    'bearer-literal': ['Bea', 'rer '].join('') + 'd'.repeat(32),
    'credential-url': ['https://user', ':pass', '@host.invalid/path'].join(''),
  };
  for (const [rule, sample] of Object.entries(samples)) assert.equal(findSecret(`before ${sample} after`), rule);
  for (const ordinary of [
    'Reviewed https://github.com/example/repo/pull/123, commit 4450aeab53b605b0a2b2dc8281667f3f160d76e7 looks fine.',
    'The task-id is 0f8fad5b-d9cb-469f-a165-70867728950e and the skeleton loader ships Monday.',
    'Use the Bearer scheme with your own token; see the docs at https://docs.example.invalid/auth.',
  ]) assert.equal(findSecret(ordinary), null);
});

test('the conversation of an item can be read: the whole thread, or the recent messages of a plain direct message', async (t) => {
  const slack = (call) => {
    if (call.method === 'conversations.replies') return { ok: true, messages: [{ ts: '500.0', user: 'UFAKEASKER', text: 'synthetic root' }, { ts: '500.2', user: 'UFAKEASKER', text: 'synthetic ask' }, { ts: '500.3', bot_id: 'BFAKE', text: 'synthetic bot note' }] };
    if (call.method === 'conversations.history') return { ok: true, messages: [{ ts: '601.0', user: 'UFAKEOTHER', text: 'newer' }, { ts: '600.1', user: 'UFAKEOTHER', text: 'older' }] };
    if (call.method === 'users.info') return { ok: true, user: { real_name: `Synthetic ${call.body.user}` } };
    return { ok: false, error: 'unexpected' };
  };
  const f = fixture(t, { slack });
  const thread = await f.cli('thread-item', String(f.item.id));
  assert.equal(thread.code, 0);
  assert.deepEqual(f.calls[0], { method: 'conversations.replies', body: { channel: 'CFAKECHAN1', ts: '500.0', limit: '200' } });
  assert.deepEqual(thread.output.messages.map((m) => [m.ts, m.name, m.bot, m.is_item === true]), [
    ['500.0', 'Synthetic UFAKEASKER', false, false], ['500.2', 'Synthetic UFAKEASKER', false, true], ['500.3', null, true, false],
  ]);
  const dm = f.withStore((store) => store.record({ channel: 'DFAKEDM001', messageTs: '600.1', threadTs: '600.1', conversation: 'DFAKEDM001', requester: 'UFAKEOTHER', entry: 'dm' }).item);
  const recent = await f.cli('thread-item', String(dm.id));
  assert.deepEqual(recent.output.messages.map((m) => m.text), ['older', 'newer'], 'oldest first');
  assert.equal((await f.cli('thread-item', '9999')).output.error, 'ITEM_NOT_FOUND');
});

test("in Owner's own DM only the message he handed over and what follows it are read", async (t) => {
  const selfDm = SELF_DM;
  const slack = (call) => {
    if (call.method === 'conversations.replies') return { ok: true, messages: [{ ts: '700.0', user: 'UFAKEOWNER', text: 'an earlier private note' }, { ts: '700.4', user: 'UFAKEOWNER', text: 'synthetic handover' }, { ts: '700.6', user: 'UFAKEOWNER', text: 'one more detail' }] };
    if (call.method === 'users.info') return { ok: true, user: { real_name: 'Synthetic Owner' } };
    return { ok: false, error: 'unexpected' };
  };
  const f = fixture(t, { slack });
  const own = f.withStore((store) => store.record({ channel: selfDm, messageTs: '700.4', threadTs: '700.0', conversation: `${selfDm}:700.0`, requester: 'UFAKEOWNER', entry: 'self' }).item);
  const read = await f.cli('thread-item', String(own.id));
  assert.deepEqual(read.output.messages.map((m) => m.text), ['synthetic handover', 'one more detail']);
  assert.ok(f.calls.every((call) => call.method !== 'conversations.history'), 'the rest of the DM is never listed');
  // Owner 在这个 thread 里再 @自己 一次是另一件事；读它时仍从他最早交办的那一条读起，前面的私人笔记照样读不到。
  const next = f.withStore((store) => store.record({ channel: selfDm, messageTs: '700.6', threadTs: '700.0', conversation: `${selfDm}:700.0`, requester: 'UFAKEOWNER', entry: 'self' }).item);
  const again = await f.cli('thread-item', String(next.id));
  assert.deepEqual(again.output.messages.map((m) => [m.text, Boolean(m.is_item)]), [['synthetic handover', false], ['one more detail', true]]);
});

test('eyes are added to the message of the item, and an existing one is left alone', async (t) => {
  const f = fixture(t, { slack: (call) => (f.calls.length === 1 ? { ok: true } : { ok: false, error: 'already_reacted' }) });
  const first = await f.cli('eyes-item', String(f.item.id));
  const second = await f.cli('eyes-item', String(f.item.id));
  assert.deepEqual(f.calls[0], { method: 'reactions.add', body: { channel: 'CFAKECHAN1', timestamp: '500.2', name: 'eyes' } });
  assert.deepEqual([first.output.added, second.output.added], [true, false]);
  assert.deepEqual([first.code, second.code], [0, 0]);
});

test('recording an item as automatic puts eyes on its message; other outcomes do not, and a failed reaction does not undo the outcome', async (t) => {
  let slack = () => ({ ok: true });
  const f = fixture(t, { slack: (call) => slack(call) });
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  const add = (messageTs) => f.withStore((store) => {
    const { item } = store.record({ channel: 'CFAKECHAN1', messageTs, threadTs: messageTs, conversation: `CFAKECHAN1:${messageTs}`, requester: 'UFAKEASKER', entry: 'mention' });
    return store.enrich(item.id, { requesterKind: 'member' });
  });
  const auto = await record('outcome', String(add('510.1').id), 'auto');
  assert.equal(auto.item.status, 'in_progress');
  assert.equal(auto.eyes, 'added');
  assert.deepEqual(f.calls, [{ method: 'reactions.add', body: { channel: 'CFAKECHAN1', timestamp: '510.1', name: 'eyes' } }]);
  // 半自动、手动、知会都不加。
  for (const [ts, outcome] of [['511.1', 'semi'], ['512.1', 'manual'], ['513.1', 'fyi']]) {
    const other = await record('outcome', String(add(ts).id), outcome);
    assert.equal(other.eyes, undefined);
  }
  assert.equal(f.calls.length, 1);
  // 已经有 eyes（Owner 自己加的）算成功；Slack 拒绝或请求失败时，结局照样记上。
  slack = () => ({ ok: false, error: 'already_reacted' });
  assert.equal((await record('outcome', String(add('514.1').id), 'auto')).eyes, 'already_there');
  slack = () => ({ ok: false, error: 'missing_scope' });
  const refused = await record('outcome', String(add('515.1').id), 'auto');
  slack = () => { throw new Error('synthetic network failure'); };
  const broken = await record('outcome', String(add('516.1').id), 'auto');
  assert.deepEqual([refused.eyes, refused.item.status, broken.eyes, broken.item.status], ['failed', 'in_progress', 'failed', 'in_progress']);
  // 不允许记成自动档的事（请求方不是公司成员）不加。
  const outsider = f.withStore((store) => store.record({ channel: 'CFAKECHAN1', messageTs: '517.1', threadTs: '517.1', conversation: 'CFAKECHAN1:517.1', requester: 'UFAKEGUEST', entry: 'mention' }).item);
  const before = f.calls.length;
  await assert.rejects(record('outcome', String(outsider.id), 'auto'), { code: 'NOT_MEMBER' });
  assert.equal(f.calls.length, before);
});

test('an unknown item or a refused post changes nothing', async (t) => {
  const f = fixture(t, { slack: () => ({ ok: false, error: 'channel_not_found' }) });
  const unknown = await f.cli('reply-item', '999', 'synthetic conclusion');
  assert.deepEqual(unknown, { code: 1, output: { ok: false, error: 'ITEM_NOT_FOUND' } });
  assert.equal(f.calls.length, 0);
  const refused = await f.cli('reply-item', String(f.item.id), 'synthetic conclusion');
  assert.equal(refused.code, 1);
  assert.equal(refused.output.error, 'channel_not_found');
  const stored = f.withStore((store) => store.get(f.item.id));
  assert.equal(stored.reply_ts, null);
  assert.equal(stored.status, 'new');
  assert.deepEqual(f.sentTs(), []);
});

test('the earlier reply, react and unreact commands keep their arguments and output, plus who sent it', async (t) => {
  const f = fixture(t);
  const reply = await f.cli('reply', 'CFAKECHAN2', '700.0', 'synthetic', 'note');
  assert.deepEqual(reply, { code: 0, output: { ok: true, ts: '900.1', channel: 'CFAKECHAN1', omitSignature: false, error: undefined, as: 'owner' } });
  assert.equal(f.calls[0].body.thread_ts, '700.0');
  await f.cli('react', 'CFAKECHAN2', '700.0', ':eyes:');
  await f.cli('unreact', 'CFAKECHAN2', '700.0', 'eyes');
  assert.deepEqual(f.calls.slice(1).map((c) => [c.method, c.body.name]), [['reactions.add', 'eyes'], ['reactions.remove', 'eyes']]);
  assert.equal((await f.cli('nonsense')).code, 1);
});

test("with the bot channel on, Owner hears in the bot's DM when an item waits on him and when work he would want to know about is done", async (t) => {
  const f = fixture(t, { slack: botSlack(), bot: true });
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  const add = (messageTs, entry = 'mention') => f.withStore((store) => {
    const { item } = store.record({ channel: 'CFAKECHAN1', messageTs, threadTs: messageTs, conversation: `CFAKECHAN1:${messageTs}`, requester: 'UFAKEASKER', entry });
    return store.enrich(item.id, { requesterKind: 'member' });
  });
  const semi = await record('outcome', String(f.item.id), 'semi', '--topic', 'synthetic merge', '--summary', 'merge the synthetic PR into main');
  assert.equal(semi.notice, 'sent');
  const [askHead, askDetail] = posts(f);
  assert.equal(askHead.token, 'fake-bot-token');
  assert.equal(askHead.body.channel, 'DFAKEBOT01');
  assert.equal(askHead.body.thread_ts, undefined);
  assert.equal(bodyMarkdown(askHead.body), [
    '**🟡 等你确认｜synthetic merge**',
    `Synthetic Asker · #synthetic-channel · #${f.item.id} · [原消息](https://slack.invalid/archives/CFAKECHAN1/p5002)`,
    '**方案**：merge the synthetic PR into main',
  ].join('\n'), 'the head notice is a compact summary card with action buttons');
  assert.deepEqual(actionIds(askHead.body), ['item_approve', 'item_revise', 'item_takeover', 'item_reject']);
  assert.equal(askDetail.body.thread_ts, '801.1', 'full details go into the thread so status edits never overwrite history');
  assert.equal(askDetail.body.markdown_text, '**🟡 等你确认**\n\n**方案**：merge the synthetic PR into main');
  assert.equal(f.tokens[f.calls.findIndex((c) => c.method === 'chat.getPermalink')], 'fake-user-token', 'the link is looked up as Owner');
  assert.equal(f.tokens[f.calls.findIndex((c) => c.method === 'users.info')], 'fake-user-token');
  assert.equal(f.tokens[f.calls.findIndex((c) => c.method === 'conversations.info')], 'fake-bot-token');
  assert.equal(f.withStore((store) => store.get(f.item.id)).topic, 'synthetic merge');
  // Owner 确认后执行完：告诉他办完了，发在同一个 thread 里。确认这一步本身不发通知。
  await record('approve', String(f.item.id), '--note', 'synthetic yes');
  assert.equal(posts(f).length, 2);
  const closed = await record('close', String(f.item.id), '--evidence', 'merged');
  assert.equal(closed.notice, 'sent');
  assert.equal(posts(f)[2].body.thread_ts, '801.1', 'the first notice about the item was posted as 801.1');
  assert.equal(bodyMarkdown(posts(f)[2].body), '**✅ 办完了**\n\n**结果**：merged');
  assert.equal(posts(f)[2].body.blocks, undefined, 'done follow-up stays quiet without forcing an @owner mention block');
  // 手动：交给他处理（主楼带按钮 + thread 详情）。自动办完：告诉他。知会、他已经确认过的半自动：不发。
  assert.equal((await record('outcome', String(add('520.1').id), 'manual', '--summary', 'needs your call')).notice, 'sent');
  const manualHead = posts(f)[3];
  const manualDetail = posts(f)[4];
  assert.match(bodyMarkdown(manualHead.body), /^\*\*🔴 交给你处理｜Synthetic Asker · #synthetic-channel\*\*\n.+ · #\d+ · \[原消息\]\(.+\)\n\*\*要你处理\*\*：needs your call/,
    'without a topic the first line says who and where');
  assert.deepEqual(actionIds(manualHead.body), ['item_resolve', 'item_delegate', 'item_revise', 'item_stop']);
  assert.equal(manualDetail.body.thread_ts, manualHead.body.thread_ts ? manualHead.body.thread_ts : '804.1');
  const auto = add('521.1');
  await record('outcome', String(auto.id), 'auto');
  assert.equal((await record('close', String(auto.id), '--evidence', 'answered the synthetic question')).notice, 'sent');
  const before = posts(f).length;
  assert.equal((await record('outcome', String(add('522.1').id), 'fyi')).notice, undefined);
  const told = add('523.1', 'self');
  const confirmed = await record('outcome', String(told.id), 'semi', '--summary', 'synthetic invite', '--confirmed', 'synthetic: send it');
  assert.equal(confirmed.notice, undefined);
  assert.equal(confirmed.item.status, 'in_progress');
  assert.equal(posts(f).length, before);
  // 记下了每条通知说的是哪件事。
  assert.equal(f.withStore((store) => store.noticeItem('DFAKEBOT01', '801.1').id), f.item.id);
  assert.equal(f.withStore((store) => store.getMeta('owner_bot_channel')), 'DFAKEBOT01');
});

test('items in the same conversation reuse the existing head card and quiet note follow-ups do not force @owner mentions', async (t) => {
  const f = fixture(t, { slack: botSlack(), bot: true });
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  // 第一件事建主楼卡（801.1）+ 首条 thread detail（802.1）。
  const first = await record('outcome', String(f.item.id), 'manual', '--topic', 'synthetic thread', '--summary', 'first manual ask');
  assert.equal(first.notice, 'sent');
  const topPostsBefore = posts(f).filter((p) => !p.body.thread_ts);
  assert.equal(topPostsBefore.length, 1);

  // 追加 note 不强 @ 主人。
  const noteOut = await f.cli('notify-item', String(f.item.id), '--kind', 'note', '--text', 'quiet progress update');
  assert.equal(noteOut.code, 0);
  const notePost = posts(f).at(-1);
  assert.equal(notePost.body.thread_ts, '801.1');
  assert.equal(notePost.body.blocks, undefined, 'note follow-up does not attach an @owner section block');

  // 同一个 conversation 来第二件事：复用 801.1 主楼卡原地 update，不新发第二张顶层卡。
  const secondItem = f.withStore((store) => {
    const { item } = store.record({ channel: 'CFAKECHAN1', messageTs: '500.9', threadTs: '500.0', conversation: 'CFAKECHAN1:500.0', requester: 'UFAKEASKER', entry: 'mention' });
    return store.enrich(item.id, { requesterKind: 'member' });
  });
  const second = await record('outcome', String(secondItem.id), 'semi', '--topic', 'synthetic second step', '--summary', 'second approval ask');
  assert.equal(second.notice, 'sent');
  const topPostsAfter = posts(f).filter((p) => !p.body.thread_ts);
  assert.equal(topPostsAfter.length, 1, 'same conversation must not post a second top-level card');
  const threadReply = posts(f).at(-1);
  assert.equal(threadReply.body.thread_ts, '801.1', 'second item details join the shared head thread');
  assert.equal(threadReply.body.blocks?.[1]?.type, 'section', 'approval follow-up keeps @owner mention');
  const headUpdates = f.calls.filter((c) => c.method === 'chat.update' && c.body.ts === '801.1');
  assert.ok(headUpdates.some((u) => bodyMarkdown(u.body).includes('等你确认｜synthetic second step')), 'shared head card is refreshed to second item state');

  // 第二件事状态变化（resolve）时，仍能顺着共享主楼刷新 801.1。
  const updatesBeforeResolve = f.calls.filter((c) => c.method === 'chat.update' && c.body.ts === '801.1').length;
  await record('resolve', String(secondItem.id), '--evidence', 'done externally');
  const updatesAfterResolve = f.calls.filter((c) => c.method === 'chat.update' && c.body.ts === '801.1');
  assert.equal(updatesAfterResolve.length, updatesBeforeResolve + 1);
  assert.match(bodyMarkdown(updatesAfterResolve.at(-1).body), /已办完/);

  // 当旧主楼卡仍有未结事项（第一件仍 awaiting_owner）时，同对话另一件显式 close --notify：
  // 追发进当前活跃主楼 thread 且显式 @ 主人，同时不覆盖主楼卡仍挂着的活跃状态。
  const siblingItem = f.withStore((store) => {
    const { item } = store.record({ channel: 'CFAKECHAN1', messageTs: '500.10', threadTs: '500.0', conversation: 'CFAKECHAN1:500.0', requester: 'UFAKEASKER', entry: 'mention' });
    return store.enrich(item.id, { requesterKind: 'member' });
  });
  await record('outcome', String(siblingItem.id), 'auto', '--topic', 'synthetic async pr');
  await f.cli('reply-item', String(siblingItem.id), 'workaround posted in thread');
  const updatesBeforeSibling = f.calls.filter((c) => c.method === 'chat.update' && c.body.ts === '801.1').length;
  const siblingClosed = await record('close', String(siblingItem.id), '--evidence', 'opened PR #999 for review', '--notify');
  assert.equal(siblingClosed.notice, 'sent');
  assert.equal(posts(f).filter((p) => !p.body.thread_ts).length, 1, 'active head card is still reused');
  const siblingReply = posts(f).at(-1);
  assert.equal(siblingReply.body.thread_ts, '801.1');
  assert.equal(siblingReply.body.blocks?.[1]?.type, 'section', 'explicit close --notify mentions owner in reused thread');
  assert.equal(
    f.calls.filter((c) => c.method === 'chat.update' && c.body.ts === '801.1').length,
    updatesBeforeSibling,
    'done notice on shared active card must not clobber the active head card',
  );

  // 当旧主楼卡下所有事项都结单/已停后，同一对话的新事项不再埋进陈年旧楼，而是新开顶层主楼卡。
  await record('resolve', String(f.item.id), '--evidence', 'first manual item finished');
  const laterWave = f.withStore((store) => {
    const { item } = store.record({ channel: 'CFAKECHAN1', messageTs: '500.20', threadTs: '500.0', conversation: 'CFAKECHAN1:500.0', requester: 'UFAKEASKER', entry: 'mention' });
    return store.enrich(item.id, { requesterKind: 'member' });
  });
  await record('outcome', String(laterWave.id), 'auto', '--topic', 'later wave pr');
  await f.cli('reply-item', String(laterWave.id), 'later wave reply in thread');
  const laterClosed = await record('close', String(laterWave.id), '--evidence', 'opened PR #1000 ready to merge', '--notify');
  assert.equal(laterClosed.notice, 'sent');
  const topPostsWave2 = posts(f).filter((p) => !p.body.thread_ts);
  assert.equal(topPostsWave2.length, 2, 'completed old head card must not swallow a new wave');
  assert.match(bodyMarkdown(topPostsWave2[1].body), /办完了｜later wave pr/);
});

test('a summary that looks like it carries a credential is not passed on to Owner', async (t) => {
  const f = fixture(t, { slack: botSlack(), bot: true });
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  await record('outcome', String(f.item.id), 'semi', '--summary', `use ${fakeToken}`);
  assert.ok(!bodyMarkdown(posts(f)[0].body).includes(fakeToken));
  assert.match(bodyMarkdown(posts(f)[0].body), /像有密钥或凭据，没有发出/);
  assert.ok(!bodyMarkdown(posts(f)[1].body).includes(fakeToken));
  const refused = await f.cli('notify-item', String(f.item.id), `the token is ${fakeToken}`);
  assert.equal(refused.code, 2);
  assert.equal(posts(f).length, 2);
});

test("with the bot channel off, nothing goes to the bot's DM and the commands say so", async (t) => {
  const f = fixture(t);
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  assert.equal((await record('outcome', String(f.item.id), 'manual')).notice, 'off');
  assert.deepEqual((await f.cli('notify-item', String(f.item.id), 'synthetic question')).output, { ok: true, item_id: f.item.id, notice: 'off' });
  assert.equal(f.calls.length, 0);
});

test("the assistant can ask Owner something about an item in the bot's DM", async (t) => {
  const f = fixture(t, { slack: botSlack(), bot: true });
  const asked = await f.cli('notify-item', String(f.item.id), 'which', 'branch?');
  assert.equal(asked.output.notice, 'sent');
  assert.match(bodyMarkdown(posts(f)[0].body), new RegExp(`^\\*\\*💬 助理有事找你｜Synthetic Asker · #synthetic-channel\\*\\*\\n.+ · #${f.item.id} · \\[原消息\\]\\(.+\\)\\nwhich branch\\?`));
  assert.equal(posts(f)[1].body.thread_ts, '801.1');
  assert.equal(posts(f)[1].body.markdown_text, '**💬 助理有事找你**\n\nwhich branch?');
  assert.equal((await f.cli('notify-item', String(f.item.id))).output.error, 'USAGE');
});

test('a reply too long for one Slack message is handed back instead of being cut off', async (t) => {
  const f = fixture(t);
  const result = await f.cli('reply-item', String(f.item.id), 'x'.repeat(12000));
  assert.deepEqual([result.code, result.output.error], [1, 'BODY_TOO_LONG']);
  assert.equal(f.calls.length, 0);
});

test("an item Owner handed over in the bot's DM is answered there by the bot, without the signature or eyes", async (t) => {
  const f = fixture(t, { slack: botSlack(), bot: true });
  const item = f.withStore((store) => {
    store.setMeta('owner_bot_channel', 'DFAKEBOT01');
    const { item } = store.record({ channel: 'DFAKEBOT01', messageTs: '600.1', threadTs: '600.1', conversation: 'DFAKEBOT01:600.1', requester: 'UFAKEOWNER1', entry: 'self' });
    return item;
  });
  const reply = await f.cli('reply-item', String(item.id), 'synthetic answer');
  assert.equal(reply.code, 0);
  const [sent] = posts(f);
  assert.equal(sent.token, 'fake-bot-token');
  assert.deepEqual([sent.body.channel, sent.body.thread_ts, sent.body.markdown_text], ['DFAKEBOT01', '600.1', 'synthetic answer']);
  assert.deepEqual(f.sentTs(), [], 'messages from the bot are recognised by the bot itself, not by the sent list');
  assert.equal(f.withStore((store) => store.get(item.id)).reply_ts, '801.1');
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  assert.equal((await record('outcome', String(item.id), 'auto')).eyes, 'not_needed');
  assert.equal((await record('close', String(item.id), '--evidence', 'synthetic')).notice, undefined, 'the bot already answered in that thread');
  assert.equal(f.calls.filter((c) => c.method === 'reactions.add').length, 0);
  assert.equal(posts(f).length, 1);
});

test("closing or stopping an item takes off the eyes the assistant added, never Owner's own; a failed removal does not undo the close", async (t) => {
  let slack = () => ({ ok: true });
  const f = fixture(t, { slack: (call) => slack(call) });
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  const add = (messageTs) => f.withStore((store) => {
    const { item } = store.record({ channel: 'CFAKECHAN1', messageTs, threadTs: messageTs, conversation: `CFAKECHAN1:${messageTs}`, requester: 'UFAKEASKER', entry: 'mention' });
    return store.enrich(item.id, { requesterKind: 'member' });
  });
  const removals = () => f.calls.map((c, i) => ({ ...c, token: f.tokens[i] })).filter((c) => c.method === 'reactions.remove');
  // 助理加的 eyes：结掉时以同一个账号去掉，账上不再记着。
  const done = add('520.1');
  await record('outcome', String(done.id), 'auto');
  const closed = await record('close', String(done.id), '--evidence', 'synthetic');
  assert.deepEqual([closed.item.status, closed.eyes], ['done', 'removed']);
  assert.deepEqual(removals().map((c) => [c.body.timestamp, c.body.name, c.token]), [['520.1', 'eyes', 'fake-user-token']]);
  assert.equal(f.withStore((store) => store.get(done.id)).eyes_by, null);
  // 叫停同样去掉。
  const stopped = add('521.1');
  await record('outcome', String(stopped.id), 'auto');
  assert.equal((await record('stop', String(stopped.id))).eyes, 'removed');
  // 原消息上已经有 eyes（Owner 自己加的）：助理没加，结掉时不碰。
  const owners = add('522.1');
  slack = () => ({ ok: false, error: 'already_reacted' });
  await record('outcome', String(owners.id), 'auto');
  slack = () => ({ ok: true });
  assert.equal((await record('close', String(owners.id))).eyes, 'none');
  // 没记成自动档、从没加过 eyes 的事也不碰。
  assert.equal((await record('close', String(add('523.1').id))).eyes, 'none');
  assert.deepEqual(removals().map((c) => c.body.timestamp), ['520.1', '521.1']);
  // 去不掉时事情照样结掉，输出写明；已经没有了算去掉。
  const stuck = add('524.1');
  await record('outcome', String(stuck.id), 'auto');
  slack = () => ({ ok: false, error: 'missing_scope' });
  const failed = await record('close', String(stuck.id));
  assert.deepEqual([failed.item.status, failed.eyes], ['done', 'failed']);
  assert.equal(f.withStore((store) => store.get(stuck.id)).eyes_by, 'user');
  const gone = add('525.1');
  slack = () => ({ ok: true });
  await record('outcome', String(gone.id), 'auto');
  slack = () => ({ ok: false, error: 'no_reaction' });
  assert.equal((await record('close', String(gone.id))).eyes, 'removed');
});

test("the bot's eyes on Owner's message in the bot's DM come off with the bot's token when the item is closed", async (t) => {
  const f = fixture(t, { slack: botSlack(), bot: true });
  const item = f.withStore((store) => {
    store.setMeta('owner_bot_channel', 'DFAKEBOT01');
    const { item } = store.record({ channel: 'DFAKEBOT01', messageTs: '610.1', threadTs: '610.1', conversation: 'DFAKEBOT01:610.1', requester: 'UFAKEOWNER1', entry: 'self' });
    store.setEyes(item.id, 'bot');
    return item;
  });
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  await record('outcome', String(item.id), 'auto');
  const closed = await record('close', String(item.id), '--evidence', 'synthetic');
  assert.equal(closed.eyes, 'removed');
  const removed = f.calls.map((c, i) => ({ ...c, token: f.tokens[i] })).filter((c) => c.method === 'reactions.remove');
  assert.deepEqual(removed.map((c) => [c.body.channel, c.body.timestamp, c.token]), [['DFAKEBOT01', '610.1', 'fake-bot-token']]);
});

test("bot eyes added on handoff are reused on outcome auto (without overwriting eyes_by) and removed when archived as fyi", async (t) => {
  const f = fixture(t, { slack: botSlack(), bot: true });
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  const addBotEyes = (messageTs) => f.withStore((store) => {
    const { item } = store.record({ channel: 'CFAKECHAN1', messageTs, threadTs: messageTs, conversation: `CFAKECHAN1:${messageTs}`, requester: 'UFAKETRUSTED', entry: 'mention' });
    store.enrich(item.id, { requesterKind: 'member' });
    store.setEyes(item.id, 'bot');
    return store.get(item.id);
  });
  // bridge 交接时已由 bot 加过 :eyes:：即使 channelIdentity 默认为 owner，outcome auto 也不重复加或改写成 user，结单仍用 bot token 撤回。
  const autoItem = addBotEyes('611.1');
  const autoRes = await record('outcome', String(autoItem.id), 'auto', '--topic', 'trusted alert');
  assert.equal(autoRes.eyes, 'already_there');
  assert.equal(f.calls.filter((c) => c.method === 'reactions.add').length, 0);
  assert.equal(f.withStore((store) => store.get(autoItem.id)).eyes_by, 'bot');
  const closed = await record('close', String(autoItem.id), '--evidence', 'synthetic');
  assert.equal(closed.eyes, 'removed');
  assert.equal(f.withStore((store) => store.get(autoItem.id)).eyes_by, null);

  // bridge 交接时已加过 :eyes: 的事项被记为 fyi 时，直接一并撤回 :eyes:。
  const fyiItem = addBotEyes('611.2');
  const fyiRes = await record('outcome', String(fyiItem.id), 'fyi', '--topic', 'noise alert');
  assert.deepEqual([fyiRes.item.status, fyiRes.eyes], ['done', 'removed']);
  assert.equal(f.withStore((store) => store.get(fyiItem.id)).eyes_by, null);
  const removed = f.calls.map((c, i) => ({ ...c, token: f.tokens[i] })).filter((c) => c.method === 'reactions.remove');
  assert.deepEqual(
    removed.map((c) => [c.body.channel, c.body.timestamp, c.token]),
    [['CFAKECHAN1', '611.1', 'fake-bot-token'], ['CFAKECHAN1', '611.2', 'fake-bot-token']],
  );
});

// 能上传文件的虚构 Slack：每次要上传地址给一个新的文件编号。
// 分享成功后，thread 里出现一条带着这些文件的消息（ts 950.1）。
function fileSlack(base = () => ({ ok: true, ts: '900.1', channel: 'CFAKECHAN1' }), { share = () => ({ ok: true }) } = {}) {
  let seq = 0, shared = null;
  return (call, token) => {
    if (call.method === 'files.getUploadURLExternal') return { ok: true, upload_url: `https://files.slack.invalid/upload/${++seq}`, file_id: `FFAKEFILE${seq}` };
    if (call.method === 'files.completeUploadExternal') {
      const res = share(call);
      if (res.ok) shared = JSON.parse(call.body.files);
      return res;
    }
    if (call.method === 'conversations.replies') {
      return { ok: true, messages: [{ ts: '940.1' }, ...(shared ? [{ ts: '950.1', files: shared.map((f) => ({ id: f.id })) }] : [])] };
    }
    return base(call, token);
  };
}
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]);
const writeFile = (f, name, data) => { const file = path.join(f.baseDir, name); fs.writeFileSync(file, data); return file; };

test('a reply can carry screenshots: text and images go out as one signed message, and only real images are accepted', async (t) => {
  const f = fixture(t, { slack: fileSlack() });
  const save = writeFile(f, 'save.png', PNG);
  const drawer = writeFile(f, 'drawer.jpg', JPEG);
  const result = await f.cli('reply-item', String(f.item.id), 'synthetic', '--image', save, 'conclusion', '--image', drawer);
  assert.equal(result.code, 0);
  assert.deepEqual(result.output.images, { ok: true, count: 2 });
  assert.deepEqual(f.calls.map((c) => c.method), [
    'files.getUploadURLExternal', 'upload', 'files.getUploadURLExternal', 'upload', 'files.completeUploadExternal', 'conversations.replies',
  ], 'the images are uploaded first, then shared together with the text in one message');
  assert.equal(posts(f).length, 0, 'no separate text message');
  const [first, firstBytes] = f.calls;
  assert.deepEqual([first.body.filename, first.body.length, firstBytes.bytes], ['save.png', String(PNG.length), PNG.length]);
  const share = f.calls.find((c) => c.method === 'files.completeUploadExternal');
  assert.deepEqual(JSON.parse(share.body.files), [{ id: 'FFAKEFILE1', title: 'save.png' }, { id: 'FFAKEFILE2', title: 'drawer.jpg' }]);
  assert.deepEqual([share.body.channel_id, share.body.thread_ts, share.body.initial_comment], ['CFAKECHAN1', '500.0', undefined]);
  assert.deepEqual(JSON.parse(share.body.blocks), [
    { type: 'markdown', text: 'synthetic conclusion' },
    { type: 'context', elements: [{ type: 'mrkdwn', text: SIG_AUTOPILOT }] },
  ], 'the text rides with the images, signed, so the bridge knows the assistant sent it; the image paths are not part of the text');
  // 消息的 ts 从 thread 里带这些图片的那一条找到，记到事项上，也记入助理发过的消息。
  assert.deepEqual([result.output.ts, result.output.channel], ['950.1', 'CFAKECHAN1']);
  assert.equal(f.withStore((store) => store.get(f.item.id)).reply_ts, '950.1');
  assert.ok(f.sentTs().includes('950.1'));
  assert.ok(f.tokens.filter(Boolean).every((tk) => tk === 'fake-user-token'));

  // 不是图片的文件（按文件头判断）、不存在的文件：整条不发。
  const before = f.calls.length;
  const disguised = writeFile(f, 'secrets.png', 'synthetic plain text, not an image');
  assert.deepEqual([(await f.cli('reply-item', String(f.item.id), 'synthetic', '--image', disguised)).output.error], ['NOT_AN_IMAGE']);
  assert.equal((await f.cli('reply-item', String(f.item.id), 'synthetic', '--image', path.join(f.baseDir, 'missing.png'))).output.error, 'IMAGE_NOT_FOUND');
  assert.equal((await f.cli('reply-item', String(f.item.id), 'synthetic', '--image', f.baseDir)).output.error, 'IMAGE_NOT_FOUND');
  assert.equal((await f.cli('reply-item', String(f.item.id), 'synthetic', '--image')).output.error, 'USAGE');
  assert.equal(f.calls.length, before);
});

test('a failed upload sends nothing; when text and images cannot go out together, the text goes alone and the images are reported', async (t) => {
  const failing = fixture(t, { slack: fileSlack(), uploadOk: false });
  const image = writeFile(failing, 'shot.png', PNG);
  const refused = await failing.cli('reply-item', String(failing.item.id), 'synthetic', '--image', image);
  assert.deepEqual([refused.code, refused.output.error], [1, 'IMAGE_UPLOAD_FAILED']);
  assert.equal(posts(failing).length, 0);
  assert.equal(failing.withStore((store) => store.get(failing.item.id)).reply_ts, null);

  const f = fixture(t, { slack: fileSlack(undefined, { share: () => ({ ok: false, error: 'synthetic_error' }) }) });
  const result = await f.cli('reply-item', String(f.item.id), 'synthetic', '--image', writeFile(f, 'shot.png', PNG));
  assert.deepEqual([result.code, result.output.ok, result.output.images], [0, true, { ok: false, error: 'synthetic_error' }],
    'the text went out, so the caller must not send it again');
  assert.equal(posts(f).length, 1);
  assert.deepEqual(f.calls.map((c) => c.method).slice(-2), ['files.completeUploadExternal', 'chat.postMessage']);
  assert.equal(f.withStore((store) => store.get(f.item.id)).reply_ts, '900.1');
});

test("in the bot's DM the bot posts the text and images together, without the signature", async (t) => {
  const f = fixture(t, { slack: fileSlack(botSlack()), bot: true });
  const item = f.withStore((store) => {
    store.setMeta('owner_bot_channel', 'DFAKEBOT01');
    return store.record({ channel: 'DFAKEBOT01', messageTs: '600.1', threadTs: '600.1', conversation: 'DFAKEBOT01:600.1', requester: 'UFAKEOWNER1', entry: 'self' }).item;
  });
  const result = await f.cli('reply-item', String(item.id), 'synthetic answer', '--image', writeFile(f, 'shot.png', PNG));
  assert.deepEqual(result.output.images, { ok: true, count: 1 });
  const share = f.calls.find((c) => c.method === 'files.completeUploadExternal');
  assert.deepEqual([share.body.channel_id, share.body.thread_ts, share.body.initial_comment], ['DFAKEBOT01', '600.1', undefined]);
  assert.deepEqual(JSON.parse(share.body.blocks), [{ type: 'markdown', text: 'synthetic answer' }]);
  assert.equal(posts(f).length, 0);
  assert.equal(result.output.ts, '950.1');
  assert.deepEqual(f.sentTs(), [], 'messages from the bot are recognised by the bot itself');
  const apiTokens = f.calls.map((c, i) => [c.method, f.tokens[i]]);
  assert.ok(apiTokens.filter(([m]) => m.startsWith('files.')).every(([, tk]) => tk === 'fake-bot-token'));
  assert.deepEqual(apiTokens.filter(([m]) => m === 'conversations.replies').map(([, tk]) => tk), ['fake-user-token'],
    "the message is looked up as Owner: reading never depends on the bot being in the conversation");
});

// 频道切到 bot 之后的虚构 Slack：bot 看得见的对话按 kinds 回答，看不见的报 channel_not_found；
// Owner 的身份能读多人私聊，读频道报 missing_scope（他的 token 没有 channels:read、groups:read）。
// joined 是 bot 能发言的频道：公开频道有 chat:write.public 不用加入，私有频道要被邀请。
function channelSlack({ kinds = {}, mpims = [], joined = ['CFAKECHAN1'] } = {}) {
  let seq = 0;
  return (call, token) => {
    if (call.method === 'conversations.info') {
      const id = call.body.channel;
      if (token === 'fake-bot-token') return kinds[id] ? { ok: true, channel: { id, ...kinds[id] } } : { ok: false, error: 'channel_not_found' };
      return mpims.includes(id) ? { ok: true, channel: { id, is_mpim: true } } : { ok: false, error: 'missing_scope' };
    }
    if (['chat.postMessage', 'reactions.add', 'reactions.remove'].includes(call.method) && token === 'fake-bot-token' && !joined.includes(call.body.channel)) {
      return { ok: false, error: 'not_in_channel' };
    }
    if (call.method === 'chat.postMessage') return { ok: true, ts: `${700 + ++seq}.1`, channel: call.body.channel };
    return { ok: true };
  };
}
const botChannels = (options = {}) => {
  const slack = channelSlack(options);
  return { ledger: { channelIdentity: 'bot' }, slack };
};
const withToken = (f) => f.calls.map((c, i) => ({ ...c, token: f.tokens[i] }));

test('with channels switched to the bot, a reply in a channel comes from the bot, unsigned; the kind of conversation is asked once', async (t) => {
  const f = fixture(t, botChannels({ kinds: { CFAKECHAN1: { is_channel: true } } }));
  const result = await f.cli('reply-item', String(f.item.id), 'synthetic', 'conclusion');
  assert.deepEqual([result.code, result.output.ok, result.output.as], [0, true, 'bot']);
  const [post] = withToken(f).filter((c) => c.method === 'chat.postMessage');
  assert.equal(post.token, 'fake-bot-token');
  assert.deepEqual([post.body.channel, post.body.thread_ts], ['CFAKECHAN1', '500.0']);
  assert.deepEqual(post.body.blocks, [{ type: 'markdown', text: 'synthetic conclusion' }], 'the bot speaks for itself: no signature');
  assert.equal(post.body.text, 'synthetic conclusion');
  assert.deepEqual(f.sentTs(), [], 'the bridge recognises the bot by its user, not by sent-ts.json');
  assert.equal(f.withStore((store) => store.get(f.item.id)).reply_ts, '701.1');

  await f.cli('reply-item', String(f.item.id), 'again');
  assert.equal(f.calls.filter((c) => c.method === 'conversations.info').length, 1, 'the kind is remembered in the ledger');
});

test('with channels switched to the bot, direct and group messages stay with Owner, signed', async (t) => {
  const f = fixture(t, botChannels({ mpims: ['GFAKEMPIM1'] }));
  const [dm, group] = f.withStore((store) => [
    store.record({ channel: 'DFAKEDM001', messageTs: '510.1', threadTs: '510.1', conversation: 'DFAKEDM001', requester: 'UFAKEASKER', entry: 'mention' }).item,
    store.record({ channel: 'GFAKEMPIM1', messageTs: '520.1', threadTs: '520.1', conversation: 'GFAKEMPIM1:520.1', requester: 'UFAKEASKER', entry: 'mention' }).item,
  ]);
  for (const item of [dm, group]) {
    const result = await f.cli('reply-item', String(item.id), 'synthetic');
    assert.deepEqual([result.code, result.output.as], [0, 'owner']);
  }
  const replies = withToken(f).filter((c) => c.method === 'chat.postMessage');
  assert.deepEqual(replies.map((c) => [c.body.channel, c.token]), [['DFAKEDM001', 'fake-user-token'], ['GFAKEMPIM1', 'fake-user-token']]);
  assert.ok(replies.every((c) => c.body.blocks.at(-1).elements[0].text === SIG_AUTOPILOT));
  assert.deepEqual(withToken(f).filter((c) => c.method === 'conversations.info').map((c) => [c.body.channel, c.token]),
    [['GFAKEMPIM1', 'fake-bot-token'], ['GFAKEMPIM1', 'fake-user-token']], 'a direct message is known by its ID; a group message is asked about');
});

test('a private channel the bot was not invited to gets no reply until Owner decides; as Owner it goes out only when asked', async (t) => {
  const f = fixture(t, botChannels({ joined: [] }));
  const refused = await f.cli('reply-item', String(f.item.id), 'synthetic');
  assert.deepEqual([refused.code, refused.output.error], [1, 'BOT_NOT_IN_CHANNEL']);
  assert.equal(withToken(f).filter((c) => c.method === 'chat.postMessage' && c.token === 'fake-user-token').length, 0, 'no quiet switch to Owner');
  assert.equal(f.withStore((store) => store.get(f.item.id)).reply_ts, null);

  const usingOwner = await f.cli('reply-item', String(f.item.id), 'synthetic', '--as-owner');
  assert.deepEqual([usingOwner.code, usingOwner.output.as], [0, 'owner']);
  const last = withToken(f).filter((c) => c.method === 'chat.postMessage').at(-1);
  assert.equal(last.token, 'fake-user-token');
  assert.equal(last.body.blocks.at(-1).elements[0].text, SIG_TRIGGERED);
  assert.ok(!last.body.text.includes('--as-owner'));
});

test('when the kind of conversation cannot be told, nothing is sent', async (t) => {
  const f = fixture(t, { ledger: { channelIdentity: 'bot' }, slack: (call) => (call.method === 'conversations.info' ? { ok: false, error: 'ratelimited' } : { ok: true, ts: '900.1' }) });
  const result = await f.cli('reply-item', String(f.item.id), 'synthetic');
  assert.deepEqual([result.code, result.output.error], [1, 'CONVERSATION_KIND_UNKNOWN']);
  assert.equal(posts(f).length, 0);
  assert.equal(f.withStore((store) => store.getMeta(`conversation_kind:${f.item.channel}`)), null, 'an unknown answer is not remembered');
});

test('with channels switched to the bot, eyes are the bot\'s where it is a member and Owner\'s where it is not; each comes off with the token that put it on', async (t) => {
  const f = fixture(t, botChannels({ kinds: { CFAKECHAN1: { is_channel: true } } }));
  const added = await f.cli('eyes-item', String(f.item.id));
  assert.deepEqual([added.code, added.output.added], [0, true]);
  assert.equal(f.withStore((store) => store.get(f.item.id)).eyes_by, 'bot');
  const removed = await f.cli('uneyes-item', String(f.item.id));
  assert.deepEqual([removed.code, removed.output.removed], [0, true]);
  assert.deepEqual(withToken(f).filter((c) => c.method.startsWith('reactions.')).map((c) => [c.method, c.token]),
    [['reactions.add', 'fake-bot-token'], ['reactions.remove', 'fake-bot-token']]);

  // bot 不在的频道：加表情要先加入，不为此加入，由 Owner 的账号加；回复仍由 bot 发。
  const outside = fixture(t, botChannels({ kinds: { CFAKECHAN1: { is_channel: true } }, joined: [] }));
  const byOwner = await outside.cli('eyes-item', String(outside.item.id));
  assert.deepEqual([byOwner.code, byOwner.output.added, byOwner.output.by], [0, true, 'owner']);
  assert.deepEqual(withToken(outside).filter((c) => c.method === 'reactions.add').map((c) => c.token), ['fake-bot-token', 'fake-user-token']);
  assert.equal(outside.withStore((store) => store.get(outside.item.id)).eyes_by, 'user');
  await outside.cli('uneyes-item', String(outside.item.id));
  assert.equal(withToken(outside).find((c) => c.method === 'reactions.remove').token, 'fake-user-token');
});

test('with channels switched to the bot, screenshots are shared by the bot and the message is looked up as Owner', async (t) => {
  const base = channelSlack({ kinds: { CFAKECHAN1: { is_channel: true } } });
  const f = fixture(t, { ledger: { channelIdentity: 'bot' }, slack: fileSlack(base) });
  const result = await f.cli('reply-item', String(f.item.id), 'synthetic', '--image', writeFile(f, 'shot.png', PNG));
  assert.deepEqual([result.code, result.output.as, result.output.images, result.output.ts], [0, 'bot', { ok: true, count: 1 }, '950.1']);
  const share = withToken(f).find((c) => c.method === 'files.completeUploadExternal');
  assert.equal(share.token, 'fake-bot-token');
  assert.deepEqual(JSON.parse(share.body.blocks), [{ type: 'markdown', text: 'synthetic' }]);
  assert.equal(withToken(f).find((c) => c.method === 'conversations.replies').token, 'fake-user-token');
  assert.deepEqual(f.sentTs(), []);
});

test('with the switch left off, channels keep replying as Owner and nothing asks about the conversation', async (t) => {
  const f = fixture(t, { ledger: { channelIdentity: 'owner' } });
  const result = await f.cli('reply-item', String(f.item.id), 'synthetic');
  assert.deepEqual([result.code, result.output.as], [0, 'owner']);
  assert.ok(f.tokens.every((tk) => tk === 'fake-user-token'));
  assert.equal(f.calls.filter((c) => c.method === 'conversations.info').length, 0);
});

test("when an item no longer needs Owner, its first notice is rewritten to the new state instead of a new message; when it needs him again he still gets one", async (t) => {
  const f = fixture(t, { slack: botSlack(), bot: true });
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  const updates = () => f.calls.filter((c) => c.method === 'chat.update');
  const semi = await record('outcome', String(f.item.id), 'semi', '--topic', 'synthetic merge', '--summary', 'merge the synthetic PR');
  assert.deepEqual([semi.notice, semi.head], ['sent', 'not_needed'], 'the notice just sent already shows the state');
  assert.equal(updates().length, 0);
  // 主楼 + thread 第 1 条详情
  assert.equal(posts(f).length, 2);
  assert.deepEqual(actionIds(posts(f)[0].body), ['item_approve', 'item_revise', 'item_takeover', 'item_reject']);

  // Owner 确认：不另发，主楼改成"已确认，在办"并移除按钮；thread 第 1 条原方案不动。
  const approved = await record('approve', String(f.item.id), '--note', 'synthetic yes');
  assert.equal(approved.head, 'updated');
  assert.equal(posts(f).length, 2);
  const [first] = updates();
  assert.equal(f.tokens[f.calls.indexOf(first)], 'fake-bot-token');
  assert.deepEqual([first.body.channel, first.body.ts], ['DFAKEBOT01', '801.1']);
  assert.match(bodyMarkdown(first.body), /^\*\*🔵 已确认，在办｜synthetic merge\*\*\n.+ · #\d+ · \[原消息\]\(.+\)\n\*\*方案\*\*：merge the synthetic PR/);
  assert.deepEqual(actionIds(first.body), []);

  // 办完：thread 里照旧追加结果，主楼改成"已办完"并保持无按钮。
  const closed = await record('close', String(f.item.id), '--evidence', 'merged');
  assert.deepEqual([closed.notice, closed.head], ['sent', 'updated']);
  assert.match(bodyMarkdown(updates().at(-1).body), /^\*\*✅ 已办完｜synthetic merge\*\*[\s\S]*\*\*结果\*\*：merged/);
  assert.deepEqual(actionIds(updates().at(-1).body), []);

  // 先等确认、后来改成交给他处理：往 thread 追加新通知，主楼改成"交给你处理"并切换按钮。
  const other = f.withStore((store) => {
    const { item } = store.record({ channel: 'CFAKECHAN1', messageTs: '530.1', threadTs: '530.1', conversation: 'CFAKECHAN1:530.1', requester: 'UFAKEASKER', entry: 'mention' });
    return store.enrich(item.id, { requesterKind: 'member' });
  });
  await record('outcome', String(other.id), 'semi', '--topic', 'synthetic invite', '--summary', 'send the invite');
  const before = posts(f).length;
  const manual = await record('outcome', String(other.id), 'manual', '--summary', 'you send it');
  assert.deepEqual([manual.notice, manual.head], ['sent', 'updated']);
  assert.equal(posts(f).length, before + 1);
  assert.match(bodyMarkdown(updates().at(-1).body), /^\*\*🔴 交给你处理｜synthetic invite\*\*[\s\S]*\*\*要你处理\*\*：you send it/);
  assert.deepEqual(actionIds(updates().at(-1).body), ['item_resolve', 'item_delegate', 'item_revise', 'item_stop']);
  const stopped = await record('stop', String(other.id), '--note', 'Owner dropped it');
  assert.equal(stopped.head, 'updated');
  assert.match(bodyMarkdown(updates().at(-1).body), /^\*\*⚪ 已停｜synthetic invite\*\*[\s\S]*\*\*停在\*\*：Owner dropped it/);
  assert.deepEqual(actionIds(updates().at(-1).body), []);

  // bot 私聊里交办的事没有自成一条的通知，不改。
  const told = f.withStore((store) => store.record({ channel: 'DFAKEBOT01', messageTs: '540.1', threadTs: '540.1', conversation: 'DFAKEBOT01:540.1', requester: 'UFAKEOWNER1', entry: 'self' }).item);
  await record('outcome', String(told.id), 'manual', '--summary', 'synthetic');
  const count = updates().length;
  assert.equal((await record('stop', String(told.id))).head, 'not_needed');
  assert.equal(updates().length, count);
});

test("work the assistant did on its own is not reported to Owner again when the bot answered in the thread; it is when the answer was in his name or the assistant asks", async (t) => {
  const base = channelSlack({ kinds: { CFAKECHAN1: { is_channel: true }, CFAKECHAN2: { is_channel: true }, CFAKECHAN3: { is_channel: true }, CFAKECHAN4: { is_channel: true } }, mpims: ['GFAKEMPIM1'], joined: ['CFAKECHAN1', 'CFAKECHAN2', 'CFAKECHAN3', 'CFAKECHAN4', 'DFAKEBOT01'] });
  const bot = botSlack();
  const f = fixture(t, { ledger: { ownerChannel: 'slack_bot', channelIdentity: 'bot' }, slack: (call, token) => (['conversations.open', 'chat.getPermalink', 'users.info'].includes(call.method) ? bot(call) : base(call, token)) });
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  const add = (channel, messageTs) => f.withStore((store) => {
    const { item } = store.record({ channel, messageTs, threadTs: messageTs, conversation: `${channel}:${messageTs}`, requester: 'UFAKEASKER', entry: 'mention' });
    return store.enrich(item.id, { requesterKind: 'member' });
  });
  const toOwnerTop = () => withToken(f).filter((c) => c.method === 'chat.postMessage' && c.body.channel === 'DFAKEBOT01' && !c.body.thread_ts).length;

  // 频道里 bot 回了：结掉时不再私聊 Owner，只进简报。
  const answered = add('CFAKECHAN1', '550.1');
  await record('outcome', String(answered.id), 'auto');
  assert.equal((await f.cli('reply-item', String(answered.id), 'synthetic answer')).output.as, 'bot');
  assert.equal(f.withStore((store) => store.get(answered.id)).reply_as, 'bot');
  const quiet = await record('close', String(answered.id), '--evidence', 'answered');
  assert.equal(quiet.notice, undefined);
  assert.equal(toOwnerTop(), 0);

  // bot 回过原 thread 且显式加了 --notify（如先回复同事、后异步新开 PR 等主人合入）：照样私聊告诉他。
  const asyncPr = add('CFAKECHAN2', '551.1');
  await record('outcome', String(asyncPr.id), 'auto', '--topic', 'async pr follow-up');
  await f.cli('reply-item', String(asyncPr.id), 'shared workaround in thread');
  assert.equal((await record('close', String(asyncPr.id), '--evidence', 'opened PR #1001 ready to merge', '--notify')).notice, 'sent');
  assert.equal(toOwnerTop(), 1);

  // Owner 确认后执行、bot 在 thread 里回过且未加 --notify 的：同样不再私聊。
  const confirmed = add('CFAKECHAN3', '553.1');
  await record('outcome', String(confirmed.id), 'semi', '--summary', 'synthetic plan', '--confirmed', 'synthetic go');
  await f.cli('reply-item', String(confirmed.id), 'synthetic done');
  assert.equal((await record('close', String(confirmed.id), '--evidence', 'done after confirmation')).notice, undefined);
  assert.equal(toOwnerTop(), 1);

  // 没有回复、加了 --notify：照样告诉他（主楼 1 条 + thread 详情 1 条）。
  const silent = add('CFAKECHAN4', '554.1');
  await record('outcome', String(silent.id), 'auto');
  assert.equal((await record('close', String(silent.id), '--evidence', 'pushed with Owner\'s account', '--notify')).notice, 'sent');
  assert.equal(toOwnerTop(), 2);

  // 回复用的是 Owner 的账号（多人私聊）：告诉他。
  const inGroup = add('GFAKEMPIM1', '552.1');
  await record('outcome', String(inGroup.id), 'auto');
  assert.equal((await f.cli('reply-item', String(inGroup.id), 'synthetic')).output.as, 'owner');
  assert.equal((await record('close', String(inGroup.id), '--evidence', 'answered as Owner')).notice, 'sent');
  assert.equal(toOwnerTop(), 3);

  // 已有自身主楼卡的事项显式 close --notify：追发到该卡 thread 并显式 @ 主人。
  const approvedCard = add('CFAKECHAN5', '555.1');
  await record('outcome', String(approvedCard.id), 'semi', '--topic', 'card notify check', '--summary', 'need approval');
  await record('approve', String(approvedCard.id), '--note', 'go ahead');
  await f.cli('reply-item', String(approvedCard.id), 'replied in channel');
  const cardClosed = await record('close', String(approvedCard.id), '--evidence', 'opened PR #1002', '--notify');
  assert.equal(cardClosed.notice, 'sent');
  const cardThreadReply = posts(f).at(-1);
  assert.equal(cardThreadReply.body.blocks?.[1]?.type, 'section', 'explicit close --notify mentions owner in existing item thread');
});

test("when Owner asks for it privately, the reply goes to him in the bot's DM as a new message, not to the thread, and is never rewritten as a status", async (t) => {
  const f = fixture(t, { slack: fileSlack(botSlack()), bot: true });
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  f.withStore((store) => store.enrich(f.item.id, { requesterKind: 'member' }));
  await record('outcome', String(f.item.id), 'auto', '--topic', 'synthetic lookup');
  const result = await f.cli('reply-item', String(f.item.id), 'synthetic', 'findings', '--to-owner');
  assert.deepEqual([result.code, result.output.as, result.output.to], [0, 'bot', 'owner']);
  const [sent] = posts(f);
  assert.equal(posts(f).length, 1, 'nothing goes to the thread');
  assert.deepEqual([sent.token, sent.body.channel, sent.body.thread_ts], ['fake-bot-token', 'DFAKEBOT01', undefined]);
  assert.match(sent.body.markdown_text, /^\*\*📩 私发给你｜synthetic lookup\*\*\nSynthetic Asker · #synthetic-channel · #\d+\n\nsynthetic findings\n\[原消息\]\(https:\/\/slack\.invalid\/archives\/CFAKECHAN1\/p5002\)$/);
  const stored = f.withStore((store) => store.get(f.item.id));
  assert.deepEqual([stored.reply_channel, stored.reply_as], ['DFAKEBOT01', 'bot']);
  assert.equal(f.withStore((store) => store.noticeItem('DFAKEBOT01', result.output.ts).id), f.item.id, "Owner's reply under it comes back to this item");
  // 结掉：不再另外告诉他，也不把私发的内容改写成状态。
  const closed = await record('close', String(f.item.id), '--evidence', 'sent to Owner');
  assert.deepEqual([closed.notice, closed.head], [undefined, 'not_needed']);
  assert.equal(f.calls.filter((c) => c.method === 'chat.update').length, 0);

  // 带图：图文同一条发到 bot 私聊，ts 从私聊最近的消息里找。
  const g = fixture(t, { slack: (call, token) => (call.method === 'conversations.history' ? { ok: true, messages: [{ ts: '960.1', files: [{ id: 'FFAKEFILE1' }] }] } : fileSlack(botSlack())(call, token)), bot: true });
  const withImage = await g.cli('reply-item', String(g.item.id), 'synthetic', '--to-owner', '--image', writeFile(g, 'shot.png', PNG));
  assert.deepEqual([withImage.code, withImage.output.images, withImage.output.ts], [0, { ok: true, count: 1 }, '960.1']);
  const share = g.calls.find((c) => c.method === 'files.completeUploadExternal');
  assert.deepEqual([share.body.channel_id, share.body.thread_ts], ['DFAKEBOT01', undefined]);
  assert.match(JSON.parse(share.body.blocks)[0].text, /^\*\*📩 私发给你/);
  assert.equal(posts(g).length, 0);

  // 两个去向不能同时要；bot 通道没开时不发。
  assert.equal((await f.cli('reply-item', String(f.item.id), 'x', '--to-owner', '--as-owner')).output.error, 'USAGE');
  const off = fixture(t);
  assert.equal((await off.cli('reply-item', String(off.item.id), 'x', '--to-owner')).output.error, 'OWNER_CHANNEL_OFF');
  assert.equal(off.calls.length, 0);
});

test("when Owner has spoken in the conversation since the item came in, he is not told again in the bot's DM that it is done", async (t) => {
  const f = fixture(t, { slack: botSlack(), bot: true });
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  f.withStore((store) => store.enrich(f.item.id, { requesterKind: 'member' }));
  await record('outcome', String(f.item.id), 'auto');
  // bridge 记下 Owner 在这个 thread 里说过话（时间不早于这件事到达）。
  f.withStore((store) => store.setMeta(`owner_spoke:${f.item.conversation}`, String(f.now())));
  const closed = await record('close', String(f.item.id), '--evidence', "approved with Owner's GitHub account", '--notify');
  assert.equal(closed.notice, 'not_needed', 'he is in the thread and saw it there');
  assert.equal(posts(f).length, 0);

  // 他说话早于这件事到达：照样告诉他。
  const later = f.withStore((store) => {
    const { item } = store.record({ channel: 'CFAKECHAN1', messageTs: '560.1', threadTs: '500.0', conversation: 'CFAKECHAN1:500.0', requester: 'UFAKEASKER', entry: 'mention' });
    store.setMeta(`owner_spoke:${item.conversation}`, String(item.arrived_at - 1));
    return store.enrich(item.id, { requesterKind: 'member' });
  });
  await record('outcome', String(later.id), 'auto');
  assert.equal((await record('close', String(later.id), '--evidence', 'done', '--notify')).notice, 'sent');
});

test('asking the requester needs a question and a requester who can answer; the item waits on them and shows in the open items', async (t) => {
  const f = fixture(t);
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  await assert.rejects(record('ask', String(f.item.id), '--question', 'which page?'), { code: 'NOT_MEMBER' }, 'a requester of unknown kind is not asked');
  f.withStore((store) => store.enrich(f.item.id, { requesterKind: 'member' }));
  await assert.rejects(record('ask', String(f.item.id)), { code: 'QUESTION_REQUIRED' });
  const asked = await record('ask', String(f.item.id), '--question', 'which page?', '--wait-minutes', '30');
  assert.deepEqual([asked.item.status, asked.item.question], ['awaiting_requester', 'which page?']);
  assert.ok(asked.item.lookback_at);
  assert.deepEqual(f.withStore((store) => store.list({ open: true }).map((i) => i.id)), [f.item.id], 'it is still open while waiting');
  const closed = f.withStore((store) => { store.close(f.item.id, 'done'); return store.get(f.item.id); });
  assert.equal(closed.status, 'done');
  await assert.rejects(record('ask', String(f.item.id), '--question', 'again?'), { code: 'ITEM_CLOSED' });
});

test('a routine post without an item follows the channel identity: the bot in channels, Owner signed in DMs', async (t) => {
  const f = fixture(t, { slack: botSlack(), ledger: { channelIdentity: 'bot' } });
  const top = await f.cli('send', 'CFAKECHAN2', '-', 'synthetic daily');
  assert.equal(top.code, 0);
  assert.equal(top.output.as, 'bot');
  const thread = await f.cli('send', 'CFAKECHAN2', '700.0', 'synthetic update');
  assert.equal(thread.output.as, 'bot');
  const sent = posts(f);
  assert.equal(sent.length, 2);
  for (const post of sent) {
    assert.equal(post.token, 'fake-bot-token');
    assert.deepEqual(post.body.blocks, [{ type: 'markdown', text: post.body.text }], 'the bot speaks for itself, no signature');
  }
  assert.equal(sent[0].body.thread_ts, undefined);
  assert.equal(sent[1].body.thread_ts, '700.0');
  assert.deepEqual(f.sentTs(), [], 'the bridge recognises the bot by its user, not by sent-ts');

  const dm = await f.cli('send', 'DFAKEPEER1', '-', 'synthetic note');
  assert.equal(dm.output.as, 'owner');
  const owner = await f.cli('send', 'CFAKECHAN2', '-', 'synthetic note', '--as-owner');
  assert.equal(owner.output.as, 'owner');
  const signed = posts(f).slice(2);
  assert.deepEqual(signed.map((p) => [p.token, p.body.blocks.at(-1).elements[0].text]), [
    ['fake-user-token', SIG_AUTOPILOT],
    ['fake-user-token', SIG_TRIGGERED],
  ]);
});

test('a routine post the bot cannot make is reported, not sent as Owner', async (t) => {
  const slack = (call, token) => {
    if (call.method === 'conversations.info') return { ok: true, channel: { id: call.body.channel } };
    if (call.method === 'chat.postMessage' && token === 'fake-bot-token') return { ok: false, error: 'not_in_channel' };
    return { ok: true, ts: '900.1' };
  };
  const f = fixture(t, { slack, ledger: { channelIdentity: 'bot' } });
  const result = await f.cli('send', 'CFAKECHAN2', '-', 'synthetic daily');
  assert.equal(result.code, 1);
  assert.equal(result.output.error, 'BOT_NOT_IN_CHANNEL');
  assert.equal(posts(f).length, 1, 'no fallback post under Owner');
});

test('telling Owner something without an item goes to the bot DM with a topic line', async (t) => {
  const f = fixture(t, { slack: botSlack(), bot: true });
  const told = await f.cli('tell-owner', '--topic', 'Team App 用户反馈 Daily', 'synthetic: method changed');
  assert.equal(told.code, 0);
  const [post] = posts(f);
  assert.equal(post.token, 'fake-bot-token');
  assert.equal(post.body.channel, 'DFAKEBOT01');
  assert.equal(post.body.markdown_text, '**📝 Team App 用户反馈 Daily**\n\nsynthetic: method changed');
  assert.equal((await f.cli('tell-owner', 'no topic')).output.error, 'USAGE');
  assert.equal((await f.cli('tell-owner', '--topic', 'x', `key ${fakeToken}`)).code, 2);
  const off = fixture(t);
  assert.equal((await off.cli('tell-owner', '--topic', 'x', 'y')).output.error, 'OWNER_CHANNEL_OFF');
});

test('resolving an item verified done elsewhere takes the assistant\'s eyes off and rewrites its first notice without a new message; --quiet calls no Slack API at all', async (t) => {
  const f = fixture(t, { slack: botSlack(), bot: true });
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  const waiting = async (messageTs) => {
    const item = f.withStore((store) => {
      const { item: recorded } = store.record({ channel: 'CFAKECHAN1', messageTs, threadTs: messageTs, conversation: `CFAKECHAN1:${messageTs}`, requester: 'UFAKEASKER', entry: 'mention' });
      store.enrich(recorded.id, { requesterKind: 'member' });
      store.setEyes(recorded.id, 'user');
      return recorded;
    });
    await record('outcome', String(item.id), 'semi', '--topic', 'synthetic release', '--summary', 'confirm the synthetic release');
    return item;
  };

  const item = await waiting('560.1');
  const before = f.calls.length;
  const resolved = await record('resolve', String(item.id), '--evidence', 'synthetic release deployed');
  assert.deepEqual([resolved.item.status, resolved.item.closed_by, resolved.eyes, resolved.head, resolved.notice], ['done', 'verified', 'removed', 'updated', undefined]);
  const after = f.calls.slice(before).map((c, i) => ({ ...c, token: f.tokens[before + i] }));
  assert.deepEqual(after.filter((c) => c.method === 'chat.postMessage'), [], 'no new message to Owner');
  assert.deepEqual(after.filter((c) => c.method.startsWith('reactions.')).map((c) => [c.method, c.body.timestamp, c.token]),
    [['reactions.remove', '560.1', 'fake-user-token']]);
  const [update] = after.filter((c) => c.method === 'chat.update');
  assert.deepEqual([update.body.channel, update.body.ts], ['DFAKEBOT01', '801.1'], 'the notice sent when it was handed to Owner');
  assert.match(bodyMarkdown(update.body), /^\*\*✅ 已办完｜synthetic release\*\*[\s\S]*\*\*结果\*\*：synthetic release deployed/);
  assert.deepEqual(actionIds(update.body), []);
  assert.equal(f.withStore((store) => store.get(item.id)).eyes_by, null);

  // --quiet：只写账本，一个 Slack 接口都不调；eyes 和第一条通知留着，之后也不补。
  const quietItem = await waiting('561.1');
  const quietBefore = f.calls.length;
  const quiet = await record('resolve', String(quietItem.id), '--evidence', 'synthetic PR merged', '--quiet');
  assert.deepEqual([quiet.item.status, quiet.item.closed_by, quiet.item.evidence], ['done', 'verified', 'synthetic PR merged']);
  assert.deepEqual([quiet.eyes, quiet.head, quiet.notice], [undefined, undefined, undefined]);
  assert.equal(f.calls.length, quietBefore);
  assert.equal(f.withStore((store) => store.get(quietItem.id)).eyes_by, 'user');

  // 失败时不碰 Slack。
  const failedBefore = f.calls.length;
  await assert.rejects(record('resolve', String(quietItem.id), '--evidence', 'again'), { code: 'NOT_AWAITING_OWNER' });
  await assert.rejects(record('resolve', String(item.id)), { code: 'EVIDENCE_REQUIRED' });
  assert.equal(f.calls.length, failedBefore);
});

test('update edits a bot message in place with markdown blocks and enforces secret, length, and bot-only rules', async (t) => {
  let slack = (call) => ({ ok: true, ts: call.body.ts, channel: call.body.channel });
  const f = fixture(t, { slack: (call, token) => slack(call, token) });
  const edited = await f.cli('update', 'CFAKECHAN2', '700.1', '**updated**', 'report');
  assert.deepEqual(edited, { code: 0, output: { ok: true, ts: '700.1', channel: 'CFAKECHAN2', as: 'bot' } });
  const [call] = withToken(f);
  assert.equal(call.method, 'chat.update');
  assert.equal(call.token, 'fake-bot-token');
  assert.deepEqual(call.body, {
    channel: 'CFAKECHAN2',
    ts: '700.1',
    text: '**updated** report',
    blocks: [{ type: 'markdown', text: '**updated** report' }],
  });

  // 缺参数、命中密钥、超长正文均不调用 Slack。
  const before = f.calls.length;
  assert.deepEqual([(await f.cli('update', 'CFAKECHAN2', '700.1')).code, (await f.cli('update', 'CFAKECHAN2', '700.1')).output.error], [1, 'USAGE']);
  const leaked = await f.cli('update', 'CFAKECHAN2', '700.1', `token ${fakeToken}`);
  assert.deepEqual([leaked.code, leaked.output.error, leaked.output.rule], [2, 'SECRET_PATTERN', 'slack-token']);
  const tooLong = await f.cli('update', 'CFAKECHAN2', '700.1', 'x'.repeat(12000));
  assert.deepEqual([tooLong.code, tooLong.output.error], [1, 'BODY_TOO_LONG']);
  assert.equal(f.calls.length, before);

  // Slack 拒绝编辑（非 bot 消息或 bot 不在私有频道）直接报错，不回退到 Owner 的 token。
  slack = () => ({ ok: false, error: 'cant_update_message' });
  const refused = await f.cli('update', 'CFAKECHAN2', '700.2', 'synthetic edit');
  assert.deepEqual(refused, { code: 1, output: { ok: false, error: 'cant_update_message', as: 'bot' } });
  slack = () => ({ ok: false, error: 'not_in_channel' });
  const notIn = await f.cli('update', 'CFAKECHAN3', '700.3', 'synthetic edit');
  assert.deepEqual(notIn, { code: 1, output: { ok: false, error: 'BOT_NOT_IN_CHANNEL', as: 'bot' } });
  assert.ok(f.tokens.every((tk) => tk === 'fake-bot-token'));

  // 缺 bot token 时拒绝，不回退到 Owner。
  const noBot = fixture(t);
  fs.writeFileSync(path.join(noBot.baseDir, 'secrets.json'), JSON.stringify({ SLACK_USER_TOKEN: 'fake-user-token' }));
  const unavailable = await noBot.cli('update', 'CFAKECHAN2', '700.1', 'synthetic edit');
  assert.deepEqual(unavailable, { code: 1, output: { ok: false, error: 'BOT_UNAVAILABLE' } });
  assert.equal(noBot.calls.length, 0);

  // 多字节长正文（>4,000 UTF-8 字节但 <=11,800 字符）：blocks 保留全文，顶层 text 截成短预览避免 chat.update 报 msg_too_long。
  slack = (c) => ({ ok: true, ts: c.body.ts, channel: c.body.channel });
  const longCjk = '测试日报内容'.repeat(400);
  assert.ok(Buffer.byteLength(longCjk, 'utf8') > 4000 && longCjk.length <= 11800);
  const longEdit = await f.cli('update', 'CFAKECHAN2', '700.4', longCjk);
  assert.equal(longEdit.code, 0);
  const lastUpdate = f.calls.at(-1);
  assert.equal(lastUpdate.body.blocks[0].text, longCjk);
  assert.ok(Buffer.byteLength(lastUpdate.body.text, 'utf8') < 1000, 'fallback preview stays well below the 4000-byte chat.update text cap');
  assert.ok(lastUpdate.body.text.endsWith('…'));
});

test('send splits bodies over the single-message limit and posts continuations in the same message thread', async (t) => {
  const f = fixture(t, { slack: botSlack(), ledger: { channelIdentity: 'bot' } });
  const part1 = 'a'.repeat(8000);
  const part2 = 'b'.repeat(6000);
  const longBody = `${part1}\n\n${part2}`;
  const res = await f.cli('send', 'CFAKECHAN2', '-', longBody);
  assert.deepEqual(res, { code: 0, output: { ok: true, ts: '801.1', channel: 'CFAKECHAN2', as: 'bot', parts: ['801.1', '802.1'] } });
  const sent = posts(f);
  assert.equal(sent.length, 2);
  assert.deepEqual([sent[0].body.thread_ts, sent[0].body.blocks[0].text], [undefined, part1]);
  assert.deepEqual([sent[1].body.thread_ts, sent[1].body.blocks[0].text], ['801.1', part2], 'continuation goes into the thread of the first message');

  // 已在 thread 内发送超长消息时，各段均落在原 thread 下。
  const inThread = await f.cli('send', 'CFAKECHAN2', '500.0', longBody);
  assert.deepEqual(inThread.output.parts, ['803.1', '804.1']);
  assert.deepEqual(posts(f).slice(2).map((p) => p.body.thread_ts), ['500.0', '500.0']);

  // 私聊（Owner 身份）超长发送同样续发到首条消息的 thread，且每段 ts 都记入 sent-ts.json。
  const dm = await f.cli('send', 'DFAKEPEER1', '-', longBody);
  assert.deepEqual([dm.code, dm.output.as, dm.output.ts, dm.output.parts], [0, 'owner', '805.1', ['805.1', '806.1']]);
  const dmPosts = posts(f).slice(4);
  assert.deepEqual(dmPosts.map((p) => [p.token, p.body.thread_ts]), [['fake-user-token', undefined], ['fake-user-token', '805.1']]);
  assert.deepEqual(f.sentTs(), ['805.1', '806.1']);

  // 第二段含密钥时整条都不发出。
  const before = posts(f).length;
  const leaked = await f.cli('send', 'CFAKECHAN2', '-', `${part1}\n\n${part2} ${fakeToken}`);
  assert.deepEqual([leaked.code, leaked.output.error], [2, 'SECRET_PATTERN']);
  assert.equal(posts(f).length, before);

  // 第一段发出后第二段失败：返回已发出的 ts 与 parts，便于调用方识别不重发第一段。
  let count = 0;
  const partial = fixture(t, {
    ledger: { channelIdentity: 'bot' },
    slack: (call) => {
      if (call.method === 'conversations.info') return { ok: true, channel: { id: call.body.channel } };
      if (call.method === 'chat.postMessage') return ++count === 1 ? { ok: true, ts: '901.1', channel: call.body.channel } : { ok: false, error: 'ratelimited' };
      return { ok: true };
    },
  });
  const failed = await partial.cli('send', 'CFAKECHAN2', '-', longBody);
  assert.deepEqual(failed, { code: 1, output: { ok: false, error: 'ratelimited', as: 'bot', ts: '901.1', channel: 'CFAKECHAN2', parts: ['901.1'] } });
});

test('personal-account replies distinguish Triggered by Owner from AI Autopilot and strip both suffixes', async (t) => {
  const f = fixture(t, { slack: botSlack(), ledger: { channelIdentity: 'bot' } });
  const addDm = (ts, entry) => f.withStore((store) => {
    const { item } = store.record({ channel: 'DFAKEDM001', messageTs: ts, threadTs: ts, conversation: `DFAKEDM001:${ts}`, requester: 'UFAKEASKER', entry });
    return store.enrich(item.id, { requesterKind: 'member' });
  });
  // 同事私聊/mention 未经 Owner 确认：AI Autopilot
  const autoDm = addDm('601.1', 'dm');
  await f.cli('reply-item', String(autoDm.id), `synthetic auto\n${SIG_AUTOPILOT}`);
  // Owner @自己/@Siri 交办：Triggered by Owner
  const selfDm = addDm('602.1', 'self');
  await f.cli('reply-item', String(selfDm.id), `synthetic self\n${SIG_TRIGGERED}`);
  // Owner 加 :eyes: 触发：Triggered by Owner
  const eyesDm = addDm('603.1', 'eyes');
  await f.cli('reply-item', String(eyesDm.id), 'synthetic eyes');
  // 半自动经 Owner 批准后回复：Triggered by Owner
  const approvedDm = addDm('604.1', 'mention');
  f.withStore((store) => {
    store.setOutcome(approvedDm.id, 'semi', { summary: 'synthetic plan' });
    store.approve(approvedDm.id, 'ok');
  });
  await f.cli('reply-item', String(approvedDm.id), 'synthetic approved');

  const sent = posts(f);
  assert.deepEqual(sent.map((p) => [p.body.blocks[0].text, p.body.blocks.at(-1).elements[0].text]), [
    ['synthetic auto', SIG_AUTOPILOT],
    ['synthetic self', SIG_TRIGGERED],
    ['synthetic eyes', SIG_TRIGGERED],
    ['synthetic approved', SIG_TRIGGERED],
  ]);
});

test('tell-owner with --summary posts a compact head message and moves the full body into the thread', async (t) => {
  const f = fixture(t, { slack: botSlack(), bot: true });
  const part1 = 'a'.repeat(8000);
  const part2 = 'b'.repeat(6000);
  const told = await f.cli('tell-owner', '--topic', '🟢 Team App 生产巡检 · 2026-11-27', '--summary', '无新增红/黄项，无需处理', `${part1}\n\n${part2}`);
  assert.equal(told.code, 0);
  assert.deepEqual(told.output, { ok: true, ts: '801.1', detail_ts: ['802.1', '803.1'] });
  const sent = posts(f);
  assert.equal(sent.length, 3);
  assert.equal(sent[0].body.thread_ts, undefined);
  assert.equal(sent[0].body.markdown_text, '**🟢 Team App 生产巡检 · 2026-11-27**\n无新增红/黄项，无需处理');
  assert.deepEqual([sent[1].body.thread_ts, sent[1].body.markdown_text], ['801.1', part1]);
  assert.deepEqual([sent[2].body.thread_ts, sent[2].body.markdown_text], ['801.1', part2]);

  // 摘要里命中密钥同样拦下，不发出任何消息。
  const before = posts(f).length;
  assert.equal((await f.cli('tell-owner', '--topic', 'test', '--summary', `key ${fakeToken}`, 'ok')).code, 2);
  assert.equal(posts(f).length, before);

  // 未传 --summary 但正文较长（>300 字或 >5 行）：直接拒发并返回 SUMMARY_REQUIRED，逼调用方补摘要。
  const longText = ['第一段核心结论摘要。', '', '1. 细项一', '2. 细项二', '3. 细项三', '4. 细项四', '5. 细项五'].join('\n');
  const beforeMissing = posts(f).length;
  const missingSummary = await f.cli('tell-owner', '--topic', '长消息缺摘要', longText);
  assert.deepEqual([missingSummary.code, missingSummary.output.error], [1, 'SUMMARY_REQUIRED']);
  assert.equal(posts(f).length, beforeMissing, 'nothing is posted when --summary is missing on a long body');
});

test('reply-item --to-owner requires --summary for long bodies and moves full details into the thread', async (t) => {
  const f = fixture(t, { slack: fileSlack(botSlack()), bot: true });
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  f.withStore((store) => store.enrich(f.item.id, { requesterKind: 'member' }));
  await record('outcome', String(f.item.id), 'auto', '--topic', 'new client gap');

  // 显式传 --summary：主楼只发摘要，正文进 thread。
  const fullBody = '完整分析正文第一段。\n\n详细清单第二段。';
  const withSummary = await f.cli('reply-item', String(f.item.id), fullBody, '--to-owner', '--summary', '剩余 4 类 gap，核心 2 项待定');
  assert.equal(withSummary.code, 0);
  assert.deepEqual([withSummary.output.as, withSummary.output.to, withSummary.output.detail_ts], ['bot', 'owner', ['802.1']]);
  const [head1, detail1] = posts(f);
  assert.equal(head1.body.thread_ts, undefined);
  assert.match(head1.body.markdown_text, /^\*\*📩 私发给你｜new client gap\*\*\nSynthetic Asker · #synthetic-channel · #\d+ · \[原消息\]\(.+\)\n剩余 4 类 gap，核心 2 项待定$/);
  assert.deepEqual([detail1.body.thread_ts, detail1.body.markdown_text], ['801.1', fullBody]);
  assert.equal(f.withStore((store) => store.noticeItem('DFAKEBOT01', '801.1').id), f.item.id);
  // 结掉不覆写私发主楼。
  const closed = await record('close', String(f.item.id), '--evidence', 'sent');
  assert.deepEqual([closed.notice, closed.head], [undefined, 'not_needed']);

  // 未传 --summary 但正文较长：直接返回 SUMMARY_REQUIRED 且不发任何 Slack 请求（连图片也不传）。
  const item2 = f.withStore((store) => {
    const { item } = store.record({ channel: 'CFAKECHAN1', messageTs: '580.1', threadTs: '580.1', conversation: 'CFAKECHAN1:580.1', requester: 'UFAKEASKER', entry: 'self' });
    store.setOutcome(item.id, 'auto', { topic: '强约束测试' });
    return item;
  });
  const longReply = `核心结论：一共 6 条待办。\n\n${'详细说明。'.repeat(80)}`;
  const callsBefore = f.calls.length;
  const refused = await f.cli('reply-item', String(item2.id), longReply, '--to-owner', '--image', writeFile(f, 'before-summary.png', PNG));
  assert.deepEqual([refused.code, refused.output.error, refused.output.item_id], [1, 'SUMMARY_REQUIRED', item2.id]);
  assert.equal(f.calls.length, callsBefore, 'no upload or post happens before --summary is supplied');

  // 补上 --summary + 带图：主楼发摘要，图文发进该主楼的 thread。
  const withImg = await f.cli('reply-item', String(item2.id), longReply, '--to-owner', '--summary', '共 6 条待办，详见 thread 截图与正文', '--image', writeFile(f, 'gap.png', PNG));
  assert.deepEqual([withImg.code, withImg.output.images], [0, { ok: true, count: 1 }]);
  const share = f.calls.find((c) => c.method === 'files.completeUploadExternal');
  assert.deepEqual([share.body.channel_id, share.body.thread_ts], ['DFAKEBOT01', withImg.output.ts]);
  assert.deepEqual(JSON.parse(share.body.blocks), [{ type: 'markdown', text: longReply }]);

  // 校验边界：非 --to-owner 不能传 --summary；--summary 命中密钥被拦下。
  assert.equal((await f.cli('reply-item', String(item2.id), 'hello', '--summary', 'x')).output.error, 'USAGE');
  assert.equal((await f.cli('reply-item', String(item2.id), 'hello', '--to-owner', '--summary', `leak ${fakeToken}`)).code, 2);
});

test('with agent sessions on, the bot DM thread of an item follows its state: waiting on Owner is suspended, approved is processing, done is active; a later topic renames it', async (t) => {
  const sessionCalls = [];
  const base = botSlack();
  const slack = (call, token) => {
    if (call.method.startsWith('agents.sessions.')) {
      sessionCalls.push({ ...call, token });
      // 会话第一次建出来时用的标题；之后 setStatus 不改标题。
      return { ok: true, status: call.body.status, title: call.method === 'agents.sessions.rename' ? call.body.title : (sessionCalls.find((c) => c.method === 'agents.sessions.setStatus')?.body.title) };
    }
    return base(call, token);
  };
  const f = fixture(t, { slack, bot: true, ledger: { agentSessions: true } });
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  const statuses = () => sessionCalls.filter((c) => c.method === 'agents.sessions.setStatus').map((c) => [c.body.channel_id, c.body.thread_ts, c.body.status]);

  const semi = await record('outcome', String(f.item.id), 'semi', '--summary', 'merge the synthetic PR');
  assert.equal(semi.notice, 'sent');
  const headTs = '801.1'; // botSlack 给第一条主楼的 ts
  assert.deepEqual(statuses(), [['DFAKEBOT01', headTs, 'suspended']], 'the session lives on the notice thread in the bot DM, never on the channel thread');
  assert.equal(sessionCalls[0].token, 'fake-bot-token');
  assert.equal(sessionCalls[0].body.title, 'merge the synthetic PR');

  await record('approve', String(f.item.id), '--note', 'synthetic yes');
  assert.equal(statuses().at(-1)[2], 'processing');
  await record('close', String(f.item.id), '--evidence', 'merged');
  assert.equal(statuses().at(-1)[2], 'active');
  assert.equal(sessionCalls.filter((c) => c.method === 'agents.sessions.rename').length, 0);

  // 后来补上主题：会话改名。
  const other = f.withStore((store) => {
    const { item } = store.record({ channel: 'CFAKECHAN1', messageTs: '540.1', threadTs: '540.1', conversation: 'CFAKECHAN1:540.1', requester: 'UFAKEASKER', entry: 'mention' });
    return store.enrich(item.id, { requesterKind: 'member' });
  });
  sessionCalls.length = 0;
  await record('outcome', String(other.id), 'manual', '--summary', 'needs Owner');
  await record('outcome', String(other.id), 'manual', '--topic', 'synthetic topic', '--summary', 'needs Owner');
  const renames = sessionCalls.filter((c) => c.method === 'agents.sessions.rename');
  assert.deepEqual(renames.map((c) => c.body.title), ['synthetic topic']);
});

test('with agent sessions off, or when Slack refuses them, notices and the ledger work as before', async (t) => {
  const off = fixture(t, { slack: botSlack(), bot: true });
  const recordOff = (...argv) => runItemCommand(argv, { baseDir: off.baseDir, env: {}, fetch: off.fetch, now: off.now });
  await recordOff('outcome', String(off.item.id), 'semi', '--summary', 'synthetic');
  assert.equal(off.calls.filter((c) => c.method.startsWith('agents.')).length, 0);

  const base = botSlack();
  const refused = fixture(t, { slack: (call, token) => (call.method.startsWith('agents.') ? { ok: false, error: 'feature_disabled' } : base(call, token)), bot: true, ledger: { agentSessions: true } });
  const record = (...argv) => runItemCommand(argv, { baseDir: refused.baseDir, env: {}, fetch: refused.fetch, now: refused.now });
  const semi = await record('outcome', String(refused.item.id), 'semi', '--summary', 'synthetic');
  assert.deepEqual([semi.ok, semi.notice], [true, 'sent']);
  const approved = await record('approve', String(refused.item.id), '--note', 'synthetic yes');
  assert.deepEqual([approved.ok, approved.head], [true, 'updated']);
});

test('with agent sessions on, several items in one bot DM thread share one session: the most urgent state wins and the title stays with the first item', async (t) => {
  const sessionCalls = [];
  const titles = new Map();
  const base = botSlack();
  const slack = (call, token) => {
    if (call.method.startsWith('agents.sessions.')) {
      sessionCalls.push(call);
      const key = `${call.body.channel_id}:${call.body.thread_ts}`;
      if (call.method === 'agents.sessions.rename' || !titles.has(key)) titles.set(key, call.body.title);
      return { ok: true, status: call.body.status, title: titles.get(key) };
    }
    return base(call, token);
  };
  const f = fixture(t, { slack, bot: true, ledger: { agentSessions: true } });
  const OWNER = OWNER_ID;
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  const [a, b] = f.withStore((store) => {
    store.setMeta('owner_bot_channel', 'DFAKEBOT01');
    const add = (ts) => store.enrich(store.record({ channel: 'DFAKEBOT01', messageTs: ts, threadTs: '600.0', conversation: 'DFAKEBOT01:600.0', requester: OWNER, entry: 'self' }).item.id, { requesterKind: 'owner' });
    return [add('600.0'), add('600.5')];
  });
  await record('outcome', String(a.id), 'auto', '--topic', 'first topic');
  assert.deepEqual(sessionCalls.at(-1).body, { ...sessionCalls.at(-1).body, thread_ts: '600.0', status: 'processing', title: 'first topic' });
  await record('outcome', String(b.id), 'semi', '--topic', 'second topic', '--summary', 'plan');
  assert.equal(sessionCalls.at(-1).body.status, 'suspended');
  // 第一件办完了，第二件还在等 Owner：会话仍是等 Owner。
  await record('close', String(a.id), '--evidence', 'done');
  assert.equal(sessionCalls.filter((c) => c.method === 'agents.sessions.setStatus').at(-1).body.status, 'suspended');
  assert.equal(sessionCalls.filter((c) => c.method === 'agents.sessions.rename').length, 0, 'the second item does not rename the session');
  assert.equal(titles.get('DFAKEBOT01:600.0'), 'first topic');
});

test('with agent sessions on, a bot DM thread created with the id placeholder is renamed once the topic arrives, with # removed because Slack rejects it in titles', async (t) => {
  const sessionCalls = [];
  const titles = new Map();
  const base = botSlack();
  const slack = (call, token) => {
    if (call.method.startsWith('agents.sessions.')) {
      sessionCalls.push(call);
      const key = `${call.body.channel_id}:${call.body.thread_ts}`;
      // 和真实 Slack 一样：改名不收 `#`；建会话时开头的 `#` 被去掉、中间的变成 `_`。
      if (call.method === 'agents.sessions.rename' && call.body.title.includes('#')) return { ok: false, error: 'invalid_name' };
      if (call.method === 'agents.sessions.rename' || !titles.has(key)) titles.set(key, String(call.body.title).replace(/^#/, '').replace(/#/g, '_'));
      return { ok: true, status: call.body.status, title: titles.get(key) };
    }
    return base(call, token);
  };
  const f = fixture(t, { slack, bot: true, ledger: { agentSessions: true } });
  const OWNER = OWNER_ID;
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  const item = f.withStore((store) => {
    store.setMeta('owner_bot_channel', 'DFAKEBOT01');
    return store.enrich(store.record({ channel: 'DFAKEBOT01', messageTs: '650.0', threadTs: '650.0', conversation: 'DFAKEBOT01:650.0', requester: OWNER, entry: 'self' }).item.id, { requesterKind: 'owner' });
  });
  await record('outcome', String(item.id), 'auto');
  assert.equal(titles.get('DFAKEBOT01:650.0'), String(item.id));
  await record('outcome', String(item.id), 'auto', '--topic', 'weekly roundup for PR #400');
  assert.deepEqual(sessionCalls.filter((c) => c.method === 'agents.sessions.rename').map((c) => c.body.title), ['weekly roundup for PR 400']);
  await record('close', String(item.id), '--evidence', 'done');
  assert.equal(sessionCalls.filter((c) => c.method === 'agents.sessions.rename').length, 1, 'renamed only once');
  assert.equal(titles.get('DFAKEBOT01:650.0'), 'weekly roundup for PR 400');
});

test('with agent sessions on, a channel thread where the assistant visibly works becomes a session too: working while it handles, idle while Owner decides, titled by the topic only', async (t) => {
  const sessionCalls = [];
  const titles = new Map();
  const base = botSlack();
  const slack = (call, token) => {
    if (call.method.startsWith('agents.sessions.')) {
      if (call.body.channel_id === 'CFAKENOBOT') return { ok: false, error: 'not_in_channel' };
      sessionCalls.push(call);
      const key = `${call.body.channel_id}:${call.body.thread_ts}`;
      // 标题只在会话第一次建出来时生效。
      if (call.method === 'agents.sessions.rename' || !titles.has(key)) titles.set(key, call.body.title ?? null);
      return { ok: true, status: call.body.status, ...(titles.get(key) ? { title: titles.get(key) } : {}) };
    }
    return base(call, token);
  };
  const f = fixture(t, { slack, bot: true, ledger: { agentSessions: true, channelIdentity: 'bot' } });
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  const inChannel = () => sessionCalls.filter((c) => c.body.channel_id === 'CFAKECHAN1');
  f.withStore((store) => store.enrich(f.item.id, { requesterKind: 'member' }));

  // 自动档：频道 thread 显示在办，标题是助理写的主题。
  await record('outcome', String(f.item.id), 'auto', '--topic', 'synthetic answer');
  const [first] = inChannel();
  assert.deepEqual([first.method, first.body.thread_ts, first.body.status, first.body.title], ['agents.sessions.setStatus', '500.0', 'processing', 'synthetic answer']);
  // 办完：空闲。
  await record('close', String(f.item.id), '--evidence', 'answered');
  assert.equal(inChannel().at(-1).body.status, 'active');

  // 只是 @Owner、要 Owner 拍板的事：助理没在那个 thread 里露面，频道里不建会话。
  const waiting = f.withStore((store) => {
    const { item } = store.record({ channel: 'CFAKECHAN1', messageTs: '560.1', threadTs: '560.1', conversation: 'CFAKECHAN1:560.1', requester: 'UFAKEASKER', entry: 'mention' });
    return store.enrich(item.id, { requesterKind: 'member' });
  });
  await record('outcome', String(waiting.id), 'semi', '--summary', 'plan');
  assert.equal(inChannel().filter((c) => c.body.thread_ts === '560.1').length, 0);

  // 自动档先没有主题：频道里不带标题（不用编号占位）；有了主题再改名一次。
  const untitled = f.withStore((store) => {
    const { item } = store.record({ channel: 'CFAKECHAN1', messageTs: '570.1', threadTs: '570.1', conversation: 'CFAKECHAN1:570.1', requester: 'UFAKEASKER', entry: 'mention' });
    return store.enrich(item.id, { requesterKind: 'member' });
  });
  await record('outcome', String(untitled.id), 'auto');
  const created = inChannel().find((c) => c.body.thread_ts === '570.1');
  assert.equal(created.body.title, undefined);
  await record('outcome', String(untitled.id), 'auto', '--topic', 'late topic');
  assert.deepEqual(inChannel().filter((c) => c.method === 'agents.sessions.rename').map((c) => [c.body.thread_ts, c.body.title]), [['570.1', 'late topic']]);

  // bot 不在的频道：跳过，不算失败。
  const elsewhere = f.withStore((store) => {
    const { item } = store.record({ channel: 'CFAKENOBOT', messageTs: '580.1', threadTs: '580.1', conversation: 'CFAKENOBOT:580.1', requester: 'UFAKEASKER', entry: 'mention' });
    return store.enrich(item.id, { requesterKind: 'member' });
  });
  const outcome = await record('outcome', String(elsewhere.id), 'auto', '--topic', 'no bot here');
  assert.equal(outcome.ok, true);
  assert.notEqual(outcome.head, 'failed');
});

test('with agent sessions on, --thread-title sets the overall thread session title without conflating it with a single task --topic', async (t) => {
  const sessionCalls = [];
  const titles = new Map();
  const base = botSlack();
  const slack = (call, token) => {
    if (call.method.startsWith('agents.sessions.')) {
      sessionCalls.push(call);
      const key = `${call.body.channel_id}:${call.body.thread_ts}`;
      if (call.method === 'agents.sessions.rename' || !titles.has(key)) titles.set(key, call.body.title ?? null);
      return { ok: true, status: call.body.status, ...(titles.get(key) ? { title: titles.get(key) } : {}) };
    }
    return base(call, token);
  };
  const f = fixture(t, { slack, bot: true, ledger: { agentSessions: true, channelIdentity: 'bot' } });
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });

  // 场景 1：频道 thread 首次交办子任务时传入 --thread-title，会话标题用整楼主题，item 通知保留单次任务 topic。
  const subtask = f.withStore((store) => {
    const { item } = store.record({ channel: 'CFAKECHAN1', messageTs: '590.5', threadTs: '590.0', conversation: 'CFAKECHAN1:590.0', requester: OWNER_ID, entry: 'self' });
    return store.enrich(item.id, { requesterKind: 'owner' });
  });
  const res1 = await record('outcome', String(subtask.id), 'semi', '--topic', 'check failing synthetic test', '--thread-title', 'synthetic release #42 discussion', '--summary', 'check CI logs');
  assert.equal(res1.item.topic, 'check failing synthetic test');
  assert.equal(res1.item.thread_title, 'synthetic release #42 discussion');
  assert.equal(titles.get('CFAKECHAN1:590.0'), 'synthetic release 42 discussion');

  // 场景 2：频道 thread 先有未在频道露面的 semi 事项定下 --thread-title，随后同一 thread 首次交办子任务（未传 --thread-title）时继承整楼标题。
  const [earlier, followup] = f.withStore((store) => {
    const a = store.enrich(store.record({ channel: 'CFAKECHAN1', messageTs: '591.1', threadTs: '591.0', conversation: 'CFAKECHAN1:591.0', requester: 'UFAKEASKER', entry: 'mention' }).item.id, { requesterKind: 'member' });
    const b = store.enrich(store.record({ channel: 'CFAKECHAN1', messageTs: '591.9', threadTs: '591.0', conversation: 'CFAKECHAN1:591.0', requester: OWNER_ID, entry: 'self' }).item.id, { requesterKind: 'owner' });
    return [a, b];
  });
  await record('outcome', String(earlier.id), 'semi', '--topic', 'approve synthetic release', '--thread-title', 'synthetic release overall thread', '--summary', 'approve release');
  assert.equal(titles.has('CFAKECHAN1:591.0'), false, 'channel session is not created while assistant stays private');
  await record('outcome', String(followup.id), 'auto', '--topic', 'add synthetic reviewer');
  assert.equal(titles.get('CFAKECHAN1:591.0'), 'synthetic release overall thread');

  // 场景 3：先用 topic 建了会话，补传 --thread-title 可纠偏一次；若用户在 Slack 里手改过标题则不覆盖。
  const late = f.withStore((store) => {
    const { item } = store.record({ channel: 'CFAKECHAN1', messageTs: '592.2', threadTs: '592.0', conversation: 'CFAKECHAN1:592.0', requester: OWNER_ID, entry: 'self' });
    return store.enrich(item.id, { requesterKind: 'owner' });
  });
  await record('outcome', String(late.id), 'auto', '--topic', 'narrow first task');
  assert.equal(titles.get('CFAKECHAN1:592.0'), 'narrow first task');
  await record('outcome', String(late.id), 'auto', '--thread-title', 'broad thread subject');
  assert.equal(titles.get('CFAKECHAN1:592.0'), 'broad thread subject');

  titles.set('CFAKECHAN1:592.0', 'human edited title');
  await record('outcome', String(late.id), 'auto', '--thread-title', 'should not overwrite');
  assert.equal(titles.get('CFAKECHAN1:592.0'), 'human edited title');
});

test('buildPlanBlock validates schema and extracts text for secret scanning', () => {
  const valid = buildPlanBlock({
    title: '合成任务进度',
    tasks: [
      { task_id: 't1', title: '核查代码', status: 'complete', sources: [{ url: 'https://example.com/pr/1', text: 'PR #1' }], output: '已核对' },
      { task_id: 't2', title: '跑回归测试', status: 'in_progress' },
    ],
  }, { blockId: 'plan_fixed' });
  assert.equal(valid.error, undefined);
  assert.equal(valid.block.type, 'plan');
  assert.equal(valid.block.block_id, 'plan_fixed');
  assert.equal(valid.block.tasks[0].sources[0].type, 'url');
  assert.equal(valid.block.tasks[0].output.type, 'rich_text');
  assert.match(valid.textForSecretScan, /合成任务进度.*核查代码.*PR #1.*已核对/s);

  assert.equal(buildPlanBlock({ title: '', tasks: [] }).error, 'INVALID_PLAN');
  assert.equal(buildPlanBlock({ title: 'x', tasks: [{ task_id: 'a', title: 's', status: 'bad' }] }).error, 'INVALID_PLAN');
  assert.equal(buildPlanBlock({ title: 'x', tasks: [{ task_id: 'a', title: '1', status: 'pending' }, { task_id: 'a', title: '2', status: 'pending' }] }).error, 'INVALID_PLAN');
  assert.equal(buildPlanBlock({ title: 'x', tasks: [{ task_id: 'a', title: '1', status: 'pending', sources: [{ url: 'ftp://bad', text: 'bad' }] }] }).error, 'INVALID_PLAN');
});

test('reply-item and update embed native Slack plan blocks on bot messages and scan plan text for secrets', async (t) => {
  const f = fixture(t, {
    bot: true,
    ledger: { channelIdentity: 'bot' },
    slack: (call) => {
      if (call.method === 'conversations.info') return { ok: true, channel: { id: call.body.channel, is_channel: true, is_im: false, is_mpim: false } };
      if (call.method === 'conversations.open') return { ok: true, channel: { id: 'DFAKEBOT01' } };
      if (call.method === 'chat.update') return { ok: true, ts: call.body.ts, channel: call.body.channel };
      return { ok: true, ts: '910.1', channel: call.body.channel };
    },
  });
  const planPath = path.join(f.baseDir, 'plan.json');
  fs.writeFileSync(planPath, JSON.stringify({
    title: '合成进度',
    tasks: [
      { task_id: 's1', title: '第一步', status: 'complete', sources: [{ url: 'https://example.com/1', text: 'PR #1' }] },
      { task_id: 's2', title: '第二步', status: 'in_progress' },
    ],
  }));

  const res = await f.cli('reply-item', String(f.item.id), '最新进展如下', '--plan-file', planPath);
  assert.equal(res.code, 0);
  assert.equal(res.output.plan, true);
  const posted = f.calls.find((c) => c.method === 'chat.postMessage');
  assert.deepEqual(posted.body.blocks.map((b) => b.type), ['markdown', 'plan']);
  assert.equal(posted.body.blocks[1].tasks[0].sources[0].text, 'PR #1');

  // update 支持原地刷新 plan 块（可仅传 --plan-file 或同时改文案），且生成新的 block_id。
  const up = await f.cli('update', 'CFAKECHAN1', '910.1', '--plan-file', planPath);
  assert.equal(up.code, 0);
  assert.equal(up.output.plan, true);
  const updated = f.calls.find((c) => c.method === 'chat.update');
  assert.deepEqual(updated.body.blocks.map((b) => b.type), ['plan']);
  assert.notEqual(updated.body.blocks[0].block_id, posted.body.blocks[1].block_id);

  // --as-owner（个人账号身份）不支持 plan 块，明确报错而不是静默丢弃。
  const asOwnerRes = await f.cli('reply-item', String(f.item.id), '测试', '--as-owner', '--plan-file', planPath);
  assert.equal(asOwnerRes.code, 1);
  assert.equal(asOwnerRes.output.error, 'PLAN_REQUIRES_BOT');

  // plan 内含凭据格式会被出站扫描拦截。
  const secretPlan = path.join(f.baseDir, 'secret-plan.json');
  fs.writeFileSync(secretPlan, JSON.stringify({ title: `含密钥 ${fakeToken}`, tasks: [{ task_id: 's1', title: 'a', status: 'pending' }] }));
  const blocked = await f.cli('reply-item', String(f.item.id), '安全正文', '--plan-file', secretPlan);
  assert.equal(blocked.code, 2);
  assert.equal(blocked.output.error, 'SECRET_PATTERN');
});

test('plan-item embeds and updates live plan block in Bot DM head card and Bot DM thread', async (t) => {
  let seq = 1;
  const f = fixture(t, {
    bot: true,
    slack: (call) => {
      if (call.method === 'conversations.open') return { ok: true, channel: { id: 'DFAKEBOT01' } };
      if (call.method === 'chat.postMessage') return { ok: true, ts: `800.${seq++}`, channel: call.body.channel };
      if (call.method === 'chat.update') return { ok: true, ts: call.body.ts, channel: call.body.channel };
      if (call.method === 'chat.getPermalink') return { ok: true, permalink: 'https://example.slack.com/archives/C1/p1' };
      if (call.method === 'users.info') return { ok: true, user: { profile: { display_name: 'Asker' } } };
      if (call.method === 'conversations.info') return { ok: true, channel: { name: 'chan', is_channel: true } };
      return { ok: true };
    },
  });
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  f.withStore((store) => store.enrich(f.item.id, { requesterKind: 'member' }));
  await record('outcome', String(f.item.id), 'semi', '--topic', '多步任务', '--summary', '准备执行');

  const planPath = path.join(f.baseDir, 'head-plan.json');
  fs.writeFileSync(planPath, JSON.stringify({
    title: '多步执行进度',
    tasks: [
      { task_id: 'a', title: '代码实现', status: 'complete' },
      { task_id: 'b', title: '静态审查', status: 'in_progress' },
    ],
  }));

  const setRes = await f.cli('plan-item', String(f.item.id), '--plan-file', planPath);
  assert.equal(setRes.code, 0);
  const headUpdate = f.calls.filter((c) => c.method === 'chat.update').at(-1);
  assert.deepEqual(headUpdate.body.blocks.map((b) => b.type), ['markdown', 'plan', 'actions']);

  // --clear 移除主楼卡片上的 plan 块并保留按钮。
  const clrRes = await f.cli('plan-item', String(f.item.id), '--clear');
  assert.equal(clrRes.code, 0);
  assert.equal(clrRes.output.cleared, true);
  const afterClear = f.calls.filter((c) => c.method === 'chat.update').at(-1);
  assert.deepEqual(afterClear.body.blocks.map((b) => b.type), ['markdown', 'actions']);

  // Bot 私聊里主动交办的事：首次发一条带自动状态文案的 [markdown, plan] 消息，第二次原地 chat.update 同一条。
  const dmItem = f.withStore((store) => store.record({
    channel: 'DFAKEBOT01', messageTs: '700.1', threadTs: '700.1', conversation: 'DFAKEBOT01:700.1', requester: OWNER_ID, entry: 'self',
  }).item);
  const dmFirst = await f.cli('plan-item', String(dmItem.id), '--plan-file', planPath);
  assert.equal(dmFirst.code, 0);
  const firstPost = f.calls.filter((c) => c.method === 'chat.postMessage').at(-1);
  assert.deepEqual(firstPost.body.blocks.map((b) => b.type), ['markdown', 'plan']);
  assert.match(firstPost.body.blocks[0].text, /处理中.*静态审查（1\/2）/);

  const dmSecond = await f.cli('plan-item', String(dmItem.id), '--plan-file', planPath, '--text', '🔵 已派 2 个子任务并行排查，完成后自动汇总');
  assert.equal(dmSecond.code, 0);
  assert.equal(dmSecond.output.ts, dmFirst.output.ts);
  const customUpdate = f.calls.filter((c) => c.method === 'chat.update').at(-1);
  assert.deepEqual(customUpdate.body.blocks.map((b) => b.type), ['markdown', 'plan']);
  assert.equal(customUpdate.body.blocks[0].text, '🔵 已派 2 个子任务并行排查，完成后自动汇总');

  // 全部完成且未传 --text 时，状态行自动切为已完成。
  const donePlanPath = path.join(f.baseDir, 'done-plan.json');
  fs.writeFileSync(donePlanPath, JSON.stringify({
    title: '多步执行进度',
    tasks: [
      { task_id: 'a', title: '代码实现', status: 'complete' },
      { task_id: 'b', title: '静态审查', status: 'complete' },
    ],
  }));
  const dmDone = await f.cli('plan-item', String(dmItem.id), '--plan-file', donePlanPath);
  assert.equal(dmDone.code, 0);
  const doneUpdate = f.calls.filter((c) => c.method === 'chat.update').at(-1);
  assert.match(doneUpdate.body.blocks[0].text, /步骤已全部完成\*\*（2\/2）/);

  // Bot DM --clear 实际更新原消息移除 plan 块。
  const dmClear = await f.cli('plan-item', String(dmItem.id), '--clear');
  assert.equal(dmClear.code, 0);
  assert.equal(dmClear.output.cleared, true);
  const clearUpdate = f.calls.filter((c) => c.method === 'chat.update').at(-1);
  assert.equal(clearUpdate.body.ts, dmFirst.output.ts);
  assert.deepEqual(clearUpdate.body.blocks.map((b) => b.type), ['markdown']);

  // --text 含疑似密钥被拦截；--clear 与 --text 不能混用。
  const secretRes = await f.cli('plan-item', String(dmItem.id), '--plan-file', donePlanPath, '--text', `token=${fakeToken}`);
  assert.equal(secretRes.code, 2);
  assert.equal(secretRes.output.error, 'SECRET_PATTERN');
  const usageRes = await f.cli('plan-item', String(dmItem.id), '--clear', '--text', 'nope');
  assert.equal(usageRes.code, 1);
  assert.equal(usageRes.output.error, 'USAGE');
});

test('buildContainerBlocks validates schema, converts inline rich text, and extracts full JSON for secret scanning', () => {
  const single = buildContainerBlocks({
    title: '完整依据与链接',
    subtitle: '共 2 项',
    text: '主结论：**已核实**（见 `owner-channel.mjs`）',
    items: [
      '代码审查通过：[PR #2629](https://example.com/pr/2629)（`90cd16bf`）',
      '**前置核实**：无阻塞项',
    ],
  }, { blockIdPrefix: 'cnt_fixed' });
  assert.equal(single.error, undefined);
  assert.equal(single.title, '完整依据与链接');
  assert.equal(single.blocks.length, 1);
  const [block] = single.blocks;
  assert.equal(block.type, 'container');
  assert.equal(block.block_id, 'cnt_fixed');
  assert.deepEqual(block.title, { type: 'plain_text', text: '完整依据与链接', emoji: true });
  assert.deepEqual(block.subtitle, { type: 'plain_text', text: '共 2 项', emoji: true });
  assert.equal(block.is_collapsible, true);
  assert.equal(block.default_collapsed, true);
  assert.equal(block.child_blocks.length, 1);
  assert.equal(block.child_blocks[0].type, 'rich_text');
  assert.deepEqual(block.child_blocks[0].elements.map((e) => e.type), ['rich_text_section', 'rich_text_list']);
  const firstItemEls = block.child_blocks[0].elements[1].elements[0].elements;
  assert.deepEqual(firstItemEls.find((e) => e.type === 'link'), { type: 'link', url: 'https://example.com/pr/2629', text: 'PR #2629' });
  assert.deepEqual(firstItemEls.find((e) => e.style?.code), { type: 'text', text: '90cd16bf', style: { code: true } });
  assert.match(single.textForSecretScan, /完整依据与链接.*PR #2629.*90cd16bf/s);

  // 支持多容器数组与原生 child_blocks，且 is_collapsible: false 时不带 default_collapsed。
  const multi = buildContainerBlocks([
    { title: '块 1', is_collapsible: false, child_blocks: [{ type: 'section', text: { type: 'mrkdwn', text: '*明细*' } }] },
    { title: '块 2', collapsed: false, text: '展开展示' },
  ], { blockIdPrefix: 'cnt_arr' });
  assert.equal(multi.error, undefined);
  assert.deepEqual(multi.blocks.map((b) => [b.block_id, b.is_collapsible, b.default_collapsed]), [
    ['cnt_arr_0', false, undefined],
    ['cnt_arr_1', true, false],
  ]);

  // 校验边界：不支持的 child_blocks 类型（如 markdown）、超量 child_blocks、空内容、超长 title、超量容器均拒绝。
  assert.equal(buildContainerBlocks({ title: 'x', child_blocks: [{ type: 'markdown', text: 'no' }] }).error, 'INVALID_CONTAINER');
  assert.equal(buildContainerBlocks({ title: 'x', child_blocks: Array.from({ length: 11 }, () => ({ type: 'divider' })) }).error, 'INVALID_CONTAINER');
  assert.equal(buildContainerBlocks({ title: 'x' }).error, 'INVALID_CONTAINER');
  assert.equal(buildContainerBlocks({ title: 'a'.repeat(151), text: 'ok' }).error, 'INVALID_CONTAINER');
  assert.equal(buildContainerBlocks([]).error, 'INVALID_CONTAINER');
  assert.equal(buildContainerBlocks(Array.from({ length: 6 }, (_, i) => ({ title: `c${i}`, text: 'x' }))).error, 'INVALID_CONTAINER');
});

test('reply-item, update, and tell-owner support --container-file on bot messages with secret scanning', async (t) => {
  const f = fixture(t, {
    bot: true,
    ledger: { channelIdentity: 'bot' },
    slack: (call) => {
      if (call.method === 'conversations.info') return { ok: true, channel: { id: call.body.channel, name: 'chan', is_channel: true, is_im: false, is_mpim: false } };
      if (call.method === 'conversations.open') return { ok: true, channel: { id: 'DFAKEBOT01' } };
      if (call.method === 'chat.update') return { ok: true, ts: call.body.ts, channel: call.body.channel };
      if (call.method === 'chat.getPermalink') return { ok: true, permalink: 'https://example.slack.com/archives/C1/p1' };
      if (call.method === 'users.info') return { ok: true, user: { real_name: 'Synthetic Asker' } };
      return { ok: true, ts: '920.1', channel: call.body.channel };
    },
  });
  const containerPath = path.join(f.baseDir, 'container.json');
  fs.writeFileSync(containerPath, JSON.stringify({
    title: '证据与排查明细',
    items: ['命中模块：`owner-channel.mjs`', '参考链接：[说明](https://example.com/doc)'],
  }));
  const planPath = path.join(f.baseDir, 'plan.json');
  fs.writeFileSync(planPath, JSON.stringify({
    title: '执行进度',
    tasks: [{ task_id: 's1', title: '汇总结果', status: 'complete' }],
  }));

  // 1) 频道 bot 回复：可与正文 + --plan-file 自由组合（markdown -> plan -> container）。
  const res = await f.cli('reply-item', String(f.item.id), '核心结论已就绪', '--plan-file', planPath, '--container-file', containerPath);
  assert.equal(res.code, 0);
  assert.deepEqual([res.output.plan, res.output.container], [true, true]);
  const posted = f.calls.filter((c) => c.method === 'chat.postMessage').at(-1);
  assert.deepEqual(posted.body.blocks.map((b) => b.type), ['markdown', 'plan', 'container']);
  assert.equal(posted.body.blocks[2].title.text, '证据与排查明细');

  // 2) update 支持原地刷新 container（可与 --plan-file 同用，或仅传 --container-file）且生成新的 block_id。
  const up = await f.cli('update', 'CFAKECHAN1', '920.1', '--container-file', containerPath);
  assert.equal(up.code, 0);
  assert.equal(up.output.container, true);
  const updated = f.calls.filter((c) => c.method === 'chat.update').at(-1);
  assert.deepEqual(updated.body.blocks.map((b) => b.type), ['container']);
  assert.notEqual(updated.body.blocks[0].block_id, posted.body.blocks[2].block_id);

  // 3) Bot DM 回复与 --to-owner 也支持 --container-file。
  const toOwnerRes = await f.cli('reply-item', String(f.item.id), '简短结论', '--to-owner', '--container-file', containerPath);
  assert.equal(toOwnerRes.code, 0);
  assert.equal(toOwnerRes.output.container, true);
  const privatePost = f.calls.filter((c) => c.method === 'chat.postMessage').at(-1);
  assert.equal(privatePost.body.channel, 'DFAKEBOT01');
  assert.deepEqual(privatePost.body.blocks.map((b) => b.type), ['markdown', 'container']);

  // 4) tell-owner 支持 --container-file（可搭配正文或单独用容器承载细节）。
  const told = await f.cli('tell-owner', '--topic', '🟢 巡检汇总', '--container-file', containerPath, '一切正常');
  assert.equal(told.code, 0);
  assert.equal(told.output.container, true);
  const tellPost = f.calls.filter((c) => c.method === 'chat.postMessage').at(-1);
  assert.deepEqual(tellPost.body.blocks.map((b) => b.type), ['markdown', 'container']);

  // 5) --as-owner（个人账号身份）不支持 container 块，明确报 CONTAINER_REQUIRES_BOT。
  const asOwnerRes = await f.cli('reply-item', String(f.item.id), '测试', '--as-owner', '--container-file', containerPath);
  assert.equal(asOwnerRes.code, 1);
  assert.equal(asOwnerRes.output.error, 'CONTAINER_REQUIRES_BOT');

  // 6) container 内含疑似密钥（含原生 child_blocks）会被出站扫描拦截。
  const secretContainer = path.join(f.baseDir, 'secret-container.json');
  fs.writeFileSync(secretContainer, JSON.stringify({
    title: '明细',
    child_blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `leak ${fakeToken}` } }],
  }));
  const blockedReply = await f.cli('reply-item', String(f.item.id), '安全正文', '--container-file', secretContainer);
  assert.equal(blockedReply.code, 2);
  assert.equal(blockedReply.output.error, 'SECRET_PATTERN');
  const blockedTell = await f.cli('tell-owner', '--topic', '巡检', '--container-file', secretContainer, '安全正文');
  assert.equal(blockedTell.code, 2);
  assert.equal(blockedTell.output.error, 'SECRET_PATTERN');
  const blockedUpdate = await f.cli('update', 'CFAKECHAN1', '920.1', '--container-file', secretContainer);
  assert.equal(blockedUpdate.code, 2);
  assert.equal(blockedUpdate.output.error, 'SECRET_PATTERN');
});

test('buildLinkButtonsBlock validates URL link buttons and extracts text for secret scanning', () => {
  const valid = buildLinkButtonsBlock([
    { text: '打开验收报告', url: 'https://example.com/report/1', style: 'primary' },
    { text: '查看 Issue', url: 'https://example.com/issue/42' },
  ], { blockId: 'links_fixed' });
  assert.equal(valid.error, undefined);
  assert.equal(valid.block.type, 'actions');
  assert.equal(valid.block.block_id, 'links_fixed');
  assert.equal(valid.block.elements.length, 2);
  assert.deepEqual(valid.block.elements[0], {
    type: 'button',
    action_id: 'link_0',
    text: { type: 'plain_text', text: '打开验收报告', emoji: true },
    url: 'https://example.com/report/1',
    style: 'primary',
  });
  assert.equal(valid.block.elements[1].style, undefined);
  assert.match(valid.textForSecretScan, /打开验收报告.*https:\/\/example\.com\/report\/1.*查看 Issue/s);

  // 支持 { buttons: [...] } 包裹格式。
  const wrapped = buildLinkButtonsBlock({ buttons: [{ text: 'Preview', url: 'http://example.com/preview' }] });
  assert.equal(wrapped.error, undefined);

  // 拒绝空数组、超 5 个、非法协议、非法 style、超长文案。
  assert.equal(buildLinkButtonsBlock([]).error, 'INVALID_BUTTONS');
  assert.equal(buildLinkButtonsBlock(Array.from({ length: 6 }, (_, i) => ({ text: `b${i}`, url: 'https://example.com' }))).error, 'INVALID_BUTTONS');
  assert.equal(buildLinkButtonsBlock([{ text: 'bad', url: 'javascript:alert(1)' }]).error, 'INVALID_BUTTONS');
  assert.equal(buildLinkButtonsBlock([{ text: 'bad', url: 'https://example.com', style: 'secondary' }]).error, 'INVALID_BUTTONS');
  assert.equal(buildLinkButtonsBlock([{ text: 'x'.repeat(76), url: 'https://example.com' }]).error, 'INVALID_BUTTONS');
});

test('reply-item, update, and tell-owner support --buttons-file with secret scanning and bot-only enforcement', async (t) => {
  const f = fixture(t, {
    bot: true,
    ledger: { channelIdentity: 'bot' },
    slack: (call) => {
      if (call.method === 'conversations.info') return { ok: true, channel: { id: call.body.channel, is_channel: true, is_im: false, is_mpim: false } };
      if (call.method === 'conversations.open') return { ok: true, channel: { id: 'DFAKEBOT01' } };
      if (call.method === 'chat.update') return { ok: true, ts: call.body.ts, channel: call.body.channel };
      if (call.method === 'chat.postMessage') return { ok: true, ts: '930.1', channel: call.body.channel };
      return { ok: true };
    },
  });
  f.withStore((store) => store.enrich(f.item.id, { requesterKind: 'member' }));

  const buttonsPath = path.join(f.baseDir, 'buttons.json');
  fs.writeFileSync(buttonsPath, JSON.stringify([
    { text: '打开验收报告', url: 'https://example.com/report/99', style: 'primary' },
    { text: '查看 PR', url: 'https://example.com/pr/99' },
  ]));
  const containerPath = path.join(f.baseDir, 'container.json');
  fs.writeFileSync(containerPath, JSON.stringify({ title: '详情', items: ['检查项通过'] }));

  // 1) reply-item 支持与正文、--container-file 组合，actions 按钮排在底部。
  const rep = await f.cli('reply-item', String(f.item.id), '验收通过', '--container-file', containerPath, '--buttons-file', buttonsPath);
  assert.equal(rep.code, 0);
  assert.equal(rep.output.buttons, true);
  const posted = f.calls.filter((c) => c.method === 'chat.postMessage').at(-1);
  assert.deepEqual(posted.body.blocks.map((b) => b.type), ['markdown', 'container', 'actions']);
  assert.equal(posted.body.blocks[2].elements[0].style, 'primary');

  // 2) update 支持刷新 --buttons-file。
  const up = await f.cli('update', 'CFAKECHAN1', '930.1', '已更新报告', '--buttons-file', buttonsPath);
  assert.equal(up.code, 0);
  assert.equal(up.output.buttons, true);
  const updated = f.calls.filter((c) => c.method === 'chat.update').at(-1);
  assert.deepEqual(updated.body.blocks.map((b) => b.type), ['markdown', 'actions']);

  // 3) reply-item --to-owner 与 tell-owner 支持 --buttons-file。
  const toOwnerRes = await f.cli('reply-item', String(f.item.id), '简短结论', '--to-owner', '--buttons-file', buttonsPath);
  assert.equal(toOwnerRes.code, 0);
  assert.equal(toOwnerRes.output.buttons, true);
  const privatePost = f.calls.filter((c) => c.method === 'chat.postMessage').at(-1);
  assert.equal(privatePost.body.channel, 'DFAKEBOT01');
  assert.deepEqual(privatePost.body.blocks.map((b) => b.type), ['markdown', 'actions']);

  const told = await f.cli('tell-owner', '--topic', '🟢 验收完成', '--buttons-file', buttonsPath, '报告已就绪');
  assert.equal(told.code, 0);
  assert.equal(told.output.buttons, true);
  const tellPost = f.calls.filter((c) => c.method === 'chat.postMessage').at(-1);
  assert.deepEqual(tellPost.body.blocks.map((b) => b.type), ['markdown', 'actions']);

  // 4) --as-owner 拒绝 --buttons-file。
  const asOwnerRes = await f.cli('reply-item', String(f.item.id), '测试', '--as-owner', '--buttons-file', buttonsPath);
  assert.equal(asOwnerRes.code, 1);
  assert.equal(asOwnerRes.output.error, 'BUTTONS_REQUIRES_BOT');

  // 5) 按钮 URL 含疑似密钥会被出站扫描拦截。
  const fakeToken = ['xoxp', '111111111111', '222222222222', 'aaaaaaaaaaaaaaaaaaaaaaaa'].join('-');
  const secretButtons = path.join(f.baseDir, 'secret-buttons.json');
  fs.writeFileSync(secretButtons, JSON.stringify([{ text: '打开', url: `https://example.com/?t=${fakeToken}` }]));
  assert.equal((await f.cli('reply-item', String(f.item.id), '安全正文', '--buttons-file', secretButtons)).code, 2);
  assert.equal((await f.cli('tell-owner', '--topic', '报告', '--buttons-file', secretButtons, '安全正文')).code, 2);
  assert.equal((await f.cli('update', 'CFAKECHAN1', '930.1', '--buttons-file', secretButtons)).code, 2);
});

test('buildRichTextBlock, buildTableBlock, and buildContextBlock validate schemas and convert markdown cleanly', () => {
  // 1) rich_text: 彻底避免中文标点紧贴加粗星号外露，支持多级列表、引用、代码块与删除线。
  const rt = buildRichTextBlock([
    '## 巡检结论',
    '**把"受阻"记成"跳过"**（已证实）并修复 ~~旧逻辑~~ `foo()` [PR #1](https://example.com/pr/1)',
    '> 引用说明',
    '- 第一项',
    '  - 子项',
    '1. 步骤一',
    '```js',
    'const x = 1;',
    '```',
  ].join('\n'), { blockId: 'rt_fixed' });
  assert.equal(rt.error, undefined);
  assert.equal(rt.block.type, 'rich_text');
  assert.equal(rt.block.block_id, 'rt_fixed');
  assert.deepEqual(rt.block.elements.map((e) => e.type), [
    'rich_text_section',
    'rich_text_section',
    'rich_text_quote',
    'rich_text_list',
    'rich_text_list',
    'rich_text_list',
    'rich_text_preformatted',
  ]);
  assert.equal(rt.block.elements[1].elements[0].text, '把"受阻"记成"跳过"');
  assert.deepEqual(rt.block.elements[1].elements[0].style, { bold: true });
  assert.equal(rt.block.elements[4].indent, 1);
  assert.equal(rt.block.elements[5].style, 'ordered');
  assert.equal(buildRichTextBlock('   ').error, 'INVALID_RICH_TEXT');

  // 1b) rich_text 与 table 里的 :emoji: shortcode 转成原生 emoji 元素，不误伤行内代码、时间戳或冒号标识符。
  const rtEmoji = buildRichTextBlock(':bulb: **:rocket: 结论** `foo :bulb:` 12:30:45 a:b:c :+1:', { blockId: 'rt_emoji' });
  assert.equal(rtEmoji.error, undefined);
  assert.deepEqual(rtEmoji.block.elements[0].elements, [
    { type: 'emoji', name: 'bulb' },
    { type: 'text', text: ' ' },
    { type: 'emoji', name: 'rocket' },
    { type: 'text', text: ' 结论', style: { bold: true } },
    { type: 'text', text: ' ' },
    { type: 'text', text: 'foo :bulb:', style: { code: true } },
    { type: 'text', text: ' 12:30:45 a:b:c ' },
    { type: 'emoji', name: '+1' },
  ]);

  // 1c) rich_text 与 table 里的粗体/删除线/标题内嵌链接、代码以及链接内嵌样式不会退化成普通文本。
  const rtNested = buildRichTextBlock(
    [
      '**结论：不是本次发布（含 [PR #8003](https://example.com/pr/8003)）引入的回归，见 `#1886`**',
      '**[PR #8004](https://example.com/pr/8004)** · [**PR #8005**](https://example.com/pr/8005) · [`PR #8006`](https://example.com/pr/8006) · ~~旧 [PR #1](https://example.com/pr/1)~~',
      '## [PR #8003](https://example.com/pr/8003) 复查',
    ].join('\n\n'),
    { blockId: 'rt_nested' },
  );
  assert.equal(rtNested.error, undefined);
  assert.deepEqual(rtNested.block.elements[0].elements, [
    { type: 'text', text: '结论：不是本次发布（含 ', style: { bold: true } },
    { type: 'link', url: 'https://example.com/pr/8003', text: 'PR #8003', style: { bold: true } },
    { type: 'text', text: '）引入的回归，见 ', style: { bold: true } },
    { type: 'text', text: '#1886', style: { bold: true, code: true } },
  ]);
  assert.deepEqual(rtNested.block.elements[1].elements, [
    { type: 'link', url: 'https://example.com/pr/8004', text: 'PR #8004', style: { bold: true } },
    { type: 'text', text: ' · ' },
    { type: 'link', url: 'https://example.com/pr/8005', text: 'PR #8005', style: { bold: true } },
    { type: 'text', text: ' · ' },
    { type: 'link', url: 'https://example.com/pr/8006', text: 'PR #8006', style: { code: true } },
    { type: 'text', text: ' · ' },
    { type: 'text', text: '旧 ', style: { strike: true } },
    { type: 'link', url: 'https://example.com/pr/1', text: 'PR #1', style: { strike: true } },
  ]);
  assert.deepEqual(rtNested.block.elements[2].elements, [
    { type: 'link', url: 'https://example.com/pr/8003', text: 'PR #8003', style: { bold: true } },
    { type: 'text', text: ' 复查', style: { bold: true } },
  ]);

  // 1d) oneLineMarkdown 按可见长度截断，不把 [label](url) 拦腰截断成坏链接。
  const longUrl = 'https://example.com/archives/CFAKECHAN1/p1798160361056389?thread_ts=1792538018.731619&cid=CFAKECHAN1';
  const shortVisibleWithLongUrl = `在 [原 Slack 讨论](${longUrl}) 提出把草稿保存作为候选`;
  assert.equal(oneLineMarkdown(shortVisibleWithLongUrl, 120), shortVisibleWithLongUrl);
  const truncatedWithLink = oneLineMarkdown(`开头说明 [PR #8003](${longUrl}) ${'细节'.repeat(40)}`, 30);
  assert.ok(truncatedWithLink.includes(`[PR #8003](${longUrl})`), 'link before cut must remain intact');
  assert.ok(truncatedWithLink.endsWith('…'));
  const truncatedAtLink = oneLineMarkdown(`前缀文字很长很长 [非常长的链接标题名称](${longUrl}) 后面还有`, 14);
  assert.ok(truncatedAtLink.includes(`](${longUrl})`) || !truncatedAtLink.includes('](http'), 'never leave an unclosed markdown URL');

  // 2) table: 纯文本用 raw_text，含行内 Markdown 或 :emoji: 的单元格自动转 rich_text。
  const tbl = buildTableBlock({
    headers: ['仓库', '状态', '说明'],
    rows: [
      ['[repo-a #1](https://example.com/1)', ':white_check_mark: 通过', '**无阻塞** 项'],
      ['repo-b', '🟡 待修', '纯文本说明'],
    ],
    align: ['left', 'center', 'left'],
  }, { blockId: 'tbl_fixed' });
  assert.equal(tbl.error, undefined);
  assert.equal(tbl.block.type, 'table');
  assert.equal(tbl.block.rows.length, 3);
  assert.equal(tbl.block.rows[0][0].type, 'raw_text');
  assert.equal(tbl.block.rows[1][0].type, 'rich_text');
  assert.equal(tbl.block.rows[1][1].type, 'rich_text');
  assert.deepEqual(tbl.block.rows[1][1].elements[0].elements[0], { type: 'emoji', name: 'white_check_mark' });
  assert.equal(tbl.block.rows[1][2].type, 'rich_text');
  assert.equal(tbl.block.rows[2][0].type, 'raw_text');
  assert.equal(tbl.block.column_settings[1].align, 'center');
  assert.equal(buildTableBlock({ headers: [], rows: [['a']] }).error, 'INVALID_TABLE');
  assert.equal(buildTableBlock({ headers: ['a', 'b'], rows: [['only-one']] }).error, 'INVALID_TABLE');
  assert.equal(buildTableBlock({ headers: ['a'], rows: [['1']], align: ['justify'] }).error, 'INVALID_TABLE');

  // 3) context: 转换 [label](url) 为 mrkdwn 链接并校验长度。
  const ctx = buildContextBlock('数据源：[监控看板](https://example.com/dash) · 耗时 3s', { blockId: 'ctx_fixed' });
  assert.equal(ctx.error, undefined);
  assert.equal(ctx.block.type, 'context');
  assert.equal(ctx.block.elements[0].text, '数据源：<https://example.com/dash|监控看板> · 耗时 3s');
  assert.equal(buildContextBlock('').error, 'INVALID_CONTEXT');
  assert.equal(buildContextBlock('x'.repeat(1001)).error, 'INVALID_CONTEXT');
});

test('reply-item, update, and tell-owner support --rich-text, --table-file, and --context together with secret scanning', async (t) => {
  const f = fixture(t, {
    bot: true,
    ledger: { channelIdentity: 'bot' },
    slack: (call) => {
      if (call.method === 'conversations.info') return { ok: true, channel: { id: call.body.channel, is_channel: true, is_im: false, is_mpim: false } };
      if (call.method === 'conversations.open') return { ok: true, channel: { id: 'DFAKEBOT01' } };
      if (call.method === 'chat.update') return { ok: true, ts: call.body.ts, channel: call.body.channel };
      if (call.method === 'chat.postMessage') return { ok: true, ts: '940.1', channel: call.body.channel };
      return { ok: true };
    },
  });
  f.withStore((store) => store.enrich(f.item.id, { requesterKind: 'member' }));

  const tablePath = path.join(f.baseDir, 'table.json');
  fs.writeFileSync(tablePath, JSON.stringify({
    headers: ['模块', '结论'],
    rows: [['[PR #7](https://example.com/pr/7)', '✅ 通过']],
  }));
  const buttonsPath = path.join(f.baseDir, 'buttons.json');
  fs.writeFileSync(buttonsPath, JSON.stringify([{ text: '打开报告', url: 'https://example.com/report', style: 'primary' }]));

  const rep = await f.cli(
    'reply-item', String(f.item.id), '**把"受阻"记成"跳过"**（已证实）',
    '--rich-text', '--table-file', tablePath, '--buttons-file', buttonsPath, '--context', '分支 main · 耗时 5s',
  );
  assert.equal(rep.code, 0);
  assert.deepEqual([rep.output.rich_text, rep.output.table, rep.output.buttons, rep.output.context], [true, true, true, true]);
  const posted = f.calls.filter((c) => c.method === 'chat.postMessage').at(-1);
  assert.deepEqual(posted.body.blocks.map((b) => b.type), ['rich_text', 'table', 'actions', 'context']);

  const told = await f.cli('tell-owner', '--topic', '🟢 日报', '--rich-text', '--table-file', tablePath, '--context', '过去 24h', '一切正常');
  assert.equal(told.code, 0);
  assert.deepEqual(f.calls.filter((c) => c.method === 'chat.postMessage').at(-1).body.blocks.map((b) => b.type), ['rich_text', 'table', 'context']);

  const up = await f.cli('update', 'CFAKECHAN1', '940.1', '更新后正文', '--rich-text', '--table-file', tablePath, '--context', '已刷新');
  assert.equal(up.code, 0);
  assert.deepEqual(f.calls.filter((c) => c.method === 'chat.update').at(-1).body.blocks.map((b) => b.type), ['rich_text', 'table', 'context']);

  assert.equal((await f.cli('reply-item', String(f.item.id), '测试', '--as-owner', '--rich-text')).output.error, 'RICH_TEXT_REQUIRES_BOT');
  assert.equal((await f.cli('reply-item', String(f.item.id), '测试', '--as-owner', '--table-file', tablePath)).output.error, 'TABLE_REQUIRES_BOT');
  assert.equal((await f.cli('reply-item', String(f.item.id), '测试', '--as-owner', '--context', 'meta')).output.error, 'CONTEXT_REQUIRES_BOT');

  const fakeToken = ['xoxp', '111111111111', '222222222222', 'aaaaaaaaaaaaaaaaaaaaaaaa'].join('-');
  const secretTable = path.join(f.baseDir, 'secret-table.json');
  fs.writeFileSync(secretTable, JSON.stringify({ headers: ['k'], rows: [[fakeToken]] }));
  assert.equal((await f.cli('reply-item', String(f.item.id), '正文', '--table-file', secretTable)).code, 2);
  assert.equal((await f.cli('reply-item', String(f.item.id), '正文', '--context', `leak ${fakeToken}`)).code, 2);
});

test('send-item sends to internal colleague 1:1 DM or internal channel when owner-initiated or approved, and notifies on close', async (t) => {
  let seq = 0;
  const users = {
    [OWNER_ID]: { id: OWNER_ID, team_id: 'TFAKETEAM1', real_name: 'Owner' },
    UFAKEPEER01: { id: 'UFAKEPEER01', team_id: 'TFAKETEAM1', real_name: 'Peer Member' },
    UFAKEEXT001: { id: 'UFAKEEXT001', team_id: 'TOTHERTEAM', real_name: 'External User', is_external: true },
    UFAKEGUEST1: { id: 'UFAKEGUEST1', team_id: 'TFAKETEAM1', real_name: 'Guest', is_restricted: true },
    UFAKEBOT001: { id: 'UFAKEBOT001', team_id: 'TFAKETEAM1', real_name: 'Some Bot', is_bot: true },
  };
  const channels = {
    CFAKEINT01: { id: 'CFAKEINT01', name: 'internal-eng', is_channel: true, is_im: false, is_mpim: false, is_ext_shared: false },
    GFAKEPRIV1: { id: 'GFAKEPRIV1', name: 'private-team', is_channel: false, is_private: true, is_im: false, is_mpim: false, is_ext_shared: false },
    CFAKEEXT01: { id: 'CFAKEEXT01', name: 'shared-client', is_channel: true, is_im: false, is_mpim: false, is_ext_shared: true },
    GFAKEMPIM1: { id: 'GFAKEMPIM1', name: 'mpdm-group', is_mpim: true },
  };
  const f = fixture(t, {
    bot: true,
    ledger: { channelIdentity: 'bot' },
    slack: (call, token) => {
      if (call.method === 'users.info') {
        const u = users[call.body.user];
        return u ? { ok: true, user: u } : { ok: false, error: 'user_not_found' };
      }
      if (call.method === 'conversations.open') {
        if (call.body.users === OWNER_ID) return { ok: true, channel: { id: 'DFAKEBOT01' } };
        if (call.body.users === 'UFAKEPEER01') return { ok: true, channel: { id: 'DFAKEPEER9' } };
        return { ok: false, error: 'user_not_found' };
      }
      if (call.method === 'conversations.info') {
        const ch = channels[call.body.channel];
        if (!ch) return { ok: false, error: 'channel_not_found' };
        if (ch.is_private && token === 'fake-bot-token') return { ok: false, error: 'channel_not_found' };
        return { ok: true, channel: ch };
      }
      if (call.method === 'chat.getPermalink') return { ok: true, permalink: `https://slack.invalid/archives/${call.body.channel}/p${call.body.message_ts.replace('.', '')}` };
      if (call.method === 'chat.postMessage') return { ok: true, ts: `${960 + ++seq}.1`, channel: call.body.channel };
      if (call.method === 'chat.update') return { ok: true, ts: call.body.ts, channel: call.body.channel };
      if (call.method === 'reactions.remove') return { ok: true };
      return { ok: true };
    },
  });
  const record = (...argv) => runItemCommand(argv, { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });

  const selfItem = f.withStore((store) => {
    const { item } = store.record({
      channel: 'DFAKEDM001', messageTs: '701.2', threadTs: '701.0', conversation: 'DFAKEDM001:701.0', requester: OWNER_ID, entry: 'self',
    });
    return store.enrich(item.id, { requesterKind: 'owner' });
  });
  await record('outcome', String(selfItem.id), 'semi', '--topic', '转发总结给 Peer', '--summary', '把讨论总结发给 Peer', '--confirmed', '总结发给 Peer');
  const dmSent = await f.cli('send-item', String(selfItem.id), '--to-user', 'UFAKEPEER01', '会议总结如下');
  assert.equal(dmSent.code, 0);
  assert.deepEqual(
    [dmSent.output.ok, dmSent.output.as, dmSent.output.to, dmSent.output.target, dmSent.output.channel],
    [true, 'owner', 'user', 'UFAKEPEER01', 'DFAKEPEER9'],
  );
  const dmPost = posts(f).at(-1);
  assert.equal(dmPost.token, 'fake-user-token');
  assert.equal(dmPost.body.channel, 'DFAKEPEER9');
  assert.equal(dmPost.body.thread_ts, undefined);
  assert.equal(dmPost.body.blocks.at(-1).elements[0].text, SIG_TRIGGERED);
  assert.ok(f.sentTs().includes(dmSent.output.ts));
  const storedSelf = f.withStore((store) => store.get(selfItem.id));
  assert.deepEqual([storedSelf.reply_channel, storedSelf.reply_as], ['DFAKEPEER9', 'owner']);
  const closedSelf = await record('close', String(selfItem.id), '--evidence', '已将讨论总结私发给 Peer');
  assert.equal(closedSelf.notice, 'sent');

  const chanItem = f.withStore((store) => {
    const { item } = store.record({
      channel: 'DFAKEDM001', messageTs: '702.2', threadTs: '702.0', conversation: 'DFAKEDM001:702.0', requester: OWNER_ID, entry: 'self',
    });
    return store.enrich(item.id, { requesterKind: 'owner' });
  });
  await record('outcome', String(chanItem.id), 'semi', '--topic', '同步结论到频道', '--summary', '发到 internal-eng', '--confirmed', '发到 internal-eng');
  const chSent = await f.cli('send-item', String(chanItem.id), '--to-channel', 'CFAKEINT01', '--thread-ts', '888.0', '--rich-text', '**结论**已同步');
  assert.equal(chSent.code, 0);
  assert.deepEqual(
    [chSent.output.as, chSent.output.to, chSent.output.target, chSent.output.thread_ts, chSent.output.rich_text],
    ['bot', 'channel', 'CFAKEINT01', '888.0', true],
  );
  const chPost = posts(f).at(-1);
  assert.equal(chPost.token, 'fake-bot-token');
  assert.equal(chPost.body.thread_ts, '888.0');
  assert.equal(chPost.body.blocks[0].type, 'rich_text');
  assert.equal(f.withStore((store) => store.get(chanItem.id)).reply_as, 'bot_forward');
  const closedChan = await record('close', String(chanItem.id), '--evidence', '已发到 #internal-eng');
  assert.equal(closedChan.notice, 'sent');

  const privItem = f.withStore((store) => store.record({
    channel: 'DFAKEDM001', messageTs: '703.2', threadTs: '703.0', conversation: 'DFAKEDM001:703.0', requester: OWNER_ID, entry: 'self',
  }).item);
  const postsBeforePriv = posts(f).length;
  const privRefused = await f.cli('send-item', String(privItem.id), '--to-channel', 'GFAKEPRIV1', '私有频道通知');
  assert.deepEqual([privRefused.code, privRefused.output.error], [1, 'BOT_NOT_IN_CHANNEL']);
  assert.equal(posts(f).length, postsBeforePriv);
  const privAsOwner = await f.cli('send-item', String(privItem.id), '--to-channel', 'GFAKEPRIV1', '--as-owner', '私有频道通知');
  assert.deepEqual([privAsOwner.code, privAsOwner.output.as], [0, 'owner']);
  assert.equal(posts(f).at(-1).body.blocks.at(-1).elements[0].text, SIG_TRIGGERED);

  const mentionItem = f.withStore((store) => {
    const { item } = store.record({
      channel: 'CFAKECHAN1', messageTs: '704.2', threadTs: '704.0', conversation: 'CFAKECHAN1:704.0', requester: 'UFAKEPEER01', entry: 'mention',
    });
    return store.enrich(item.id, { requesterKind: 'member' });
  });
  const unauth = await f.cli('send-item', String(mentionItem.id), '--to-user', 'UFAKEPEER01', '未经授权');
  assert.deepEqual([unauth.code, unauth.output.error], [1, 'OWNER_AUTH_REQUIRED']);
  await record('outcome', String(mentionItem.id), 'semi', '--topic', '转告', '--summary', '转告给 Peer');
  const waitingApproval = await f.cli('send-item', String(mentionItem.id), '--to-user', 'UFAKEPEER01', '未点批准');
  assert.deepEqual([waitingApproval.code, waitingApproval.output.error], [1, 'NOT_APPROVED']);
  await record('approve', String(mentionItem.id), '--note', '发吧');
  const approvedSend = await f.cli('send-item', String(mentionItem.id), '--to-user', 'UFAKEPEER01', '已批准转发');
  assert.deepEqual([approvedSend.code, approvedSend.output.as], [0, 'owner']);

  const selfSemi = f.withStore((store) => store.record({
    channel: 'DFAKEDM001', messageTs: '705.2', threadTs: '705.0', conversation: 'DFAKEDM001:705.0', requester: OWNER_ID, entry: 'self',
  }).item);
  await record('outcome', String(selfSemi.id), 'semi', '--topic', '先看草稿', '--summary', '等确认');
  assert.deepEqual((await f.cli('send-item', String(selfSemi.id), '--to-user', 'UFAKEPEER01', '绕过')).output.error, 'NOT_APPROVED');
  assert.deepEqual((await f.cli('send-item', String(selfItem.id), '--to-user', 'UFAKEPEER01', '重复')).output.error, 'ITEM_CLOSED');

  const guardItem = f.withStore((store) => store.record({
    channel: 'DFAKEDM001', messageTs: '706.2', threadTs: '706.0', conversation: 'DFAKEDM001:706.0', requester: OWNER_ID, entry: 'self',
  }).item);
  const postsBeforeGuard = posts(f).length;
  assert.equal((await f.cli('send-item', String(guardItem.id), '--to-user', OWNER_ID, '发给自己')).output.error, 'USE_TO_OWNER');
  assert.equal((await f.cli('send-item', String(guardItem.id), '--to-user', 'UFAKEEXT001', '外部')).output.error, 'TARGET_NOT_MEMBER');
  assert.equal((await f.cli('send-item', String(guardItem.id), '--to-user', 'UFAKEGUEST1', '访客')).output.error, 'TARGET_NOT_MEMBER');
  assert.equal((await f.cli('send-item', String(guardItem.id), '--to-user', 'UFAKEBOT001', '机器人')).output.error, 'TARGET_NOT_MEMBER');
  assert.equal((await f.cli('send-item', String(guardItem.id), '--to-user', 'UFAKEMISS01', '不存在')).output.error, 'TARGET_USER_NOT_FOUND');
  assert.equal((await f.cli('send-item', String(guardItem.id), '--to-channel', 'CFAKEEXT01', '外部群')).output.error, 'TARGET_EXTERNAL_CHANNEL');
  assert.equal((await f.cli('send-item', String(guardItem.id), '--to-channel', 'GFAKEMPIM1', '多人私聊')).output.error, 'INVALID_TARGET');
  assert.equal((await f.cli('send-item', String(guardItem.id), '--to-channel', 'DFAKEPEER9', '私聊ID')).output.error, 'INVALID_TARGET');
  assert.equal((await f.cli('send-item', String(guardItem.id), '--to-user', 'UFAKEPEER01', '--thread-ts', '1.1', '错参数')).output.error, 'USAGE');
  assert.equal((await f.cli('send-item', String(guardItem.id), '--to-user', 'UFAKEPEER01', '--rich-text', '正文')).output.error, 'RICH_TEXT_REQUIRES_BOT');
  assert.equal(posts(f).length, postsBeforeGuard);

  const leaked = await f.cli('send-item', String(guardItem.id), '--to-user', 'UFAKEPEER01', `secret ${fakeToken}`);
  assert.deepEqual([leaked.code, leaked.output.error, leaked.output.handed_to_owner], [2, 'SECRET_PATTERN', true]);
  assert.equal(f.withStore((store) => store.get(guardItem.id)).status, 'awaiting_owner');
});

test('send-item supports top-level image attachments using conversations.history when no thread_ts is given', async (t) => {
  const f = fixture(t, {
    ledger: { channelIdentity: 'bot' },
    slack: fileSlack((call) => {
      if (call.method === 'users.info') return { ok: true, user: { id: call.body.user, team_id: 'TFAKETEAM1', real_name: 'Member' } };
      if (call.method === 'conversations.open') return { ok: true, channel: { id: 'DFAKEPEER9' } };
      if (call.method === 'conversations.history') {
        return { ok: true, messages: [{ ts: '977.1', files: [{ id: 'FFAKEFILE1' }] }] };
      }
      return { ok: true };
    }),
  });
  const selfItem = f.withStore((store) => store.record({
    channel: 'DFAKEDM001', messageTs: '710.2', threadTs: '710.0', conversation: 'DFAKEDM001:710.0', requester: OWNER_ID, entry: 'self',
  }).item);
  const img = writeFile(f, 'summary.png', PNG);
  const res = await f.cli('send-item', String(selfItem.id), '--to-user', 'UFAKEPEER01', '附图总结', '--image', img);
  assert.equal(res.code, 0);
  assert.deepEqual([res.output.channel, res.output.ts, res.output.images], ['DFAKEPEER9', '977.1', { ok: true, count: 1 }]);
  const complete = f.calls.find((c) => c.method === 'files.completeUploadExternal');
  assert.equal(complete.body.channel_id, 'DFAKEPEER9');
  assert.equal(complete.body.thread_ts, undefined);
  assert.ok(f.calls.some((c) => c.method === 'conversations.history' && c.body.channel === 'DFAKEPEER9'));
  assert.deepEqual(f.sentTs(), ['977.1']);
});

test('slack-cli --body-stdin and --body-file preserve backticks and special chars across send commands and enforce unapproved revise lock', async (t) => {
  const f = fixture(t, {
    bot: true,
    ledger: { channelIdentity: 'bot' },
    slack: (call) => {
      if (call.method === 'conversations.open') return { ok: true, channel: { id: call.body.users === OWNER_ID ? 'DFAKEBOT01' : 'DFAKEPEER9' } };
      if (call.method === 'conversations.info') return { ok: true, channel: { id: call.body.channel, is_im: false, is_mpim: false, name: 'eng-room' } };
      if (call.method === 'users.info') return { ok: true, user: { id: call.body.user, team_id: 'TFAKETEAM1', real_name: 'Peer' } };
      if (call.method === 'chat.postMessage') return { ok: true, ts: '980.1', channel: call.body.channel };
      if (call.method === 'chat.update') return { ok: true, ts: call.body.ts, channel: call.body.channel };
      return { ok: true };
    },
  });
  const tricky = '已派 `Code Review Gate`（子任务 `TASK-101`，当前 `in_progress`）审查 `#2045`（`$PATH` 原样保留）';
  const bodyFile = writeFile(f, 'msg.md', Buffer.from(`${tricky}\n`, 'utf8'));

  const r1 = await runCli(['reply-item', String(f.item.id), '--body-stdin'], { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now, stdin: `${tricky}\n` });
  assert.equal(r1.code, 0);
  assert.equal(bodyMarkdown(f.calls.filter((c) => c.method === 'chat.postMessage').at(-1).body), tricky);

  const r2 = await runCli(['notify-item', String(f.item.id), '--body-file', bodyFile], { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  assert.equal(r2.code, 0);
  assert.ok(bodyMarkdown(f.calls.filter((c) => c.method === 'chat.postMessage').at(-1).body).includes(tricky));

  const r3 = await runCli(['tell-owner', '--topic', 'CR 进度', '--body-stdin'], { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now, stdin: tricky });
  assert.equal(r3.code, 0);
  assert.ok(bodyMarkdown(f.calls.filter((c) => c.method === 'chat.postMessage').at(-1).body).includes(tricky));

  const r4 = await runCli(['update', 'CFAKECHAN1', '980.1', '--body-stdin'], { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now, stdin: tricky });
  assert.equal(r4.code, 0);
  assert.equal(bodyMarkdown(f.calls.filter((c) => c.method === 'chat.update').at(-1).body), tricky);
  const r5 = await runCli(['send', 'CFAKECHAN1', '-', '--body-file', bodyFile], { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  assert.equal(r5.code, 0);
  assert.equal(bodyMarkdown(f.calls.filter((c) => c.method === 'chat.postMessage').at(-1).body), tricky);

  const conflict = await runCli(['reply-item', String(f.item.id), 'inline', '--body-stdin'], { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now, stdin: 'x' });
  assert.deepEqual([conflict.code, conflict.output.error], [1, 'USAGE']);
  const missing = await runCli(['reply-item', String(f.item.id), '--body-file', path.join(f.baseDir, 'nope.md')], { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now });
  assert.deepEqual([missing.code, missing.output.error], [1, 'BODY_FILE_NOT_FOUND']);

  const semi = f.withStore((store) => {
    const it = store.record({ channel: 'DFAKEDM001', messageTs: '720.2', threadTs: '720.0', conversation: 'DFAKEDM001:720.0', requester: OWNER_ID, entry: 'self' }).item;
    store.setOutcome(it.id, 'semi', { topic: '发消息', summary: '草稿' });
    return store.revise(it.id, '先改一下');
  });
  const blocked = await runCli(['send-item', String(semi.id), '--to-user', 'UFAKEPEER01', '--body-stdin'], { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now, stdin: tricky });
  assert.deepEqual([blocked.code, blocked.output.error], [1, 'NOT_APPROVED']);
  f.withStore((store) => store.approve(semi.id, '可以发'));
  const sent = await runCli(['send-item', String(semi.id), '--to-user', 'UFAKEPEER01', '--body-stdin'], { baseDir: f.baseDir, env: {}, fetch: f.fetch, now: f.now, stdin: tricky });
  assert.equal(sent.code, 0);
  assert.equal(bodyMarkdown(f.calls.filter((c) => c.method === 'chat.postMessage').at(-1).body), tricky);
});

function buildZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const { name, data, deflate = false, encrypted = false } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const body = deflate ? zlib.deflateRawSync(raw) : raw;
    const method = deflate ? 8 : 0;
    const flags = encrypted ? 1 : 0;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localParts.push(local, body);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    cdParts.push(cd);
    offset += local.length + body.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('reply-item and send-item --file enforces owner auth, allowlist, magic headers, sensitive paths, and secret scanning including zip contents', async (t) => {
  const f = fixture(t, {
    bot: true,
    ledger: { channelIdentity: 'bot' },
    slack: fileSlack((call) => {
      if (call.method === 'users.info') return { ok: true, user: { id: call.body.user, team_id: 'TFAKETEAM1', real_name: 'Peer' } };
      if (call.method === 'conversations.info') return { ok: true, channel: { id: call.body.channel, is_im: false, is_mpim: false, name: 'eng-room' } };
      if (call.method === 'conversations.open') return { ok: true, channel: { id: call.body.users === OWNER_ID ? 'DFAKEBOT01' : 'DFAKEPEER9' } };
      if (call.method === 'conversations.replies') return { ok: true, messages: [{ ts: '991.1', files: [{ id: 'FFAKEFILE1' }] }] };
      if (call.method === 'conversations.history') return { ok: true, messages: [{ ts: '992.1', files: [{ id: 'FFAKEFILE1' }] }] };
      return { ok: true };
    }),
  });

  const cleanZip = writeFile(f, 'skill-bundle.zip', buildZip([
    { name: 'sample-skill/SKILL.md', data: '# Sample Skill\nClean doc', deflate: true },
    { name: 'sample-skill/scripts/run.py', data: 'print("ok")\n', deflate: false },
  ]));
  const cleanMd = writeFile(f, 'report.md', Buffer.from('# Report\nAll clear.\n', 'utf8'));
  const cleanPdf = writeFile(f, 'spec.pdf', Buffer.from('%PDF-1.7\n1 0 obj\n', 'latin1'));
  const cleanMp4 = writeFile(f, 'demo.mp4', Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypisom', 'latin1')]));
  const fakeZip = writeFile(f, 'fake.zip', Buffer.from('not a real zip file', 'utf8'));
  const badExt = writeFile(f, 'script.sh', Buffer.from('#!/bin/sh\necho hi\n', 'utf8'));
  const secretToken = ['xoxb', '123456789012', '123456789012', 'abcdefghijklmnop'].join('-');
  const leakyTxt = writeFile(f, 'notes.txt', Buffer.from(`token=${secretToken}\n`, 'utf8'));
  const leakyZip = writeFile(f, 'leaky.zip', buildZip([
    { name: 'pkg/config.json', data: JSON.stringify({ token: secretToken }), deflate: true },
  ]));
  const envZip = writeFile(f, 'has-env.zip', buildZip([
    { name: 'pkg/.env.local', data: 'FOO=bar\n', deflate: true },
  ]));
  const traversalZip = writeFile(f, 'traversal.zip', buildZip([
    { name: '../outside.txt', data: 'hi\n', deflate: false },
  ]));
  const encryptedZip = writeFile(f, 'encrypted.zip', buildZip([
    { name: 'secret.txt', data: 'hi\n', encrypted: true },
  ]));
  const sensitiveDir = path.join(f.baseDir, '.ssh');
  fs.mkdirSync(sensitiveDir, { recursive: true });
  const sshNote = path.join(sensitiveDir, 'note.md');
  fs.writeFileSync(sshNote, 'hello');

  // 非 owner 交办且未批准：禁止 --file
  const peerBlocked = await f.cli('reply-item', String(f.item.id), '附上压缩包', '--file', cleanZip);
  assert.deepEqual([peerBlocked.code, peerBlocked.output.error], [1, 'FILE_REQUIRES_OWNER_AUTH']);

  // 经 owner 批准后允许 --file
  f.withStore((store) => {
    store.setOutcome(f.item.id, 'semi', { topic: '发文档和录屏', summary: '需要发给同事' });
    store.approve(f.item.id, '可以发');
  });
  const approvedOk = await f.cli('reply-item', String(f.item.id), '附上文档和录屏', '--file', cleanMd, '--file', cleanPdf, '--file', cleanMp4);
  assert.equal(approvedOk.code, 0);
  assert.deepEqual(approvedOk.output.files, { ok: true, count: 3 });

  // owner 本人交办（self）允许 --file（含 zip 与 send-item）
  const selfItem = f.withStore((store) => store.record({
    channel: 'DFAKEDM001', messageTs: '730.2', threadTs: '730.0', conversation: 'DFAKEDM001:730.0', requester: OWNER_ID, entry: 'self',
  }).item);
  const selfZipOk = await f.cli('reply-item', String(selfItem.id), '最新 skill 包', '--file', cleanZip);
  assert.equal(selfZipOk.code, 0);
  assert.deepEqual(selfZipOk.output.files, { ok: true, count: 1 });

  const sendZipOk = await f.cli('send-item', String(selfItem.id), '--to-user', 'UFAKEPEER01', '给你最新包', '--file', cleanZip);
  assert.equal(sendZipOk.code, 0);
  assert.deepEqual(sendZipOk.output.files, { ok: true, count: 1 });

  // 白名单、文件头、敏感路径与 zip 安全校验
  assert.equal((await f.cli('reply-item', String(selfItem.id), 'x', '--file', badExt)).output.error, 'FILE_TYPE_NOT_ALLOWED');
  assert.equal((await f.cli('reply-item', String(selfItem.id), 'x', '--file', fakeZip)).output.error, 'INVALID_FILE_FORMAT');
  assert.equal((await f.cli('reply-item', String(selfItem.id), 'x', '--file', sshNote)).output.error, 'SENSITIVE_FILE_BLOCKED');
  assert.equal((await f.cli('reply-item', String(selfItem.id), 'x', '--file', envZip)).output.error, 'SENSITIVE_FILE_BLOCKED');
  assert.equal((await f.cli('reply-item', String(selfItem.id), 'x', '--file', traversalZip)).output.error, 'SENSITIVE_FILE_BLOCKED');
  assert.equal((await f.cli('reply-item', String(selfItem.id), 'x', '--file', encryptedZip)).output.error, 'ZIP_ENCRYPTED_NOT_ALLOWED');

  // 文本与 zip 内含密钥命中 SECRET_PATTERN（code 2，转交 owner）
  const txtLeak = await f.cli('reply-item', String(selfItem.id), 'x', '--file', leakyTxt);
  assert.deepEqual([txtLeak.code, txtLeak.output.error, txtLeak.output.handed_to_owner], [2, 'SECRET_PATTERN', true]);

  const selfItem2 = f.withStore((store) => store.record({
    channel: 'DFAKEDM001', messageTs: '731.2', threadTs: '731.0', conversation: 'DFAKEDM001:731.0', requester: OWNER_ID, entry: 'self',
  }).item);
  const zipLeak = await f.cli('reply-item', String(selfItem2.id), 'x', '--file', leakyZip);
  assert.deepEqual([zipLeak.code, zipLeak.output.error, zipLeak.output.entry, zipLeak.output.handed_to_owner], [2, 'SECRET_PATTERN', 'pkg/config.json', true]);
});
