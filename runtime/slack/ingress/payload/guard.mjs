// 助理的规则自己改、自己装，但受保护的部分只由 Owner 改（Owner 2026-11-18）。
//
// 受保护的对象：Multica 里的 skill、智能体指令和定时任务描述，源文件都在 consigliere runtime 仓库。
// - skill 和智能体指令里，受保护的部分用 GUARD_OPEN / GUARD_CLOSE 圈起来；定时任务的描述整份都受保护。
// - 同步（sync）只认已经提交并推到仓库的版本：线上永远有仓库记录。受保护部分和 Owner 批准过的一样就直接装，
//   并告诉 Owner 改了什么；不一样就不装，发到 bot 私聊等 Owner 回"批准"，由 bridge 装上。
// - bridge 定时巡检：线上和上次同步的内容不一致，说明有人绕过了同步，存下线上那份、恢复成同步过的版本并告警。
//
// 同一台机器、同一个账号上做不到绝对禁止：这里防的是误改和被材料带偏，不是存心破坏。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { spawnCli } from './multica.mjs';
import { guardActionBlocks } from './owner-channel.mjs';

export const GUARD_OPEN = '<!-- guard: owner-only -->';
export const GUARD_CLOSE = '<!-- /guard -->';
// 兼容模板通用写法（owner-only / 只由 {{owner}} 改 渲染后，支持含空格的多词姓名）。
const GUARD_OPEN_RE = /<!--\s*guard:\s*(?:owner-only|只由\s+.+?\s+改)\s*-->/;
const KINDS = ['skill', 'agent', 'autopilot'];
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPO_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DEFAULT_REPO = 'example-owner/consigliere-instance';
const DIFF_LIMIT = 3000;

export const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
// 线上返回的内容可能多一个或少一个结尾换行；比较时只去掉结尾的空白。
export const normalize = (text) => String(text ?? '').replace(/\s+$/, '');

// 受保护的部分：定时任务描述是整份；skill 和指令是所有被圈起来的段落连在一起。标记不成对时返回 null。
export function guardedText(kind, content) {
  const text = normalize(content);
  if (kind === 'autopilot') return text;
  const blocks = [];
  let rest = text;
  for (;;) {
    const match = GUARD_OPEN_RE.exec(rest);
    const open = match ? match.index : -1;
    const openLen = match ? match[0].length : 0;
    const close = rest.indexOf(GUARD_CLOSE);
    if (open < 0 && close < 0) break;
    if (open < 0 || close < open) return null;
    const afterOpen = rest.slice(open + openLen);
    const nextMatch = GUARD_OPEN_RE.exec(afterOpen);
    const next = nextMatch ? open + openLen + nextMatch.index : -1;
    if (next >= 0 && next < close) return null;
    blocks.push(rest.slice(open + openLen, close).trim());
    rest = rest.slice(close + GUARD_CLOSE.length);
  }
  return blocks.join('\n\n---\n\n');
}

// 定时任务的文件开头是说明和配置表，第一条单独成行的 --- 之后才是描述正文。
export function sourceContent(kind, fileText) {
  if (kind !== 'autopilot') return normalize(fileText);
  const lines = String(fileText).split('\n');
  const at = lines.findIndex((line) => line.trim() === '---');
  return at < 0 ? null : normalize(lines.slice(at + 1).join('\n').replace(/^\s+/, ''));
}

// 仓库里的通用规则用 {{owner}}、{{assistant}} 占位，装到线上前换成 config.json 的 owner.name、owner.assistant.name：
// 线上的 skill 和指令里只出现主人的真名，助理不会照着占位词去称呼他（Owner 2026-12-08）。缺名字时返回 null，不装。
const PLACEHOLDER = /\{\{\s*(owner|assistant)\s*\}\}/g;
export function renderPlaceholders(content, config) {
  const names = {
    owner: typeof config?.owner?.name === 'string' ? config.owner.name.trim() : '',
    assistant: typeof config?.owner?.assistant?.name === 'string' ? config.owner.assistant.name.trim() : '',
  };
  let missing = false;
  const out = String(content).replace(PLACEHOLDER, (_, key) => names[key] || ((missing = true), _));
  return missing ? null : out;
}

// config.json 的 guard.targets：[{ name, kind, id, path }]，path 相对仓库根目录。
export function readGuardTargets(config) {
  const raw = Array.isArray(config?.guard?.targets) ? config.guard.targets : [];
  return raw.filter((t) => t && NAME.test(t.name) && KINDS.includes(t.kind) && UUID.test(t.id)
    && typeof t.path === 'string' && t.path && !path.isAbsolute(t.path) && !t.path.split('/').includes('..'));
}

// 只列出变了的行：旧的里有、新的里没有记 -，反过来记 +。足够让 Owner 看出改了什么。
export function lineDiff(before, after) {
  const count = (lines) => lines.reduce((m, l) => m.set(l, (m.get(l) || 0) + 1), new Map());
  const a = before.split('\n'), b = after.split('\n');
  const left = count(b), right = count(a);
  const out = [];
  for (const line of a) {
    if (left.get(line)) left.set(line, left.get(line) - 1);
    else if (line.trim()) out.push(`- ${line}`);
  }
  for (const line of b) {
    if (right.get(line)) right.set(line, right.get(line) - 1);
    else if (line.trim()) out.push(`+ ${line}`);
  }
  const text = out.join('\n');
  return text.length > DIFF_LIMIT ? `${text.slice(0, DIFF_LIMIT)}\n…（太长，余下的看 commit）` : text;
}

function runGit(dir, args) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 60000 });
  return { code: r.status, stdout: (r.stdout || '').trim() };
}

function parseJson(stdout) {
  const start = String(stdout).indexOf('{');
  if (start < 0) return null;
  try { return JSON.parse(stdout.slice(start)); } catch { return null; }
}

const LIVE_FIELD = { skill: 'content', agent: 'instructions', autopilot: 'description' };

export function createGuard({ baseDir, config, settings, runCli = spawnCli, git = runGit, owner = null, now = () => Date.now() }) {
  const STATE_FILE = path.join(baseDir, 'guard.json');
  const targets = readGuardTargets(config);
  const find = (name) => targets.find((t) => t.name === name) || null;
  const inflightDecide = new Set();

  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      return { targets: parsed.targets || {}, pending: parsed.pending || {}, closed: parsed.closed || {} };
    } catch {
      return { targets: {}, pending: {}, closed: {} };
    }
  }
  // 处理过或被替代的申请通知：Owner 再在下面回复时告诉他，不当成新的事。只留最近的一些。
  function close(state, request, reason) {
    if (!request?.noticeTs) return;
    state.closed[request.noticeTs] = reason;
    const keys = Object.keys(state.closed);
    for (const key of keys.slice(0, Math.max(0, keys.length - 200))) delete state.closed[key];
  }
  function save(state) {
    const tmp = `${STATE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, STATE_FILE);
  }

  async function multica(args, input) {
    if (!settings) throw Object.assign(new Error('MULTICA_UNCONFIGURED'), { code: 'MULTICA_UNCONFIGURED' });
    const r = await runCli(settings.cli, ['--profile', settings.profile, '--workspace-id', settings.workspaceId, ...args], input);
    const body = r.code === 0 ? parseJson(r.stdout || '') : null;
    if (!body) throw Object.assign(new Error('MULTICA_FAILED'), { code: r.timedOut ? 'MULTICA_TIMEOUT' : 'MULTICA_FAILED' });
    return body;
  }

  async function live(target) {
    const args = target.kind === 'skill' ? ['skill', 'get', target.id, '--with-content', '--output', 'json']
      : [target.kind, 'get', target.id, '--output', 'json'];
    const body = await multica(args);
    // autopilot get 把对象包在 autopilot 字段里，skill get 和 agent get 直接返回对象。
    const value = (target.kind === 'autopilot' ? body.autopilot : body)?.[LIVE_FIELD[target.kind]];
    if (typeof value !== 'string') throw Object.assign(new Error('MULTICA_BAD_OUTPUT'), { code: 'MULTICA_BAD_OUTPUT' });
    return normalize(value);
  }

  // 装上并读回核对；读回的和要装的不一样算没装成。
  async function apply(target, content) {
    if (target.kind === 'skill') {
      const tmp = path.join(baseDir, `.guard-${target.name}-${process.pid}.md`);
      fs.writeFileSync(tmp, `${content}\n`, { mode: 0o600 });
      try {
        await multica(['skill', 'update', target.id, '--content-file', tmp, '--output', 'json']);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    } else {
      const flag = target.kind === 'agent' ? '--instructions' : '--description';
      await multica([target.kind, 'update', target.id, flag, content, '--output', 'json']);
    }
    if ((await live(target)) !== content) throw Object.assign(new Error('APPLY_NOT_VERIFIED'), { code: 'APPLY_NOT_VERIFIED' });
  }

  const repoSlug = (typeof config?.guard?.repo === 'string' && REPO_SLUG.test(config.guard.repo.trim()))
    ? config.guard.repo.trim()
    : DEFAULT_REPO;
  const repoRe = new RegExp(`github\\.com[:/]${repoSlug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\.git)?$`);

  // 仓库那份能不能用：是配置仓库的检出、这个文件没有未提交的改动、当前提交已经推到远端。
  function repoCheck(target, checkout) {
    if (!checkout || !fs.existsSync(path.join(checkout, target.path))) return { error: 'SOURCE_NOT_FOUND' };
    const origin = git(checkout, ['remote', 'get-url', 'origin']);
    if (origin.code !== 0 || !repoRe.test(origin.stdout)) return { error: 'WRONG_REPO' };
    const dirty = git(checkout, ['status', '--porcelain', '--', target.path]);
    if (dirty.code !== 0 || dirty.stdout) return { error: 'NOT_COMMITTED' };
    const fetched = git(checkout, ['fetch', '-q', 'origin']);
    if (fetched.code !== 0) return { error: 'FETCH_FAILED' };
    const upstream = git(checkout, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    if (upstream.code === 0 && upstream.stdout && !upstream.stdout.startsWith('origin/')) return { error: 'WRONG_UPSTREAM' };
    const ahead = git(checkout, ['rev-list', '--count', '@{u}..HEAD']);
    if (ahead.code !== 0 || ahead.stdout !== '0') return { error: 'NOT_PUSHED' };
    const commit = git(checkout, ['log', '-1', '--format=%H', '--', target.path]).stdout || null;
    const shown = git(checkout, ['show', `HEAD:${target.path}`]);
    if (shown.code !== 0 || !shown.stdout) return { error: 'SOURCE_UNREADABLE' };
    const raw = sourceContent(target.kind, shown.stdout);
    if (raw == null) return { error: 'SOURCE_UNREADABLE' };
    const content = renderPlaceholders(raw, config);
    if (content == null) return { error: 'OWNER_NOT_CONFIGURED' };
    return { commit, content };
  }

  const commitLink = (commit) => (commit ? `https://github.com/${repoSlug}/commit/${commit}` : null);
  const label = (target) => ({ skill: 'skill', agent: '智能体指令', autopilot: '定时任务' }[target.kind] + ` ${target.name}`);
  async function tell(text, opts) {
    if (!owner?.enabled()) return { sent: false, reason: 'off' };
    return owner.tell(text, opts);
  }

  // Owner 在仓库里装好、确认过的版本作为起点（安装时由 Owner 批准后运行，助理不运行）。线上必须已经和仓库一致。
  async function adopt(name, checkout) {
    const target = find(name);
    if (!target) return { ok: false, error: 'UNKNOWN_TARGET' };
    const src = repoCheck(target, checkout);
    if (src.error) return { ok: false, error: src.error };
    const guard = guardedText(target.kind, src.content);
    if (guard == null) return { ok: false, error: 'GUARD_MARKERS_BROKEN' };
    if ((await live(target)) !== src.content) return { ok: false, error: 'LIVE_DIFFERS' };
    const state = load();
    state.targets[name] = { approvedGuard: guard, synced: { content: src.content, commit: src.commit, at: now() } };
    save(state);
    return { ok: true, target: name, commit: src.commit, guarded: Boolean(guard) };
  }

  async function sync(name, checkout, reason) {
    const target = find(name);
    if (!target) return { ok: false, error: 'UNKNOWN_TARGET' };
    if (!reason || !reason.trim()) return { ok: false, error: 'REASON_REQUIRED' };
    const state = load();
    const record = state.targets[name];
    if (!record) return { ok: false, error: 'NOT_ADOPTED' };
    const src = repoCheck(target, checkout);
    if (src.error) return { ok: false, error: src.error };
    const guard = guardedText(target.kind, src.content);
    if (guard == null) return { ok: false, error: 'GUARD_MARKERS_BROKEN' };
    if (src.content === record.synced.content) return { ok: true, result: 'no_change', target: name };

    if (guard === record.approvedGuard) {
      const before = record.synced.content;
      await apply(target, src.content);
      const fresh = load();
      if (fresh.targets[name]) fresh.targets[name].synced = { content: src.content, commit: src.commit, at: now() };
      save(fresh);
      if (config?.guard?.notifyUnprotected === false) {
        return { ok: true, result: 'applied', target: name, commit: src.commit, told: 'quiet' };
      }
      const link = commitLink(src.commit);
      const headText = [
        `**🛠 助理改了自己的规则｜${label(target)}**`,
        `**为什么**：${reason.trim()}${link ? ` · [commit](${link})` : ''}`,
        '不对就在这条 thread 里说一声，助理会改回去（diff 见 thread）。',
      ].join('\n');
      const diffText = [
        `**改动 diff｜${label(target)}**`, '',
        '```', lineDiff(before, src.content) || '（只有空白变化）', '```',
        ...(link ? [`[commit](${link})`] : []),
      ].join('\n');
      const told = await tell(headText, { detail: diffText });
      return { ok: true, result: 'applied', target: name, commit: src.commit, told: told.sent ? 'sent' : told.reason };
    }

    // 受保护的部分变了：不装，等 Owner 批准。同一个对象只留最新的一份申请。
    const requestId = crypto.randomBytes(4).toString('hex');
    const link = commitLink(src.commit);
    const headText = [
      `**🔐 等你批准｜改 ${label(target)} 的受保护部分**`,
      `**为什么**：${reason.trim()}${link ? ` · [commit](${link})` : ''}`,
      '可点击下方按钮，或在 thread 回复"批准"生效、"拒绝"作废（改动 diff 见 thread）。',
    ].join('\n');
    const diffText = [
      `**改动 diff｜${label(target)}**`, '',
      '```', lineDiff(record.approvedGuard, guard) || '（只有空白变化）', '```',
      ...(link ? [`[commit](${link})`] : []),
    ].join('\n');
    const sent = await tell(headText, { blocks: guardActionBlocks(requestId, headText), detail: diffText });
    const fresh = load();
    for (const [id, p] of Object.entries(fresh.pending)) {
      if (p.target !== name) continue;
      close(fresh, p, 'replaced');
      delete fresh.pending[id];
    }
    fresh.pending[requestId] = {
      target: name, content: src.content, guard, commit: src.commit, reason: reason.trim(), at: now(),
      noticeTs: sent.sent ? sent.ts : null, noticeChannel: sent.sent ? (sent.channel || null) : null,
    };
    save(fresh);
    return { ok: false, error: 'PENDING_APPROVAL', request: requestId, target: name, notice: sent.sent ? 'sent' : sent.reason };
  }

  // bot 私聊里这条消息是不是某份申请的通知：还在等的返回 { id, target }，处理过的返回 { closed }。
  function noticeOf(ts) {
    if (!ts) return null;
    const state = load();
    const entry = Object.entries(state.pending).find(([, p]) => p.noticeTs && p.noticeTs === ts);
    if (entry) return { id: entry[0], target: entry[1].target };
    return state.closed[ts] ? { closed: state.closed[ts] } : null;
  }

  // 按申请 ID 查待批准项（供按钮回调使用）。
  function requestOf(requestId) {
    if (!requestId) return null;
    const state = load();
    const req = state.pending[requestId];
    return req ? { id: requestId, ...req } : null;
  }

  // Owner 在申请下面回复或点击按钮。只由 bridge 调用：它认得出操作来自 Owner 本人。
  async function decide(requestId, approved) {
    if (inflightDecide.has(requestId)) return { ok: false, error: 'ALREADY_INFLIGHT' };
    const request = load().pending[requestId];
    if (!request) return { ok: false, error: 'NO_SUCH_REQUEST' };
    const target = find(request.target);
    if (!target) return { ok: false, error: 'UNKNOWN_TARGET' };
    inflightDecide.add(requestId);
    try {
      // 先装，装成了再重读最新状态后写入，避免并发点击多个审批按钮互相覆盖 guard.json。
      if (approved) {
        await apply(target, request.content);
      }
      const fresh = load();
      if (approved) {
        fresh.targets[request.target] = { approvedGuard: request.guard, synced: { content: request.content, commit: request.commit, at: now() } };
      }
      delete fresh.pending[requestId];
      close(fresh, request, approved ? 'approved' : 'rejected');
      save(fresh);
    } finally {
      inflightDecide.delete(requestId);
    }
    if (owner?.updateMessage && request.noticeTs) {
      const ch = request.noticeChannel || (owner.channel ? await owner.channel().catch(() => null) : null);
      if (ch) {
        const link = commitLink(request.commit);
        const statusHead = approved ? `**✅ 已批准｜改 ${label(target)} 的受保护部分**` : `**⚪ 已拒绝｜改 ${label(target)} 的受保护部分**`;
        const summary = [statusHead, `**为什么**：${request.reason}${link ? ` · [commit](${link})` : ''}`].join('\n');
        await owner.updateMessage(ch, request.noticeTs, summary).catch(() => null);
      }
    }
    return { ok: true, result: approved ? 'approved' : 'rejected', target: request.target, noticeTs: request.noticeTs || null };
  }

  // 巡检：线上和上次同步的不一致，就存下线上那份、恢复成同步过的版本。返回每个对象的结果。
  async function check() {
    const state = load();
    const results = [];
    for (const target of targets) {
      const record = state.targets[target.name];
      if (!record) continue;
      let current;
      try {
        current = await live(target);
      } catch (err) {
        results.push({ target: target.name, result: 'unreadable', error: err.code || 'MULTICA_FAILED' });
        continue;
      }
      if (current === record.synced.content) continue;
      const dir = path.join(baseDir, 'guard-drift');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const saved = path.join(dir, `${target.name}-${now()}.md`);
      fs.writeFileSync(saved, `${current}\n`, { mode: 0o600 });
      const guardTouched = guardedText(target.kind, current) !== record.approvedGuard;
      try {
        await apply(target, record.synced.content);
        results.push({ target: target.name, result: 'restored', guardTouched, saved, label: label(target), commit: record.synced.commit });
      } catch (err) {
        results.push({ target: target.name, result: 'restore_failed', guardTouched, saved, label: label(target), error: err.code || 'MULTICA_FAILED' });
      }
    }
    return results;
  }

  return { targets, adopt, sync, decide, check, noticeOf, requestOf, live, label: (name) => (find(name) ? label(find(name)) : name) };
}
