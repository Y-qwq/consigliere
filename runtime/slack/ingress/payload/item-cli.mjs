// 事项命令：bot 用它记结局、记确认、派活、结掉、列出没结的事。只读写本机的账本；访问网络的是 runItemCommand 里记账之后的几步：
// 加或去掉 :eyes:、经 bot 私聊通知 Owner、改写第一条通知。resolve --quiet 一步都不做。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openItems, readLedgerConfig, readOwnerConfig, addWorkMinutes, OUTCOMES } from './items.mjs';
import { openThreadWatches, readHomeConfig, cleanPreviewText } from './home-tab.mjs';
import { runCli } from './slack-cli.mjs';

const BASE_DIR = path.dirname(fileURLToPath(import.meta.url));

const USAGE = `Usage: node item-cli.mjs <command>
  list [--open] [--status <status>] [--conversation <key>] [--session <id>]
  show <id>
  outcome <id> <${OUTCOMES.join('|')}> [--topic <short topic>] [--thread-title <thread title>] [--summary <text> | --summary-stdin] [--remind-at <ISO time>] [--confirmed <owner's words>]
  approve <id> (--note <text> | --note-stdin)
  link <id> --session <id>
  dispatch <id> --session <id> [--lookback-minutes <n>]
  lookback <id> --minutes <n>
  remind <id> --at <ISO time>
  ask <id> (--question <text> | --question-stdin) [--wait-minutes <n>]
  close <id> [--evidence <text> | --evidence-stdin] [--notify]
  resolve <id> (--evidence <text> | --evidence-stdin) [--quiet]
  stop <id> [--note <text> | --note-stdin]
  brief [--since <ISO time>]
  agenda [--include-fyi]
  watch-done <watch-id>
  watch-ignore <watch-id>
  watch-snooze <watch-id> [--minutes <n>]`;

const BOOL_FLAGS = new Set(['open', 'notify', 'quiet', 'summary-stdin', 'evidence-stdin', 'note-stdin', 'question-stdin', 'include-fyi']);

function parse(argv) {
  const positional = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    const name = arg.slice(2);
    if (BOOL_FLAGS.has(name)) { flags[name] = true; continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) flags[name] = true;
    else { flags[name] = next; i++; }
  }
  return { positional, flags };
}

const fail = (code) => Object.assign(new Error(code), { code });
const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

function readStdin(stdin) {
  if (typeof stdin === 'string') return stdin;
  if (Buffer.isBuffer(stdin)) return stdin.toString('utf8');
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function textOrStdin(flags, name, stdinFlag, stdin) {
  if (flags[name] !== undefined && flags[stdinFlag] === true) throw fail('USAGE');
  if (flags[stdinFlag] === true) return text(readStdin(stdin));
  return text(flags[name]);
}

function minutesFlag(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw fail(`${name}_INVALID`);
  return n;
}

function timeFlag(value, name) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw fail(`${name}_INVALID`);
  return ms;
}

// 时间字段给 bot 看时写成带 +08:00 的本地时间；账本里保存的仍是毫秒。
const TIME_FIELDS = ['arrived_at', 'woken_at', 'lookback_at', 'remind_at', 'approved_at', 'closed_at'];
const WATCH_TIME_FIELDS = ['created_at', 'updated_at', 'resolved_at', 'snooze_until'];
const iso = (ms) => new Date(ms + 8 * 3600000).toISOString().replace(/\.\d{3}Z$/, '+08:00');
function view(item) {
  if (!item) return item;
  const out = { ...item };
  for (const field of TIME_FIELDS) if (out[field] != null) out[field] = iso(out[field]);
  return out;
}

function viewWatch(w, ownerConfig) {
  if (!w) return w;
  let links = [];
  try {
    const parsed = w.links_json ? JSON.parse(w.links_json) : [];
    if (Array.isArray(parsed)) links = parsed;
  } catch {}
  const out = {
    id: w.id,
    channel: w.channel,
    thread_ts: w.thread_ts,
    pinned: Boolean(w.pinned),
    source: w.source,
    status: w.status,
    title: w.ai_title || w.title || null,
    summary: w.ai_summary || cleanPreviewText(w.latest_text || '', { ownerId: ownerConfig.userId, ownerName: ownerConfig.name, maxLen: 180 }) || null,
    priority: w.ai_priority || 'normal',
    reason: w.ai_reason || null,
    latest_ts: w.latest_ts,
    latest_user: w.latest_user,
    latest_is_bot: Boolean(w.latest_is_bot),
    links,
  };
  for (const field of WATCH_TIME_FIELDS) if (w[field] != null) out[field] = iso(w[field]);
  return out;
}

export function runItemCli(argv, { baseDir = BASE_DIR, now = () => Date.now(), stdin = null } = {}) {
  const { positional, flags } = parse(argv);
  const [command, id, extra] = positional;
  const config = readLedgerConfig(path.join(baseDir, 'config.json'));
  const store = openItems(path.join(baseDir, 'items.sqlite'), { now });
  const defaultRemindAt = () => addWorkMinutes(now(), config.remindAfterMinutes, config.workHours);
  // 每次改动都把同一个对话、同一批里还没结的事带回去，bot 当下就能看到还剩什么。
  const changed = (item) => {
    const open = store.stillOpen(item);
    return { ok: true, item: view(item), still_open: { conversation: open.conversation.map(view), batch: open.batch.map(view) } };
  };
  try {
    switch (command) {
      case 'list':
        return { ok: true, items: store.list({
          open: flags.open === true, status: text(flags.status), conversation: text(flags.conversation), session: text(flags.session),
        }).map(view) };
      case 'show': {
        const item = store.get(id);
        if (!item) throw fail('ITEM_NOT_FOUND');
        return changed(item);
      }
      case 'outcome': {
        // semi 等主人确认才执行，默认排工作时间提醒；manual 多在外部（GitHub/原频道）直接办完，默认不排延迟提醒，只进每日简报。
        // 显式传 --remind-at 时按指定时间排提醒。
        const remindAt = flags['remind-at']
          ? timeFlag(flags['remind-at'], 'REMIND_AT')
          : (extra === 'semi' ? defaultRemindAt() : null);
        // Owner 本人已经说了可以做（例如他 @自己 交办时点名的外部变更）：记结局的同时记下他的原话，不再去问他。
        const confirmed = text(flags.confirmed);
        if (flags.confirmed !== undefined && (!confirmed || !['semi', 'manual'].includes(extra))) throw fail('CONFIRMED_INVALID');
        const summary = textOrStdin(flags, 'summary', 'summary-stdin', stdin);
        const item = store.setOutcome(id, extra, { summary, remindAt, topic: text(flags.topic), threadTitle: text(flags['thread-title']) });
        return changed(confirmed ? store.approve(item.id, confirmed) : item);
      }
      case 'approve': {
        const note = textOrStdin(flags, 'note', 'note-stdin', stdin);
        if (!note) throw fail('NOTE_REQUIRED');
        return changed(store.approve(id, note));
      }
      case 'link':
        if (!text(flags.session)) throw fail('SESSION_REQUIRED');
        return changed(store.link(id, flags.session));
      case 'dispatch': {
        if (!text(flags.session)) throw fail('SESSION_REQUIRED');
        const at = flags['lookback-minutes'] ? now() + minutesFlag(flags['lookback-minutes'], 'LOOKBACK_MINUTES') * 60000 : null;
        return changed(store.dispatch(id, flags.session, at));
      }
      case 'lookback':
        return changed(store.setLookback(id, now() + minutesFlag(flags.minutes, 'MINUTES') * 60000));
      case 'remind':
        return changed(store.setReminder(id, timeFlag(flags.at, 'AT')));
      case 'ask': {
        // 问了请求方之后等多久：默认按提醒间隔算工作分钟，到点没回答就叫助理回头看。
        const question = textOrStdin(flags, 'question', 'question-stdin', stdin);
        if (!question) throw fail('QUESTION_REQUIRED');
        const wait = flags['wait-minutes'] ? minutesFlag(flags['wait-minutes'], 'WAIT_MINUTES') : config.remindAfterMinutes;
        return changed(store.ask(id, question, addWorkMinutes(now(), wait, config.workHours)));
      }
      case 'close':
        return changed(store.close(id, textOrStdin(flags, 'evidence', 'evidence-stdin', stdin)));
      case 'resolve': {
        // 核实了等 Owner 处理或确认的事已经在外面办完（PR 已合并、已部署）：记下事实结掉，依据必填。
        const evidence = textOrStdin(flags, 'evidence', 'evidence-stdin', stdin);
        if (!evidence) throw fail('EVIDENCE_REQUIRED');
        return changed(store.resolveVerified(id, evidence));
      }
      case 'stop':
        return changed(store.stop(id, textOrStdin(flags, 'note', 'note-stdin', stdin)));
      case 'brief': {
        // 每日简报的唤醒内容里带着 since；Owner 临时要看时不带，默认看最近 24 小时。
        const since = flags.since ? timeFlag(flags.since, 'SINCE') : now() - 24 * 3600000;
        const brief = store.brief(since, now() + 1);
        return { ok: true, since: iso(since), until: iso(now()),
          open: brief.open.map(view), auto_done: brief.autoDone.map(view), resolved: brief.resolved.map(view), fyi: brief.fyi.map(view),
          owner_replied: brief.ownerReplied, approved: brief.approved.map(view) };
      }
      case 'agenda': {
        // Chief of Staff 统一议程视图：合并轨道 1（人类账本事项）与轨道 2（全 Bot / Pin 活 thread 追踪）。
        const cfgPath = path.join(baseDir, 'config.json');
        const ownerCfg = readOwnerConfig(cfgPath);
        const openItemsList = store.list({ open: true });
        const approval = openItemsList.filter((i) => i.status === 'awaiting_approval').map(view);
        const manual = openItemsList.filter((i) => i.status === 'awaiting_owner').map(view);
        const inProgress = openItemsList.filter((i) => !['awaiting_approval', 'awaiting_owner'].includes(i.status)).map(view);
        const wStore = openThreadWatches(path.join(baseDir, 'items.sqlite'), { now });
        try {
          const allWatches = ownerCfg.userId ? wStore.listForUser(ownerCfg.userId) : [];
          const needsReply = allWatches.filter((w) => w.status === 'needs_reply').map((w) => viewWatch(w, ownerCfg));
          const waitingOrSnoozed = allWatches.filter((w) => w.status === 'waiting' || w.status === 'snoozed').map((w) => viewWatch(w, ownerCfg));
          const fyiRecent = flags['include-fyi'] === true
            ? allWatches.filter((w) => w.status === 'fyi').map((w) => viewWatch(w, ownerCfg))
            : [];
          return {
            ok: true,
            generated_at: iso(now()),
            counts: {
              total_action_needed: approval.length + manual.length + needsReply.length,
              approval: approval.length,
              manual: manual.length,
              bot_or_pin: needsReply.length,
              in_progress: inProgress.length,
              waiting_or_snoozed: waitingOrSnoozed.length,
            },
            owner_actions: [...approval, ...manual],
            bot_and_pin_watches: needsReply,
            in_progress: inProgress,
            waiting_or_snoozed: waitingOrSnoozed,
            ...(flags['include-fyi'] === true ? { fyi_recent: fyiRecent } : {}),
          };
        } finally {
          wStore.closeDb();
        }
      }
      case 'watch-done':
      case 'watch-ignore':
      case 'watch-snooze': {
        if (!id) throw fail('USAGE');
        const cfgPath = path.join(baseDir, 'config.json');
        const ownerCfg = readOwnerConfig(cfgPath);
        const homeCfg = readHomeConfig(cfgPath);
        const wStore = openThreadWatches(path.join(baseDir, 'items.sqlite'), { now });
        try {
          const existing = wStore.get(id);
          if (!existing || (ownerCfg.userId && existing.user_id !== ownerCfg.userId)) throw fail('WATCH_NOT_FOUND');
          let updated = null;
          if (command === 'watch-done') updated = wStore.resolve(existing.id);
          else if (command === 'watch-ignore') updated = wStore.archive(existing.id);
          else {
            const mins = flags.minutes ? minutesFlag(flags.minutes, 'MINUTES') : homeCfg.snoozeMinutes;
            updated = wStore.snooze(existing.id, now() + mins * 60000);
          }
          return { ok: true, watch: viewWatch(updated, ownerCfg) };
        } finally {
          wStore.closeDb();
        }
      }
      default:
        throw fail('USAGE');
    }
  } finally {
    store.closeDb();
  }
}

// 记账之后对外的两步由命令自己做，不靠 bot 记得；做不成只在输出里写明，不影响记账。
// - 记成自动档：在原消息上加 :eyes:，表示助理接手在办。输出 eyes。
// - 结掉、叫停、核实后结掉（resolve），或对已加过 :eyes: 的事项记成知会（outcome fyi）：去掉助理加过的 :eyes:（自动档加的和 bridge 交接时 bot 加的），Owner 自己加的不动。输出 eyes：
//   removed 已去掉；none 助理没加过；failed 没去掉。
// - 需要 Owner：记成半自动或手动（他没有已经确认），或结掉一件助理自动办的、他确认后执行的事，经 bot 私聊告诉他。输出 notice：
//   sent 已发出；off bot 通道没开；not_needed 不用发；failed 没发出去。
function noticeKind(command, outcome, flags, item) {
  if (command === 'outcome' && outcome === 'semi' && flags.confirmed === undefined) return 'approval';
  if (command === 'outcome' && outcome === 'manual' && flags.confirmed === undefined) return 'owner';
  // 结掉：显式加了 --notify 的（如先在原 thread 回复后异步新开 PR 等主人合入），即使 bot 已在原 thread 回过也通知主人。
  // 未加 --notify 时，bot 已在原 thread（或私发给他）回过的不再私聊，只进每日简报（Owner 2026-11-19）；
  // 回复用的是他的账号、或者没有回复的：他确认后执行的或自动办完的，告诉他。
  if (command === 'close' && item
    && (flags.notify === true || (item.reply_as !== 'bot' && (item.approved_at != null || item.outcome === 'auto')))) return 'done';
  return null;
}

export async function runItemCommand(argv, options = {}) {
  const { positional, flags } = parse(argv);
  const [command, id, outcome] = positional;
  const result = runItemCli(argv, options);
  const quiet = command === 'resolve' && flags.quiet !== undefined;
  let out = result;
  if (command === 'outcome' && outcome === 'auto' && result.ok) {
    let eyes = 'failed';
    try {
      const { output } = await runCli(['eyes-item', id], options);
      if (output.ok) eyes = output.not_needed ? 'not_needed' : output.added ? 'added' : 'already_there';
    } catch {}
    out = { ...out, eyes };
  }
  const removeEyes = command === 'close'
    || command === 'stop'
    || (command === 'resolve' && !quiet)
    || (command === 'outcome' && outcome === 'fyi' && Boolean(result.item?.eyes_by));
  if (removeEyes && result.item) {
    let eyes = 'failed';
    try {
      const { output } = await runCli(['uneyes-item', id], options);
      if (output.ok) eyes = output.removed ? 'removed' : 'none';
    } catch {}
    out = { ...out, eyes };
  }
  const kind = noticeKind(command, outcome, flags, result.item);
  let noticeTs = null;
  if (kind) {
    let notice = 'failed';
    try {
      const notifyArgs = ['notify-item', id, '--kind', kind, ...(command === 'close' && flags.notify === true ? ['--mention'] : [])];
      const { output } = await runCli(notifyArgs, options);
      notice = output.notice || 'failed';
      noticeTs = output.ts ?? null;
    } catch {}
    out = { ...out, notice };
  }
  // resolve 不私聊 Owner（结果在外面，进每日简报）；加 --quiet 时只写账本，去 eyes、改第一条通知都不做，也不补（见 LEDGER.md）。
  // 状态变了：把这件事的第一条通知改成现在的状态（Owner 2026-11-17）。刚发出的通知就是现在的样子，不改。输出 head：
  //   updated 已改；not_needed 没有要改的；off bot 通道没开；failed 没改成，不影响记账。
  if ((['outcome', 'approve', 'ask', 'close', 'stop'].includes(command) || (command === 'resolve' && !quiet)) && result.item) {
    let head = 'failed';
    try {
      const { output } = await runCli(['mark-item', id, ...(noticeTs ? ['--skip-ts', noticeTs] : [])], options);
      head = output.head || 'failed';
    } catch {}
    out = { ...out, head };
  }
  return out;
}

if (process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1])) {
  try {
    console.log(JSON.stringify(await runItemCommand(process.argv.slice(2))));
  } catch (err) {
    if (err.code === 'USAGE') console.error(USAGE);
    console.log(JSON.stringify({ ok: false, error: err.code || 'ITEM_CLI_FAILED' }));
    process.exitCode = 1;
  }
}
