// 把待处理消息交给 Multica：每个 Slack 对话一条任务，负责人是 Siri。
// bridge 以 Owner 的身份调用本机的 Multica 命令行：对话还没有任务就新建；已有就在那条任务下评论，Multica 会叫醒负责人。
// 不经过 webhook，也不经过别的智能体中转。
import { spawn } from 'node:child_process';

const CLI_TIMEOUT_MS = 30000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// config.json 的 multica 段。缺任何一项就不能投递。
export function readMulticaConfig(config) {
  const raw = config && typeof config.multica === 'object' && config.multica !== null ? config.multica : {};
  const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const settings = { cli: text(raw.cli), profile: text(raw.profile), workspaceId: text(raw.workspaceId), agentId: text(raw.agentId), agentName: text(raw.agentName) || 'Siri' };
  return settings.cli && settings.profile && settings.workspaceId && settings.agentId && UUID.test(settings.agentId) ? settings : null;
}

// 默认的执行方式：起一个子进程，正文从标准输入给。输出里只取 JSON，不记录命令行的原始输出。
export function spawnCli(file, args, input) {
  return new Promise((resolve) => {
    let stdout = '', stderr = '', done = false;
    const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const finish = (result) => { if (!done) { done = true; clearTimeout(timer); resolve(result); } };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} finish({ code: null, stdout, stderr, timedOut: true }); }, CLI_TIMEOUT_MS);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', () => finish({ code: null, stdout, stderr, spawnFailed: true }));
    child.on('close', (code) => finish({ code, stdout, stderr }));
    try { child.stdin.end(input ?? ''); } catch {}
  });
}

const fail = (code) => Object.assign(new Error(code), { code });

// 命令行有时先打一行说明再打 JSON；取第一个 { 开始的那段。运行列表是数组，取第一个 [ 开始的那段。
function parseJson(stdout, list = false) {
  const start = stdout.indexOf(list ? '[' : '{');
  if (start < 0) return null;
  try { return JSON.parse(stdout.slice(start)); } catch { return null; }
}

export function createMultica(settings, run = spawnCli) {
  const base = ['--profile', settings.profile, '--workspace-id', settings.workspaceId];
  async function call(args, input, list = false) {
    const result = await run(settings.cli, [...base, ...args], input);
    if (result.code !== 0) {
      const output = `${result.stderr || ''}\n${result.stdout || ''}`;
      if (/not found/i.test(output)) throw fail('MULTICA_NOT_FOUND');
      if (/duplicate|already exists/i.test(output)) throw fail('MULTICA_DUPLICATE');
      throw fail(result.timedOut ? 'MULTICA_TIMEOUT' : 'MULTICA_FAILED');
    }
    const body = parseJson(result.stdout || '', list);
    if (!body || (list && !Array.isArray(body))) throw fail('MULTICA_BAD_OUTPUT');
    return body;
  }
  const mention = `[@${settings.agentName}](mention://agent/${settings.agentId})`;
  return {
    mention,
    async createTask(title, description, { allowDuplicate = false } = {}) {
      const args = ['issue', 'create', '--title', title, '--assignee-id', settings.agentId, '--description-stdin', '--output', 'json'];
      if (allowDuplicate) args.push('--allow-duplicate');
      const body = await call(args, description);
      if (!body.id || !UUID.test(body.id)) throw fail('MULTICA_BAD_OUTPUT');
      return { id: body.id, identifier: body.identifier || null };
    },
    // 没有这条任务时报 MULTICA_NOT_FOUND，调用方据此新建；别的失败一律当作这次没送到。
    async getTask(id) {
      const body = await call(['issue', 'get', id, '--output', 'json']);
      return { id: body.id, status: body.status, updatedAt: Date.parse(body.updated_at) || null };
    },
    // 定时任务的运行记录，新的在前。create_issue 模式下 status 只说明任务建出来了，做没做完看那条任务的状态。
    async autopilotRuns(id) {
      const body = await call(['autopilot', 'runs', id, '--output', 'json']);
      return Array.isArray(body.runs) ? body.runs : [];
    },
    // 任务上有没有还没结束的运行（排队、已派发、在跑）。回头看据此决定要不要打扰。
    async hasActiveRun(id) {
      return (await call(['issue', 'runs', id, '--active', '--output', 'json'], undefined, true)).length > 0;
    },
    // steer：任务上有正在跑、能接新消息的运行时，把评论插进那一轮，它在下一步读到；没有这样的运行时命令行自己按普通评论发，
    // 那一轮没读到就结束的由平台转成后续运行。返回平台对负责人的处理：steered 是插进去了，queued 等是另起一轮，
    // 没有这一项是 null。blocked 是没叫到负责人：补发一条普通评论，不让这条消息丢掉。
    async comment(id, content, { steer = false } = {}) {
      const args = ['issue', 'comment', 'add', id, '--content-stdin', '--output', 'json'];
      const body = await call(steer ? [...args, '--steer-active'] : args, content);
      const outcome = Array.isArray(body.trigger_outcomes)
        ? body.trigger_outcomes.find((o) => o && o.target_type === 'agent' && o.target_id === settings.agentId) : null;
      const status = outcome && typeof outcome.status === 'string' ? outcome.status : null;
      if (steer && status === 'blocked') {
        await call(args, content);
        return { status: 'resent' };
      }
      return { status };
    },
  };
}
