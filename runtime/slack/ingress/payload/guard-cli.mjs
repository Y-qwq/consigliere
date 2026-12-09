// 助理改自己规则的唯一入口：把 consigliere runtime 仓库里已经提交、推送的 skill、智能体指令或定时任务描述装到 Multica。
// 受保护的部分没变就直接装并告诉 Owner；变了就不装，等 Owner 在 bot 私聊里批准（见 guard.mjs）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readMulticaConfig, spawnCli } from './multica.mjs';
import { openItems, readLedgerConfig, readOwnerConfig } from './items.mjs';
import { createOwnerChannel, OWNER_CHANNEL } from './owner-channel.mjs';
import { createGuard } from './guard.mjs';

const BASE_DIR = path.dirname(fileURLToPath(import.meta.url));

const USAGE = `Usage: node guard-cli.mjs <command>
  targets                                         list what can be synced
  sync <name> --checkout <consigliere runtime checkout> --reason <why>
                                                  install the committed, pushed version; protected parts wait for the owner
  adopt <name> --checkout <consigliere runtime checkout> take the current version as approved (owner's install only)
  check                                           compare what is live with what was synced`;

function flag(argv, name) {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 && argv[at + 1] !== undefined && !argv[at + 1].startsWith('--') ? argv[at + 1] : null;
}

export async function runGuardCli(argv, { baseDir = BASE_DIR, env = process.env, fetch = globalThis.fetch, runCli = spawnCli, git, now = () => Date.now() } = {}) {
  const CONFIG_FILE = path.join(baseDir, 'config.json');
  let config = {}, secrets = {};
  try { config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch {}
  try { secrets = JSON.parse(fs.readFileSync(path.join(baseDir, 'secrets.json'), 'utf8')); } catch {}
  let store = null;
  try { store = openItems(path.join(baseDir, 'items.sqlite'), { now }); } catch {}
  const ownerConfig = readOwnerConfig(CONFIG_FILE);
  const owner = createOwnerChannel({
    fetch, botToken: env.SLACK_BOT_TOKEN || secrets.SLACK_BOT_TOKEN, userToken: env.SLACK_USER_TOKEN || secrets.SLACK_USER_TOKEN,
    ownerId: ownerConfig.userId, ownerName: ownerConfig.name, assistantName: ownerConfig.assistantName, getStore: () => store, isEnabled: () => readLedgerConfig(CONFIG_FILE).ownerChannel === OWNER_CHANNEL,
  });
  const guard = createGuard({ baseDir, config, settings: readMulticaConfig(config), runCli, ...(git ? { git } : {}), owner, now });
  const [action, name] = argv;
  try {
    if (action === 'targets') return { code: 0, output: { ok: true, targets: guard.targets.map(({ name: n, kind, path: p }) => ({ name: n, kind, path: p })) } };
    if (action === 'sync' && name) {
      const out = await guard.sync(name, flag(argv, 'checkout'), flag(argv, 'reason'));
      return { code: out.ok ? 0 : out.error === 'PENDING_APPROVAL' ? 3 : 1, output: out };
    }
    if (action === 'adopt' && name) {
      const out = await guard.adopt(name, flag(argv, 'checkout'));
      return { code: out.ok ? 0 : 1, output: out };
    }
    if (action === 'check') {
      const results = await guard.check();
      const failed = results.some((r) => ['unreadable', 'restore_failed'].includes(r.result));
      return { code: failed ? 1 : 0, output: { ok: !failed, results: results.map(({ saved, ...r }) => r) } };
    }
    return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
  } catch (err) {
    // 不打印异常内容，避免把命令行的原始输出带出来。
    return { code: 1, output: { ok: false, error: err.code || 'GUARD_FAILED' } };
  } finally {
    store?.closeDb();
  }
}

if (process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1])) {
  const result = await runGuardCli(process.argv.slice(2));
  if (result.usage) console.error(USAGE);
  console.log(JSON.stringify(result.output));
  process.exitCode = result.code;
}
