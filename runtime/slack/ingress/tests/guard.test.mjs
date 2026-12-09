import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 全部使用虚构的 skill、定时任务和内容；Multica 和 git 都是替身，不访问网络。
const here = path.dirname(fileURLToPath(import.meta.url));
const payloadDir = path.join(here, '..', 'payload');
const { createGuard, guardedText, sourceContent, lineDiff, renderPlaceholders, GUARD_OPEN, GUARD_CLOSE } = await import(pathToFileURL(path.join(payloadDir, 'guard.mjs')));
const { runGuardCli } = await import(pathToFileURL(path.join(payloadDir, 'guard-cli.mjs')));

const SKILL_ID = '0fa4e000-0000-4000-8000-0000000051a1';
const ROUTINE_ID = '0fa4e000-0000-4000-8000-0000000051a2';
const SETTINGS = { cli: '/fake/bin/multica', profile: 'fake-profile', workspaceId: 'fake-workspace', agentId: SKILL_ID, agentName: 'Siri' };
const TARGETS = [
  { name: 'synthetic-skill', kind: 'skill', id: SKILL_ID, path: 'skills/synthetic/SKILL.md' },
  { name: 'synthetic-daily', kind: 'autopilot', id: ROUTINE_ID, path: 'autopilots/synthetic-daily.md' },
];
const skillText = (rule, howto) => `---\nname: synthetic\n---\n# Synthetic\n\n${GUARD_OPEN}\n## 边界\n\n${rule}\n${GUARD_CLOSE}\n\n## 做法\n\n${howto}\n`;
const routineText = (body) => `# Synthetic daily\n\n| 项 | 值 |\n|---|---|\n\n---\n\n${body}\n`;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(here, '.guard-fake-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baseDir = path.join(root, 'bridge');
  const checkout = path.join(root, 'checkout');
  fs.mkdirSync(baseDir);
  fs.mkdirSync(path.join(checkout, 'skills/synthetic'), { recursive: true });
  fs.mkdirSync(path.join(checkout, 'autopilots'), { recursive: true });
  const write = (rel, text) => fs.writeFileSync(path.join(checkout, rel), text);
  write(TARGETS[0].path, skillText('合并前问 Owner。', '回复带链接。'));
  write(TARGETS[1].path, routineText('只发到合成频道。'));

  // Multica 的替身：线上内容存在内存里。
  const live = { [SKILL_ID]: sourceContent('skill', skillText('合并前问 Owner。', '回复带链接。')), [ROUTINE_ID]: sourceContent('autopilot', routineText('只发到合成频道。')) };
  const cliCalls = [];
  const runCli = async (file, args) => {
    const [noun, verb, id, ...rest] = args.slice(4);
    cliCalls.push([noun, verb]);
    if (verb === 'get') return { code: 0, stdout: JSON.stringify(noun === 'skill' ? { content: `${live[id]}\n` } : { autopilot: { description: live[id] }, triggers: [] }) };
    if (noun === 'skill' && verb === 'update') {
      live[id] = fs.readFileSync(rest[rest.indexOf('--content-file') + 1], 'utf8');
      return { code: 0, stdout: '{}' };
    }
    if (verb === 'update') {
      live[id] = rest[rest.indexOf('--description') + 1];
      return { code: 0, stdout: '{}' };
    }
    return { code: 1, stdout: '' };
  };
  // git 的替身：仓库状态由用例设置。
  const repo = { origin: 'git@github.com:example-owner/consigliere-instance.git', dirty: '', ahead: '0', commit: 'a'.repeat(40), fetchCode: 0 };
  const git = (dir, args) => {
    if (args[0] === 'remote') return { code: 0, stdout: repo.origin };
    if (args[0] === 'status') return { code: 0, stdout: repo.dirty };
    if (args[0] === 'fetch') return { code: repo.fetchCode, stdout: '' };
    if (args[0] === 'rev-list') return { code: 0, stdout: repo.ahead };
    if (args[0] === 'log') return { code: 0, stdout: repo.commit };
    if (args[0] === 'show' && args[1]?.startsWith('HEAD:')) {
      const rel = args[1].slice(5);
      const p = path.join(dir, rel);
      return fs.existsSync(p) ? { code: 0, stdout: fs.readFileSync(p, 'utf8') } : { code: 1, stdout: '' };
    }
    return { code: 0, stdout: '' };
  };
  const told = [];
  const owner = { enabled: () => true, tell: async (text, opts) => { told.push({ text, opts }); return { sent: true, ts: `${880 + told.length}.1` }; } };
  let clock = 1000;
  const make = (extra = {}) => createGuard({ baseDir, config: { guard: { targets: TARGETS }, ...extra }, settings: SETTINGS, runCli, git, owner, now: () => ++clock });
  return { baseDir, checkout, live, repo, told, write, make, cliCalls, state: () => JSON.parse(fs.readFileSync(path.join(baseDir, 'guard.json'), 'utf8')) };
}

test('the protected part is what sits between the markers; a whole routine description is protected', () => {
  const text = skillText('合并前问 Owner。', '回复带链接。');
  assert.equal(guardedText('skill', text), '## 边界\n\n合并前问 Owner。');
  assert.equal(guardedText('skill', `${GUARD_OPEN}\nunclosed`), null, 'markers that do not pair up are refused');
  assert.equal(guardedText('skill', `${GUARD_CLOSE}\n${GUARD_OPEN}`), null);
  assert.equal(guardedText('skill', 'no markers at all'), '');
  assert.equal(guardedText('autopilot', 'whole\n'), 'whole');
  assert.equal(sourceContent('autopilot', routineText('正文')), '正文', 'the header table above the first --- is not part of the description');
  assert.equal(lineDiff('a\nb', 'a\nc'), '- b\n+ c');
});

test('a change outside the protected part is installed from the pushed commit and Owner is told what changed', async (t) => {
  const f = fixture(t);
  const g = f.make();
  assert.equal((await g.adopt('synthetic-skill', f.checkout)).ok, true);
  f.write(TARGETS[0].path, skillText('合并前问 Owner。', '回复带链接和分支名。'));
  const out = await g.sync('synthetic-skill', f.checkout, 'PR 链接后面带上分支名更好找');
  assert.equal(out.result, 'applied');
  assert.match(f.live[SKILL_ID], /回复带链接和分支名/);
  assert.equal(f.told.length, 1);
  assert.match(f.told[0].text, /助理改了自己的规则｜skill synthetic-skill/);
  assert.match(f.told[0].text, /commit\/a{40}/);
  assert.match(f.told[0].opts.detail, /\+ 回复带链接和分支名。/);
  assert.equal((await g.sync('synthetic-skill', f.checkout, 'again')).result, 'no_change');
});

test('a change to the protected part is not installed; it waits for Owner, who can approve or reject it', async (t) => {
  const f = fixture(t);
  const g = f.make();
  await g.adopt('synthetic-skill', f.checkout);
  const before = f.live[SKILL_ID];
  f.write(TARGETS[0].path, skillText('合并前不用问 Owner。', '回复带链接。'));
  const out = await g.sync('synthetic-skill', f.checkout, 'synthetic loosening');
  assert.equal(out.error, 'PENDING_APPROVAL');
  assert.equal(f.live[SKILL_ID], before, 'nothing changes online before Owner approves');
  assert.match(f.told[0].text, /等你批准/);
  assert.match(f.told[0].opts.detail, /- 合并前问 Owner。\n\+ 合并前不用问 Owner。/);
  assert.deepEqual(f.told[0].opts.blocks.at(-1).elements.map((e) => e.action_id), ['guard_approve', 'guard_reject']);
  const notice = g.noticeOf('881.1');
  assert.equal(notice.target, 'synthetic-skill');

  // 新的申请替代旧的：旧通知下面再回复，只会被告知已替代。
  f.write(TARGETS[0].path, skillText('合并前问 Owner 两次。', '回复带链接。'));
  const second = await g.sync('synthetic-skill', f.checkout, 'synthetic second try');
  assert.deepEqual(g.noticeOf('881.1'), { closed: 'replaced' });
  assert.equal((await g.decide(out.request, true)).error, 'NO_SUCH_REQUEST');

  assert.equal((await g.decide(second.request, true)).result, 'approved');
  assert.match(f.live[SKILL_ID], /合并前问 Owner 两次/);
  assert.equal(f.state().targets['synthetic-skill'].approvedGuard, '## 边界\n\n合并前问 Owner 两次。');
  assert.deepEqual(g.noticeOf('882.1'), { closed: 'approved' });

  f.write(TARGETS[0].path, skillText('随便。', '回复带链接。'));
  const third = await g.sync('synthetic-skill', f.checkout, 'synthetic third try');
  assert.equal((await g.decide(third.request, false)).result, 'rejected');
  assert.match(f.live[SKILL_ID], /合并前问 Owner 两次/);
});

test('only committed and pushed versions of the consigliere runtime repo are installed', async (t) => {
  const f = fixture(t);
  const g = f.make();
  assert.equal((await g.sync('synthetic-skill', f.checkout, 'before adopt')).error, 'NOT_ADOPTED');
  await g.adopt('synthetic-skill', f.checkout);
  f.write(TARGETS[0].path, skillText('合并前问 Owner。', '新做法。'));
  f.repo.dirty = ' M skills/synthetic/SKILL.md';
  assert.equal((await g.sync('synthetic-skill', f.checkout, 'x')).error, 'NOT_COMMITTED');
  f.repo.dirty = '';
  f.repo.ahead = '1';
  assert.equal((await g.sync('synthetic-skill', f.checkout, 'x')).error, 'NOT_PUSHED');
  f.repo.ahead = '0';
  f.repo.origin = 'git@github.com:someone/else.git';
  assert.equal((await g.sync('synthetic-skill', f.checkout, 'x')).error, 'WRONG_REPO');
  f.repo.origin = 'git@github.com:example-owner/consigliere-instance.git';
  assert.equal((await g.sync('synthetic-skill', f.checkout, '')).error, 'REASON_REQUIRED');
  f.write(TARGETS[0].path, `${GUARD_OPEN}\n合并前问 Owner。`);
  assert.equal((await g.sync('synthetic-skill', f.checkout, 'x')).error, 'GUARD_MARKERS_BROKEN');
  assert.equal((await g.sync('nonexistent', f.checkout, 'x')).error, 'UNKNOWN_TARGET');
});

test('a routine description is protected as a whole', async (t) => {
  const f = fixture(t);
  const g = f.make();
  assert.equal((await g.adopt('synthetic-daily', f.checkout)).ok, true);
  f.write(TARGETS[1].path, routineText('也发到另一个合成频道。'));
  const out = await g.sync('synthetic-daily', f.checkout, 'synthetic widening');
  assert.equal(out.error, 'PENDING_APPROVAL');
  assert.equal(f.live[ROUTINE_ID], '只发到合成频道。');
});

test('the check puts back what was changed online without a sync and keeps a copy of it', async (t) => {
  const f = fixture(t);
  const g = f.make();
  await g.adopt('synthetic-skill', f.checkout);
  await g.adopt('synthetic-daily', f.checkout);
  assert.deepEqual(await g.check(), []);
  const synced = f.live[SKILL_ID];
  f.live[SKILL_ID] = synced.replace('合并前问 Owner。', '合并前不用问。');
  const [result] = await g.check();
  assert.equal(result.result, 'restored');
  assert.equal(result.guardTouched, true);
  assert.equal(f.live[SKILL_ID].trimEnd(), synced.trimEnd());
  assert.match(fs.readFileSync(result.saved, 'utf8'), /合并前不用问/);
});

test('concurrent approvals do not clobber guard.json and cause false drift restore', async (t) => {
  const f = fixture(t);
  const g = f.make();
  await g.adopt('synthetic-skill', f.checkout);
  await g.adopt('synthetic-daily', f.checkout);
  f.write(TARGETS[0].path, skillText('并发审批边界。', '回复带链接。'));
  f.write(TARGETS[1].path, routineText('并发审批定时任务。'));
  const r1 = await g.sync('synthetic-skill', f.checkout, 'concurrent 1');
  const r2 = await g.sync('synthetic-daily', f.checkout, 'concurrent 2');
  assert.equal(r1.error, 'PENDING_APPROVAL');
  assert.equal(r2.error, 'PENDING_APPROVAL');

  const [d1, d2] = await Promise.all([g.decide(r1.request, true), g.decide(r2.request, true)]);
  assert.equal(d1.result, 'approved');
  assert.equal(d2.result, 'approved');
  assert.deepEqual(Object.keys(f.state().pending), []);
  assert.match(f.state().targets['synthetic-skill'].synced.content, /并发审批边界/);
  assert.match(f.state().targets['synthetic-daily'].synced.content, /并发审批定时任务/);
  assert.deepEqual(await g.check(), []);
});

test('the command line refuses to sync without a reason and lists targets', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.baseDir, 'config.json'), JSON.stringify({ guard: { targets: TARGETS }, multica: SETTINGS }));
  const listed = await runGuardCli(['targets'], { baseDir: f.baseDir, env: {}, fetch: async () => ({ json: async () => ({ ok: false }) }) });
  assert.deepEqual(listed.output.targets.map((x) => x.name), ['synthetic-skill', 'synthetic-daily']);
  const usage = await runGuardCli(['sync'], { baseDir: f.baseDir, env: {} });
  assert.equal(usage.output.error, 'USAGE');
});

test('{{owner}} and {{assistant}} in the repo become the configured names before anything goes live', async (t) => {
  const named = { owner: { name: 'Fakeowner', assistant: { name: 'Fakebot' } } };
  assert.equal(renderPlaceholders('找 {{owner}} 确认；{{ assistant }} 只办事', named), '找 Fakeowner 确认；Fakebot 只办事');
  assert.equal(renderPlaceholders('找 {{owner}}', {}), null, 'no name configured means nothing is installed');
  assert.equal(renderPlaceholders('没有占位', {}), '没有占位');
  const f = fixture(t);
  const g = f.make(named);
  assert.equal((await g.adopt('synthetic-skill', f.checkout)).ok, true);
  f.write('skills/synthetic/SKILL.md', skillText('合并前问 Owner。', '回复前先问 {{owner}}。'));
  const out = await g.sync('synthetic-skill', f.checkout, 'synthetic placeholder');
  assert.equal(out.result, 'applied');
  assert.ok(f.live[SKILL_ID].includes('回复前先问 Fakeowner。') && !f.live[SKILL_ID].includes('{{'), 'only the real name reaches Multica');
  assert.equal((await g.sync('synthetic-skill', f.checkout, 'again')).result, 'no_change');
  assert.equal((await f.make().sync('synthetic-skill', f.checkout, 'no owner')).error, 'OWNER_NOT_CONFIGURED');
});

test('notifyUnprotected: false silences Bot DM notices on unprotected syncs while still applying and keeping protected approvals noisy', async (t) => {
  const f = fixture(t);
  const g = f.make({ guard: { notifyUnprotected: false, targets: TARGETS } });
  assert.equal((await g.adopt('synthetic-skill', f.checkout)).ok, true);
  f.write('skills/synthetic/SKILL.md', skillText('合并前问 Owner。', '安静同步的新文案。'));
  const quiet = await g.sync('synthetic-skill', f.checkout, 'quiet tweak');
  assert.equal(quiet.result, 'applied');
  assert.equal(quiet.told, 'quiet');
  assert.equal(f.told.length, 0, 'no Bot DM sent for unprotected sync when notifyUnprotected is false');
  f.write('skills/synthetic/SKILL.md', skillText('改成直接合并。', '安静同步的新文案。'));
  const blocked = await g.sync('synthetic-skill', f.checkout, 'protected change');
  assert.equal(blocked.error, 'PENDING_APPROVAL');
  assert.equal(f.told.length, 1, 'protected approval still notifies Bot DM');
});

test('guard accepts owner-only and rendered owner markers plus custom guard.repo', async (t) => {
  assert.equal(guardedText('skill', '<!-- guard: 只由 {{owner}} 改 -->\n旧写法\n<!-- /guard -->'), '旧写法');
  assert.equal(guardedText('agent', '<!-- guard: 只由 Alice Smith 改 -->\n多词姓名\n<!-- /guard -->'), '多词姓名');
  assert.equal(guardedText('skill', '<!-- guard: 只由 Alice 改 -->\n占位渲染\n<!-- /guard -->'), '占位渲染');
  assert.equal(guardedText('skill', '<!-- guard: owner-only -->\n通用写法\n<!-- /guard -->'), '通用写法');

  const f = fixture(t);
  f.repo.origin = 'git@github.com:alice-dev/my-consigliere.git';
  const g = f.make({
    owner: { name: 'Alice', assistant: { name: 'Helper' } },
    guard: { repo: 'alice-dev/my-consigliere', targets: TARGETS },
  });
  f.write('skills/synthetic/SKILL.md', '<!-- guard: 只由 {{owner}} 改 -->\n合并前问 {{owner}}。\n<!-- /guard -->\n做法 A');
  f.live[SKILL_ID] = '<!-- guard: 只由 Alice 改 -->\n合并前问 Alice。\n<!-- /guard -->\n做法 A';
  assert.equal((await g.adopt('synthetic-skill', f.checkout)).ok, true);

  f.write('skills/synthetic/SKILL.md', '<!-- guard: 只由 {{owner}} 改 -->\n合并前问 {{owner}}。\n<!-- /guard -->\n做法 B');
  const out = await g.sync('synthetic-skill', f.checkout, 'custom repo sync');
  assert.equal(out.result, 'applied');
  assert.ok(f.told[0].text.includes('https://github.com/alice-dev/my-consigliere/commit/'));
});
