import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath, pathToFileURL } from 'url';
import { openItems, readLedgerConfig, readOwnerConfig, addWorkMinutes } from './items.mjs';
import { createOwnerChannel, findSecret, sendSlackDraft, buildPlanBlock, buildContainerBlocks, buildLinkButtonsBlock, buildTableBlock, buildContextBlock, buildRichTextBlock, OWNER_CHANNEL, MARKDOWN_LIMIT, TOP_LEVEL_INLINE_LIMIT, TOP_LEVEL_INLINE_MAX_LINES, isLongForTopLevel } from './owner-channel.mjs';

const BASE_DIR = path.dirname(fileURLToPath(import.meta.url));

const USAGE = `Usage: node slack-cli.mjs <command>
  reply-item <item-id> [text...] [--body-stdin | --body-file <path>] [--image <path>]... [--file <path>]... [--rich-text] [--plan-file <json>] [--table-file <json>] [--container-file <json>] [--buttons-file <json>] [--context <text>] [--as-owner | --to-owner [--summary <short summary>]]
                                     reply in the thread of a ledger item; images/files go in the same message; --file is allowlisted and restricted to owner-initiated (self) or approved items; --rich-text / --plan-file / --table-file / --container-file / --buttons-file / --context embed native Slack Block Kit blocks (bot replies only).
                                     channels: by the bot when ledger.channelIdentity is "bot"; DMs: as the owner, signed.
                                     --body-stdin / --body-file: read Markdown body safely without shell quoting/backtick expansion
                                     --as-owner: as the owner this once, only when the owner said so
                                     --to-owner: not in the thread; the bot sends it to the owner in the bot's DM, when the owner asked for it privately;
                                                 bodies over 300 chars or 5 lines require --summary (posts summary at top level and full content in thread)
  send-item <item-id> (--to-user <U…> | --to-channel <C…|G…> [--thread-ts <ts>]) [text...] [--body-stdin | --body-file <path>] [--image <path>]... [--file <path>]... [--rich-text] [--table-file <json>] [--container-file <json>] [--buttons-file <json>] [--context <text>] [--as-owner]
                                     send a cross-target message tied to an owner-initiated (self) or approved ledger item;
                                     --to-user: internal workspace member only, sent in 1:1 DM as owner (signed);
                                     --to-channel: internal channel only, sent as bot when ledger.channelIdentity is "bot" (or owner with --as-owner)
  plan-item <item-id> (--plan-file <json> [--text <summary>] | --clear)
                                     set or clear a live native Slack plan progress block on the item's Bot DM head card (or Bot DM thread with an optional Markdown summary line) in place
  thread-item <item-id>              read the conversation a ledger item belongs to
  eyes-item <item-id>                add :eyes: to the message of a ledger item
  uneyes-item <item-id>              remove the :eyes: the assistant added to that message
  notify-item <item-id> ([text...] | --body-stdin | --body-file <path>)
                                     tell the owner about a ledger item in the assistant bot's DM
  mark-item <item-id> [--skip-ts <ts>]
                                     rewrite the item's first notice to its current state (used by item-cli)
  reply|send <channel> <thread_ts|-> ([text...] | --body-stdin | --body-file <path>) [--as-owner]
                                     post without a ledger item (routine reports); same identity rule as reply-item; splits overlong bodies into the same message's thread
  update <channel> <ts> [text...] [--body-stdin | --body-file <path>] [--rich-text] [--plan-file <json>] [--table-file <json>] [--container-file <json>] [--buttons-file <json>] [--context <text>]
                                     edit a bot-authored message in place; supports embedding/refreshing native Slack rich_text, plan, table, container, URL link button, and context blocks
  tell-owner --topic <topic> [--summary <short summary>] [--body-stdin | --body-file <path>] [--rich-text] [--table-file <json>] [--container-file <json>] [--buttons-file <json>] [--context <text>] [text...]
                                     tell the owner something not tied to an item, in the bot's DM (routine reports, rule changes).
                                     bodies over 300 chars or 5 lines require --summary (posts summary at top level and full text in thread)
  draft <channel> <thread_ts|-> ([text...] | --body-stdin | --body-file <path>)
                                     write a native Slack client draft via official Slack MCP (slack_send_message_draft) for the owner to review and send as a human
  draft-item <item-id> ([text...] | --body-stdin | --body-file <path>)
                                     write a native Slack client draft into the thread of a ledger item
  react|unreact <channel> <timestamp> <name>`;

function readPlanFile(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { error: 'PLAN_NOT_FOUND', path: filePath };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: 'INVALID_PLAN', detail: 'plan file is not valid JSON', path: filePath };
  }
  const built = buildPlanBlock(parsed);
  if (built.error) return { ...built, path: filePath };
  return { plan: parsed, block: built.block, textForSecretScan: built.textForSecretScan };
}

function readContainerFile(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { error: 'CONTAINER_NOT_FOUND', path: filePath };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: 'INVALID_CONTAINER', detail: 'container file is not valid JSON', path: filePath };
  }
  const built = buildContainerBlocks(parsed);
  if (built.error) return { ...built, path: filePath };
  return { blocks: built.blocks, title: built.title, textForSecretScan: built.textForSecretScan };
}

function readButtonsFile(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { error: 'BUTTONS_NOT_FOUND', path: filePath };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: 'INVALID_BUTTONS', detail: 'buttons file is not valid JSON', path: filePath };
  }
  const built = buildLinkButtonsBlock(parsed);
  if (built.error) return { ...built, path: filePath };
  return { block: built.block, firstText: built.firstText, textForSecretScan: built.textForSecretScan };
}

function readTableFile(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { error: 'TABLE_NOT_FOUND', path: filePath };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: 'INVALID_TABLE', detail: 'table file is not valid JSON', path: filePath };
  }
  const built = buildTableBlock(parsed);
  if (built.error) return { ...built, path: filePath };
  return { block: built.block, headerSummary: built.headerSummary, textForSecretScan: built.textForSecretScan };
}

function resolveBodyInput(textParts, { bodyStdin = false, bodyFile = null }, stdin) {
  if (bodyStdin && bodyFile !== null) return { error: 'USAGE', usage: true };
  if ((bodyStdin || bodyFile !== null) && textParts.length) return { error: 'USAGE', usage: true };
  if (bodyFile !== null) {
    try {
      return { text: fs.readFileSync(bodyFile, 'utf8') };
    } catch {
      return { error: 'BODY_FILE_NOT_FOUND', path: bodyFile };
    }
  }
  if (bodyStdin) {
    if (typeof stdin === 'string') return { text: stdin };
    if (Buffer.isBuffer(stdin)) return { text: stdin.toString('utf8') };
    try {
      return { text: fs.readFileSync(0, 'utf8') };
    } catch {
      return { error: 'BODY_STDIN_READ_FAILED' };
    }
  }
  return { text: textParts.join(' ') };
}

function bodyBlockFor(text, richText) {
  return richText ? buildRichTextBlock(text).block : { type: 'markdown', text };
}

// 发出前检查的密钥与凭据格式在 owner-channel.mjs 里，bot 私聊的通知也用同一套。
export { findSecret };

// 助理标识来自 config.json 的 owner 段：✦ <主人>'s <助理> · AI Autopilot / Triggered by <主人>。
function signaturesFor(owner) {
  return { autopilot: `${owner.signature} · AI Autopilot`, triggered: `${owner.signature} · Triggered by ${owner.name}` };
}

// 调用方自己带上的助理标识（含旧的"发送工具"写法）在发出前去掉，由程序统一加。
function stripSignature(rawText, owner) {
  const who = owner.signaturePattern.source;
  return rawText
    .replace(new RegExp(`\\n?_发送工具\\s+${who}_\\s*$`, 'i'), '')
    .replace(new RegExp(`\\n?\\*发送工具\\*\\s+${who}\\s*$`, 'i'), '')
    .replace(new RegExp(`\\n?✦\\s*${who}(?:\\s*·\\s*(?:AI Autopilot|(?:Triggered|Confirmed) by .+?))?\\s*$`, 'i'), '')
    .trim();
}

// 个人身份发出时的 context 签名：触发来自 Owner（self / eyes）、经 Owner 确认放行（approved_at）或显式 --as-owner 标 Triggered by Owner；
// 其余（同事触发自动档、例行任务等）标 AI Autopilot。
function signatureFor(signatures, item, { asOwner = false } = {}) {
  if (asOwner) return signatures.triggered;
  if (item && (item.approved_at != null || item.entry === 'self' || item.entry === 'eyes')) return signatures.triggered;
  return signatures.autopilot;
}

// 正文是标准 Markdown，放进 markdown block 由 Slack 解析；助理标识放在下面的小字里。
// 顶层 text 是通知和无障碍用的纯文本。
function signedPayload(channel, body, signature) {
  return {
    channel,
    text: `${body}\n${signature}`,
    blocks: [
      { type: 'markdown', text: body },
      { type: 'context', elements: [{ type: 'mrkdwn', text: signature }] },
    ],
  };
}

// Slack chat.update 对顶层通知兜底字段 text 有约 4,000 字节上限，超过会报 msg_too_long；
// 完整 Markdown 留在 blocks 里（上限 12,000 字符），这里只在超长时把 text 截成简短预览。
function previewText(body) {
  if (Buffer.byteLength(body, 'utf8') <= 1000) return body;
  return `${body.slice(0, 200).trimEnd()}…`;
}

// 超出单条消息上限时按段落、换行、空格优先切分，只在单个连续片段超限时硬切。
function splitBody(text, limit) {
  if (text.length <= limit) return [text];
  const chunks = [];
  let rest = text;
  while (rest.length > limit) {
    const slice = rest.slice(0, limit);
    let cut = slice.lastIndexOf('\n\n');
    if (cut < limit * 0.3) cut = slice.lastIndexOf('\n');
    if (cut < limit * 0.3) cut = slice.lastIndexOf(' ');
    if (cut <= 0) cut = limit;
    const head = rest.slice(0, cut).trimEnd();
    if (head) chunks.push(head);
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

// 回复可以附图片（截图）。只收 PNG、JPEG、GIF、WebP，按文件头判断、不看扩展名：附件不能用来把任意本地文件发出去。
const IMAGE_LIMIT = 10;
const IMAGE_MAX_BYTES = 20 * 1024 * 1024;

function isImage(data) {
  const ascii = (from, to) => data.subarray(from, to).toString('latin1');
  return (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    || (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff)
    || (data.length >= 6 && ['GIF87a', 'GIF89a'].includes(ascii(0, 6)))
    || (data.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP');
}

// 读出要附的图片；有一张不合格，整条回复都不发。
function readImages(paths) {
  if (paths.length > IMAGE_LIMIT) return { error: 'TOO_MANY_IMAGES', limit: IMAGE_LIMIT };
  const images = [];
  for (const file of paths) {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      return { error: 'IMAGE_NOT_FOUND', path: file };
    }
    if (!stat.isFile()) return { error: 'IMAGE_NOT_FOUND', path: file };
    if (stat.size > IMAGE_MAX_BYTES) return { error: 'IMAGE_TOO_LARGE', path: file, limit: IMAGE_MAX_BYTES };
    const data = fs.readFileSync(file);
    if (!isImage(data)) return { error: 'NOT_AN_IMAGE', path: file };
    images.push({ name: path.basename(file), data });
  }
  return { images };
}

// 非图片文件附件白名单与安全校验：只放开常见办公/交付类型，叠加敏感路径/文件名拦截、文件头校验与内容（含 zip 内文本）密钥扫描。
const FILE_LIMIT = 5;
const FILE_MAX_BYTES = 20 * 1024 * 1024;
const ZIP_MAX_ENTRIES = 500;
const ZIP_MAX_UNCOMPRESSED_BYTES = 20 * 1024 * 1024;
const TEXT_FILE_EXTS = new Set(['.md', '.txt', '.csv', '.json', '.yaml', '.yml', '.html']);
const ALLOWED_FILE_EXTS = new Set([...TEXT_FILE_EXTS, '.zip', '.pdf', '.xlsx', '.docx', '.mp4', '.mov']);
const ZIP_TEXT_SCAN_EXTS = new Set([
  ...TEXT_FILE_EXTS, '.htm', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.sh', '.bash', '.zsh',
  '.rb', '.go', '.java', '.xml', '.toml', '.ini', '.conf', '.cfg', '.sql', '.css', '.scss', '.svg',
  '.properties', '.gradle', '.tf', '.tfvars', '',
]);
const SENSITIVE_DIR_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.consigliere', '.assistant', '.config', '.docker']);
const SENSITIVE_BASENAME_PATTERNS = [
  /^\.env(?:\.|$)/i,
  /^(?:secrets|credentials|auth|tokens)\.(?:json|yaml|yml|txt|env|ini|toml|conf)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ovpn|netrc)$/i,
  /^(?:\.npmrc|\.pypirc|\.netrc|\.git-credentials|shadow|passwd)$/i,
];

function isSensitivePathOrName(filePath, { checkTraversal = false } = {}) {
  const normalized = String(filePath || '').replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  if (checkTraversal && segments.includes('..')) return true;
  for (const seg of segments.slice(0, -1)) {
    if (SENSITIVE_DIR_SEGMENTS.has(seg.toLowerCase())) return true;
  }
  const base = segments[segments.length - 1] || '';
  if (SENSITIVE_DIR_SEGMENTS.has(base.toLowerCase())) return true;
  return SENSITIVE_BASENAME_PATTERNS.some((re) => re.test(base));
}

function validateFileMagic(ext, data) {
  if (ext === '.zip') {
    return data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b && (
      (data[2] === 0x03 && data[3] === 0x04) || (data[2] === 0x05 && data[3] === 0x06)
    );
  }
  if (ext === '.xlsx' || ext === '.docx') {
    return data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04;
  }
  if (ext === '.pdf') {
    return data.length >= 5 && data.subarray(0, 5).toString('latin1') === '%PDF-';
  }
  if (ext === '.mp4' || ext === '.mov') {
    return data.length >= 8 && ['ftyp', 'moov', 'mdat', 'wide', 'free'].includes(data.subarray(4, 8).toString('latin1'));
  }
  if (TEXT_FILE_EXTS.has(ext)) {
    return !data.includes(0);
  }
  return false;
}

function inspectZip(data) {
  if (data.length < 22) return { error: 'INVALID_FILE_FORMAT' };
  const minEocd = Math.max(0, data.length - 65557);
  let eocd = -1;
  for (let i = data.length - 22; i >= minEocd; i--) {
    if (data.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return { error: 'INVALID_FILE_FORMAT' };
  const totalEntries = data.readUInt16LE(eocd + 10);
  const cdSize = data.readUInt32LE(eocd + 12);
  const cdOffset = data.readUInt32LE(eocd + 16);
  if (totalEntries > ZIP_MAX_ENTRIES) return { error: 'ZIP_TOO_MANY_ENTRIES', limit: ZIP_MAX_ENTRIES };
  if (cdOffset + cdSize > data.length) return { error: 'INVALID_FILE_FORMAT' };

  let pos = cdOffset;
  let scannedBytes = 0;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > data.length || data.readUInt32LE(pos) !== 0x02014b50) return { error: 'INVALID_FILE_FORMAT' };
    const flags = data.readUInt16LE(pos + 8);
    if (flags & 1) return { error: 'ZIP_ENCRYPTED_NOT_ALLOWED' };
    const method = data.readUInt16LE(pos + 10);
    const compSize = data.readUInt32LE(pos + 20);
    const uncompSize = data.readUInt32LE(pos + 24);
    const nameLen = data.readUInt16LE(pos + 28);
    const extraLen = data.readUInt16LE(pos + 30);
    const commentLen = data.readUInt16LE(pos + 32);
    const localOffset = data.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen + extraLen + commentLen > data.length) return { error: 'INVALID_FILE_FORMAT' };
    const entryName = data.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (entryName.endsWith('/')) continue;
    if (isSensitivePathOrName(entryName, { checkTraversal: true })) {
      return { error: 'SENSITIVE_FILE_BLOCKED', entry: entryName };
    }
    const nameSecret = findSecret(entryName);
    if (nameSecret) return { error: 'SECRET_PATTERN', rule: nameSecret, entry: entryName };

    const entryExt = path.extname(entryName).toLowerCase();
    if (!ZIP_TEXT_SCAN_EXTS.has(entryExt)) continue;
    if (scannedBytes + uncompSize > ZIP_MAX_UNCOMPRESSED_BYTES) {
      return { error: 'ZIP_TOO_LARGE_TO_SCAN', limit: ZIP_MAX_UNCOMPRESSED_BYTES, entry: entryName };
    }
    if (localOffset + 30 > data.length || data.readUInt32LE(localOffset) !== 0x04034b50) {
      return { error: 'INVALID_FILE_FORMAT' };
    }
    const localNameLen = data.readUInt16LE(localOffset + 26);
    const localExtraLen = data.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > data.length) return { error: 'INVALID_FILE_FORMAT' };
    const compressed = data.subarray(dataStart, dataStart + compSize);
    let raw;
    if (method === 0) {
      raw = compressed;
    } else if (method === 8) {
      try {
        raw = zlib.inflateRawSync(compressed, { maxOutputLength: ZIP_MAX_UNCOMPRESSED_BYTES - scannedBytes });
      } catch {
        return { error: 'INVALID_FILE_FORMAT', entry: entryName };
      }
    } else {
      return { error: 'INVALID_FILE_FORMAT', entry: entryName };
    }
    scannedBytes += raw.length;
    if (!raw.includes(0)) {
      const contentSecret = findSecret(raw.toString('utf8'));
      if (contentSecret) return { error: 'SECRET_PATTERN', rule: contentSecret, entry: entryName };
    }
  }
  return { ok: true };
}

// 读出并校验要附的非图片文件；有一个不合格，整条回复都不发。
function readFiles(paths) {
  if (paths.length > FILE_LIMIT) return { error: 'TOO_MANY_FILES', limit: FILE_LIMIT };
  const files = [];
  for (const file of paths) {
    if (isSensitivePathOrName(file)) return { error: 'SENSITIVE_FILE_BLOCKED', path: file };
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      return { error: 'FILE_NOT_FOUND', path: file };
    }
    if (!stat.isFile()) return { error: 'FILE_NOT_FOUND', path: file };
    let realPath = path.resolve(file);
    try { realPath = fs.realpathSync(file); } catch {}
    if (isSensitivePathOrName(realPath)) return { error: 'SENSITIVE_FILE_BLOCKED', path: file };
    const name = path.basename(file);
    const nameSecret = findSecret(name);
    if (nameSecret) return { error: 'SECRET_PATTERN', rule: nameSecret, path: file };
    const ext = path.extname(name).toLowerCase();
    if (!ALLOWED_FILE_EXTS.has(ext)) return { error: 'FILE_TYPE_NOT_ALLOWED', path: file, ext };
    if (stat.size > FILE_MAX_BYTES) return { error: 'FILE_TOO_LARGE', path: file, limit: FILE_MAX_BYTES };
    const data = fs.readFileSync(file);
    if (!validateFileMagic(ext, data)) return { error: 'INVALID_FILE_FORMAT', path: file, ext };
    if (TEXT_FILE_EXTS.has(ext)) {
      const contentSecret = findSecret(data.toString('utf8'));
      if (contentSecret) return { error: 'SECRET_PATTERN', rule: contentSecret, path: file };
    } else if (ext === '.zip') {
      const zipCheck = inspectZip(data);
      if (zipCheck.error) return { ...zipCheck, path: file };
    }
    files.push({ name, data });
  }
  return { files };
}

// 返回 { code, output }：output 打印成一行 JSON，code 是退出码。
// 按事项的命令：0 成功，1 失败，2 因命中密钥格式没有发出。
// 原有的 reply、send、react、unreact 沿用旧约定：Slack 拒绝时退出码仍是 0，结果看输出里的 ok；只有命中密钥格式时为 2。
export async function runCli(argv, { baseDir = BASE_DIR, env = process.env, fetch: fetchImpl = globalThis.fetch, now = () => Date.now(), stdin = null } = {}) {
  const SECRETS_FILE = path.join(baseDir, 'secrets.json');
  const CONFIG_FILE = path.join(baseDir, 'config.json');
  const OWNER = readOwnerConfig(CONFIG_FILE);
  const OWNER_USER_ID = OWNER.userId;
  const SIGNATURES = signaturesFor(OWNER);
  const SENT_TS_FILE = path.join(baseDir, 'sent-ts.json');

  let secrets = {};
  try {
    secrets = JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8'));
  } catch {}
  const TOKEN = env.SLACK_USER_TOKEN || secrets.SLACK_USER_TOKEN;
  const BOT_TOKEN = env.SLACK_BOT_TOKEN || secrets.SLACK_BOT_TOKEN;
  const ownerFor = (store) => createOwnerChannel({
    fetch: fetchImpl, botToken: BOT_TOKEN, userToken: TOKEN, ownerId: OWNER_USER_ID, ownerName: OWNER.name, assistantName: OWNER.assistantName,
    getStore: () => store, isEnabled: () => readLedgerConfig(CONFIG_FILE).ownerChannel === OWNER_CHANNEL,
    isSessionsEnabled: () => readLedgerConfig(CONFIG_FILE).agentSessions,
  });
  // 这件事是不是在 bot 私聊里交办的。
  const inBotDm = (owner, store, item) => owner.enabled() && item.channel === store.getMeta('owner_bot_channel');
  const ledgerConfig = readLedgerConfig(CONFIG_FILE);
  const noticeOf = (result) => (result.sent ? 'sent' : ['off', 'not_needed'].includes(result.reason) ? result.reason : 'failed');

  function recordSentTs(ts) {
    if (!ts) return;
    let list = [];
    try {
      list = JSON.parse(fs.readFileSync(SENT_TS_FILE, 'utf8'));
    } catch {}
    list.push(ts);
    if (list.length > 500) list = list.slice(-500);
    fs.writeFileSync(SENT_TS_FILE, JSON.stringify(list));
  }

  async function slackApi(method, body) {
    const res = await fetchImpl(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${TOKEN}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify(body),
    });
    return await res.json();
  }

  // 只读接口和上传文件的接口用表单方式调用。
  async function slackRead(method, params, token = TOKEN) {
    const res = await fetchImpl(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
      body: new URLSearchParams(params).toString(),
    });
    return await res.json();
  }

  // 以 bot 的身份写：频道里的回复和 :eyes:，以及 bot 私聊里 bot 加的 :eyes:。
  async function botApi(method, body) {
    const res = await fetchImpl(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${BOT_TOKEN}`, 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
    });
    return await res.json();
  }

  // 对话是私聊（1 对 1 或多人私聊）还是频道，问 Slack 一次后记在账本里。
  // 私有频道和多人私聊的 ID 前缀分不开：bot 看得见公开频道和它加入的对话；看不见的用 Owner 的身份再问，
  // Owner 的 token 能读多人私聊，读频道会报 missing_scope（没有 channels:read、groups:read），据此认成频道。
  // 两边都问不出来时返回 null，调用方不猜，什么都不发。
  async function conversationKind(store, channel) {
    if (channel.startsWith('D')) return 'dm';
    const key = `conversation_kind:${channel}`;
    const saved = store.getMeta(key);
    if (saved === 'dm' || saved === 'channel') return saved;
    const kindOf = (c) => (c.is_im || c.is_mpim ? 'dm' : 'channel');
    let kind = null;
    const byBot = BOT_TOKEN ? await slackRead('conversations.info', { channel }, BOT_TOKEN) : {};
    if (byBot.ok && byBot.channel) kind = kindOf(byBot.channel);
    else {
      const byOwner = await slackRead('conversations.info', { channel });
      if (byOwner.ok && byOwner.channel) kind = kindOf(byOwner.channel);
      else if (byOwner.error === 'missing_scope') kind = 'channel';
    }
    if (kind) store.setMeta(key, kind);
    return kind;
  }

  // 这件事的回复和 :eyes: 由谁发：bot 私聊里交办的由 bot；ledger.channelIdentity 为 "bot" 时频道里由 bot（Owner 2026-11-17，一次性切换）；
  // 1 对 1 和多人私聊 bot 不在里面，照旧以 Owner 的账号发并带助理标识。asOwner 是 Owner 明确说"这次用我的身份"时的一次性例外。
  async function speakerFor(owner, store, item, asOwner = false) {
    if (inBotDm(owner, store, item)) return { speaker: 'bot_dm' };
    if (asOwner || ledgerConfig.channelIdentity !== 'bot') return { speaker: 'owner' };
    const kind = await conversationKind(store, item.channel);
    if (!kind) return { error: 'CONVERSATION_KIND_UNKNOWN' };
    if (kind === 'dm') return { speaker: 'owner' };
    if (!BOT_TOKEN) return { error: 'BOT_UNAVAILABLE' };
    return { speaker: 'bot' };
  }
  // bot 进不去的私有频道：不偷偷换回 Owner 的身份，报给助理去问 Owner。
  const botRefused = (error) => (['not_in_channel', 'channel_not_found'].includes(error) ? 'BOT_NOT_IN_CHANNEL' : error);

  const USER_ID_RE = /^[UW][A-Z0-9]{8,}$/;
  const CHANNEL_ID_RE = /^[CG][A-Z0-9]{8,}$/;

  // 核实跨目标发私聊的接收方是同 workspace 内部人类成员，拒绝外部/访客/Bot/自己。
  async function verifyTargetUser(store, userId) {
    if (!USER_ID_RE.test(userId)) return { error: 'INVALID_TARGET' };
    if (OWNER_USER_ID && userId === OWNER_USER_ID) return { error: 'USE_TO_OWNER' };
    if (OWNER.assistantBotUserId && userId === OWNER.assistantBotUserId) return { error: 'TARGET_NOT_MEMBER' };
    let ownerTeamId = store.getMeta('owner_team_id');
    if (!ownerTeamId && OWNER_USER_ID) {
      const ownerInfo = await slackRead('users.info', { user: OWNER_USER_ID });
      if (ownerInfo.ok && ownerInfo.user?.team_id) {
        ownerTeamId = ownerInfo.user.team_id;
        store.setMeta('owner_team_id', ownerTeamId);
      }
    }
    const res = await slackRead('users.info', { user: userId });
    if (!res.ok || !res.user) {
      return { error: res.error === 'user_not_found' ? 'TARGET_USER_NOT_FOUND' : 'TARGET_VERIFY_FAILED' };
    }
    const u = res.user;
    if (u.deleted || u.is_bot || u.is_app_user || u.id === 'USLACKBOT'
      || u.is_stranger || u.is_external || u.is_restricted || u.is_ultra_restricted) {
      return { error: 'TARGET_NOT_MEMBER' };
    }
    if (!ownerTeamId) return { error: 'TARGET_VERIFY_FAILED' };
    if (!u.team_id || u.team_id !== ownerTeamId) {
      return { error: 'TARGET_NOT_MEMBER' };
    }
    return { ok: true, user: u };
  }

  // 核实跨目标发频道不是私聊、归档频道或外部 Slack Connect 共享频道，并决定发言身份。
  async function verifyTargetChannel(channelId, asOwner = false) {
    if (!CHANNEL_ID_RE.test(channelId)) return { error: 'INVALID_TARGET' };
    const wantBot = !asOwner && ledgerConfig.channelIdentity === 'bot';
    if (wantBot && !BOT_TOKEN) return { error: 'BOT_UNAVAILABLE' };
    const byBot = BOT_TOKEN ? await slackRead('conversations.info', { channel: channelId }, BOT_TOKEN) : null;
    const byOwner = (!byBot?.ok || !byBot.channel) ? await slackRead('conversations.info', { channel: channelId }) : null;
    const ch = (byBot?.ok && byBot.channel) || (byOwner?.ok && byOwner.channel) || null;
    if (!ch) {
      if (wantBot && ['not_in_channel', 'channel_not_found'].includes(byBot?.error) && byOwner?.error !== 'channel_not_found') {
        return { error: 'BOT_NOT_IN_CHANNEL' };
      }
      if (byOwner?.error === 'channel_not_found' || byBot?.error === 'channel_not_found') {
        return { error: 'CHANNEL_NOT_FOUND' };
      }
      return { error: 'CHANNEL_VERIFY_FAILED' };
    }
    if (ch.is_im || ch.is_mpim) return { error: 'INVALID_TARGET' };
    if (ch.is_ext_shared || ch.is_pending_ext_shared) return { error: 'TARGET_EXTERNAL_CHANNEL' };
    if (ch.is_archived) return { error: 'CHANNEL_ARCHIVED' };
    if (wantBot && ch.is_private && !byBot?.ok) return { error: 'BOT_NOT_IN_CHANNEL' };
    return { ok: true, speaker: wantBot ? 'bot' : 'owner', channelInfo: ch };
  }

  // 先把图片传到 Slack，此时还不出现在任何对话里；上传前先全量扫描所有文件名，命中密钥则一张都不上传。
  async function stageImages(images, token) {
    for (const image of images) {
      if (findSecret(image.name)) return { error: 'SECRET_PATTERN' };
    }
    const staged = [];
    for (const image of images) {
      const target = await slackRead('files.getUploadURLExternal', { filename: image.name, length: String(image.data.length) }, token);
      if (!target.ok || !target.upload_url || !target.file_id) return { error: target.error || 'IMAGE_UPLOAD_FAILED' };
      const sent = await fetchImpl(target.upload_url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: image.data });
      if (!sent.ok) return { error: 'IMAGE_UPLOAD_FAILED' };
      staged.push({ id: target.file_id, title: image.name });
    }
    return { staged };
  }

  // 图文一起发出时 Slack 不直接返回消息的 ts；Owner 账号的 token 没有 files:read，就从 thread 最近的消息里找带这张图的那一条。
  // 读都用 Owner 的身份：bot 不加入频道也能发，但读不到它没加入的频道。
  // 找不到不影响识别：以 Owner 的账号发的那一条带助理标识，bot 发的 bridge 按发送者认出。
  async function findShareTs(channel, threadTs, fileId) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 800));
      try {
        const oldest = String(Math.floor(now() / 1000) - 300);
        const res = threadTs
          ? await slackRead('conversations.replies', { channel, ts: threadTs, oldest, limit: '50' })
          : await slackRead('conversations.history', { channel, oldest, limit: '20' });
        const hit = (res.messages || []).find((m) => (m.files || []).some((file) => file.id === fileId));
        if (hit) return hit.ts;
      } catch {}
    }
    return null;
  }

  // Owner 要求私发给他：不回原 thread，由 bot 发到 bot 私聊，作为新的一条（Owner 2026-11-17：在频道里说"查一下并私发给我"）。
  // 正文偏长（>300 字或 >5 行）时必须传 --summary，主楼只发摘要，完整正文（及图片）发进该主楼的 thread，避免私聊刷屏。
  // 结掉时不再另外告诉 Owner：结果已经在他私聊里了。
  async function replyToOwner(store, owner, item, body, images, { summary = null, richText = false, tableBlock = null, containerBlocks = null, buttonsBlock = null, contextBlock = null, files = [] } = {}) {
    if (!owner.enabled()) return { code: 1, output: { ok: false, error: 'OWNER_CHANNEL_OFF', item_id: item.id } };
    const cleanSummary = summary ? summary.trim() : null;
    if (cleanSummary && cleanSummary.length > 1000) return { code: 1, output: { ok: false, error: 'SUMMARY_TOO_LONG', limit: 1000, item_id: item.id } };
    if (!cleanSummary && isLongForTopLevel(body)) {
      return { code: 1, output: { ok: false, error: 'SUMMARY_REQUIRED', limit: TOP_LEVEL_INLINE_LIMIT, max_lines: TOP_LEVEL_INLINE_MAX_LINES, item_id: item.id } };
    }
    const splitToThread = Boolean(cleanSummary);
    let channel = null, ts = null, shared = null, detailTs = null;

    const extraBlocks = [...(tableBlock ? [tableBlock] : []), ...(containerBlocks || []), ...(buttonsBlock ? [buttonsBlock] : []), ...(contextBlock ? [contextBlock] : [])];
    const attachments = [...images, ...files];
    if (attachments.length) {
      const upload = await stageImages(attachments, BOT_TOKEN);
      if (upload.error) return { code: 1, output: { ok: false, error: upload.error, item_id: item.id } };
      const ch = await owner.channel();
      if (!ch) return { code: 1, output: { ok: false, error: 'OWNER_CHANNEL_UNAVAILABLE', item_id: item.id } };

      if (splitToThread) {
        const headRes = await owner.postPrivateHead(item, cleanSummary, { extraBlocks: containerBlocks });
        if (!headRes.sent) return { code: 1, output: { ok: false, error: headRes.reason, item_id: item.id } };
        ({ channel, ts } = headRes);
        const bodyChunks = body ? splitBody(body, MARKDOWN_LIMIT - 200) : [];
        try {
          const shareParams = {
            files: JSON.stringify(upload.staged), channel_id: ch, thread_ts: ts,
            ...(bodyChunks[0] ? { blocks: JSON.stringify([{ type: 'markdown', text: bodyChunks[0] }]) } : {}),
          };
          shared = await slackRead('files.completeUploadExternal', shareParams, BOT_TOKEN);
        } catch {
          shared = { ok: false, error: 'IMAGE_SHARE_FAILED' };
        }
        if (shared.ok) {
          const shareTs = await findShareTs(ch, ts, upload.staged[0].id);
          detailTs = shareTs ? [shareTs] : [];
          for (const extra of bodyChunks.slice(1)) {
            const part = await owner.tell(extra, { threadTs: ts });
            if (part.sent && part.ts) detailTs.push(part.ts);
          }
        } else {
          // 图文合并发进 thread 失败时，降级发纯文本进同一 thread，不丢正文。
          detailTs = [];
          for (const chunk of bodyChunks) {
            const part = await owner.tell(chunk, { threadTs: ts });
            if (part.sent && part.ts) detailTs.push(part.ts);
          }
        }
      } else {
        try {
          const inlineBlocks = [bodyBlockFor(await owner.privateText(item, body), richText), ...extraBlocks];
          shared = await slackRead('files.completeUploadExternal', {
            files: JSON.stringify(upload.staged), channel_id: ch, blocks: JSON.stringify(inlineBlocks),
          }, BOT_TOKEN);
        } catch {
          shared = { ok: false, error: 'IMAGE_SHARE_FAILED' };
        }
        if (shared.ok) {
          channel = ch;
          for (let attempt = 0; attempt < 3 && !ts; attempt++) {
            if (attempt) await new Promise((resolve) => setTimeout(resolve, 800));
            const res = await slackRead('conversations.history', { channel: ch, oldest: String(Math.floor(now() / 1000) - 300), limit: '20' });
            ts = (res.messages || []).find((m) => (m.files || []).some((file) => file.id === upload.staged[0].id))?.ts ?? null;
          }
          if (ts) store.recordNotice(ch, ts, ts, item.id, 'private');
        }
      }
    }

    const imageResult = (shared && images.length) ? (shared.ok ? { ok: true, count: images.length } : { ok: false, error: shared.error || 'IMAGE_SHARE_FAILED' }) : undefined;
    const fileResult = (shared && files.length) ? (shared.ok ? { ok: true, count: files.length } : { ok: false, error: shared.error || 'FILE_SHARE_FAILED' }) : undefined;
    if (!channel) {
      const res = await owner.sendPrivately(item, body, { summary: cleanSummary, extraBlocks: extraBlocks.length ? extraBlocks : null, richText });
      if (!res.sent) return { code: 1, output: { ok: false, error: res.reason, item_id: item.id, ...(imageResult ? { images: imageResult } : {}), ...(fileResult ? { files: fileResult } : {}) } };
      ({ channel, ts } = res);
      if (res.detailTs?.length) detailTs = res.detailTs;
      if (res.detailError) {
        store.recordReply(item.id, channel, ts, 'bot');
        return { code: 1, output: { ok: false, error: res.detailError, ts, channel, item_id: item.id, as: 'bot', to: 'owner', ...(detailTs?.length ? { detail_ts: detailTs } : {}) } };
      }
    }
    store.recordReply(item.id, channel, ts, 'bot');
    const open = store.stillOpen(item);
    return { code: 0, output: {
      ok: true, ts, channel, item_id: item.id, as: 'bot', to: 'owner',
      ...(detailTs?.length ? { detail_ts: detailTs } : {}),
      ...(imageResult ? { images: imageResult } : {}),
      ...(fileResult ? { files: fileResult } : {}),
      ...(richText ? { rich_text: true } : {}),
      ...(tableBlock ? { table: true } : {}),
      ...(containerBlocks?.length ? { container: true } : {}),
      ...(buttonsBlock ? { buttons: true } : {}),
      ...(contextBlock ? { context: true } : {}),
      still_open: { conversation: open.conversation.map((i) => i.id), batch: open.batch.map((i) => i.id) },
    } };
  }

  // 按事项编号操作：地址从账本里查，调用方不经手频道和 thread。
  function withItem(id, fn) {
    let store;
    try {
      store = openItems(path.join(baseDir, 'items.sqlite'), { now });
    } catch {
      return { code: 1, output: { ok: false, error: 'LEDGER_UNAVAILABLE' } };
    }
    const closeAfter = (result) => { store.closeDb(); return result; };
    const item = store.get(id);
    if (!item) return closeAfter({ code: 1, output: { ok: false, error: 'ITEM_NOT_FOUND' } });
    return Promise.resolve(fn(store, item)).then(closeAfter, (err) => { store.closeDb(); throw err; });
  }

  const rawArgs = argv.filter((a) => a !== '--no-sig');
  const noSigRequested = rawArgs.length !== argv.length;
  const [action, ...args] = rawArgs;

  if (action === 'reply-item') {
    const [id, ...rest] = args;
    const textParts = [], imagePaths = [], filePaths = [];
    let asOwner = false, toOwner = false, richText = false, bodyStdin = false, bodyFile = null, summary = null, planFile = null, tableFile = null, containerFile = null, buttonsFile = null, contextText = null;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--as-owner') asOwner = true;
      else if (rest[i] === '--to-owner') toOwner = true;
      else if (rest[i] === '--rich-text') richText = true;
      else if (rest[i] === '--body-stdin') bodyStdin = true;
      else if (rest[i] === '--body-file') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        bodyFile = rest[++i];
      } else if (rest[i] === '--summary') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        summary = rest[++i];
      } else if (rest[i] === '--plan-file') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        planFile = rest[++i];
      } else if (rest[i] === '--table-file') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        tableFile = rest[++i];
      } else if (rest[i] === '--container-file') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        containerFile = rest[++i];
      } else if (rest[i] === '--buttons-file') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        buttonsFile = rest[++i];
      } else if (rest[i] === '--context') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        contextText = rest[++i];
      } else if (rest[i] === '--file') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        filePaths.push(rest[++i]);
      } else if (rest[i] !== '--image') textParts.push(rest[i]);
      else if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
      else imagePaths.push(rest[++i]);
    }
    if ((asOwner && toOwner) || (summary !== null && !toOwner)) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
    const bodyInput = resolveBodyInput(textParts, { bodyStdin, bodyFile }, stdin);
    if (bodyInput.error) return { code: 1, ...(bodyInput.usage ? { usage: true } : {}), output: { ok: false, error: bodyInput.error, ...(bodyInput.path ? { path: bodyInput.path } : {}) } };
    const planData = planFile ? readPlanFile(planFile) : null;
    if (planData?.error) return { code: 1, output: { ok: false, ...planData } };
    const tableData = tableFile ? readTableFile(tableFile) : null;
    if (tableData?.error) return { code: 1, output: { ok: false, ...tableData } };
    const containerData = containerFile ? readContainerFile(containerFile) : null;
    if (containerData?.error) return { code: 1, output: { ok: false, ...containerData } };
    const buttonsData = buttonsFile ? readButtonsFile(buttonsFile) : null;
    if (buttonsData?.error) return { code: 1, output: { ok: false, ...buttonsData } };
    const contextData = contextText !== null ? buildContextBlock(contextText) : null;
    if (contextData?.error) return { code: 1, output: { ok: false, ...contextData } };
    return withItem(id, async (store, item) => {
      const body = stripSignature(bodyInput.text, OWNER);
      const scanText = [summary, body, planData?.textForSecretScan, tableData?.textForSecretScan, containerData?.textForSecretScan, buttonsData?.textForSecretScan, contextData?.textForSecretScan].filter(Boolean).join('\n');
      const rule = findSecret(scanText);
      const owner = ownerFor(store);
      // Slack 对一条 Markdown 正文的上限是 12,000 字符；普通回复不截断，交回给助理拆成几条；--to-owner 会自动按段沉进 thread。
      if (!toOwner && body.length > MARKDOWN_LIMIT - 200) return { code: 1, output: { ok: false, error: 'BODY_TOO_LONG', limit: MARKDOWN_LIMIT - 200, item_id: item.id } };
      if (filePaths.length && item.entry !== 'self' && item.approved_at == null) {
        return { code: 1, output: { ok: false, error: 'FILE_REQUIRES_OWNER_AUTH', item_id: item.id } };
      }
      const read = readImages(imagePaths);
      if (read.error) return { code: 1, output: { ok: false, ...read, item_id: item.id } };
      const readF = readFiles(filePaths);
      const effectiveRule = rule || (readF.error === 'SECRET_PATTERN' ? readF.rule : null);
      if (effectiveRule) {
        // 命中密钥或凭据格式：不发出，这件事转给 Owner 本人处理，并经 bot 私聊告诉他。
        const config = readLedgerConfig(CONFIG_FILE);
        const handed = store.handToOwner(item.id, `reply withheld: ${effectiveRule}`, addWorkMinutes(now(), config.remindAfterMinutes, config.workHours));
        const sent = await owner.notifyItem(handed, 'withheld');
        const notice = noticeOf(sent);
        await owner.refreshHead(handed, { skipTs: sent.ts ?? null });
        return { code: 2, output: { ok: false, error: 'SECRET_PATTERN', rule: effectiveRule, ...(readF.path ? { path: readF.path } : {}), ...(readF.entry ? { entry: readF.entry } : {}), item_id: item.id, handed_to_owner: true, notice } };
      }
      if (readF.error) return { code: 1, output: { ok: false, ...readF, item_id: item.id } };
      if (toOwner) {
        const res = await replyToOwner(store, owner, item, body, read.images, { summary, richText, tableBlock: tableData?.block || null, containerBlocks: containerData?.blocks || null, buttonsBlock: buttonsData?.block || null, contextBlock: contextData?.block || null, files: readF.files });
        if (res.code === 0 && planData) await owner.setItemPlan(item, planData.plan);
        return res;
      }
      const who = await speakerFor(owner, store, item, asOwner);
      if (who.error) return { code: 1, output: { ok: false, error: who.error, item_id: item.id } };
      const { speaker } = who;
      const usingOwner = speaker === 'owner';
      if (planData && usingOwner) return { code: 1, output: { ok: false, error: 'PLAN_REQUIRES_BOT', item_id: item.id } };
      if (tableData && usingOwner) return { code: 1, output: { ok: false, error: 'TABLE_REQUIRES_BOT', item_id: item.id } };
      if (containerData && usingOwner) return { code: 1, output: { ok: false, error: 'CONTAINER_REQUIRES_BOT', item_id: item.id } };
      if (buttonsData && usingOwner) return { code: 1, output: { ok: false, error: 'BUTTONS_REQUIRES_BOT', item_id: item.id } };
      if (contextData && usingOwner) return { code: 1, output: { ok: false, error: 'CONTEXT_REQUIRES_BOT', item_id: item.id } };
      if (richText && usingOwner) return { code: 1, output: { ok: false, error: 'RICH_TEXT_REQUIRES_BOT', item_id: item.id } };
      const token = usingOwner ? TOKEN : BOT_TOKEN;
      const allAttachments = [...read.images, ...readF.files];
      let staged = [];
      if (allAttachments.length) {
        const upload = await stageImages(allAttachments, token);
        if (upload.error) return { code: 1, output: { ok: false, error: upload.error, item_id: item.id } };
        staged = upload.staged;
      }
      let channel = null, ts = null, images, files;
      const signature = signatureFor(SIGNATURES, item, { asOwner });
      // 有图片或文件时，正文和附件作为同一条消息发出，不再单独成一条只有助理标识的消息（Owner 2026-11-16）。
      // 以 Owner 的账号发时带上助理标识的小字，bridge 凭它认出这是助理发的；bot 发的不加。
      const botBlocks = () => {
        const arr = [];
        if (body) arr.push(bodyBlockFor(body, richText));
        if (planData) arr.push(planData.block);
        if (tableData) arr.push(tableData.block);
        if (containerData) arr.push(...containerData.blocks);
        if (buttonsData) arr.push(buttonsData.block);
        if (contextData) arr.push(contextData.block);
        return arr;
      };
      const fallback = body || planData?.plan?.title || tableData?.headerSummary || containerData?.title || buttonsData?.firstText || contextText || '';
      if (staged.length) {
        const blocks = usingOwner ? signedPayload(item.channel, body, signature).blocks : botBlocks();
        let shared;
        try {
          shared = await slackRead('files.completeUploadExternal', {
            files: JSON.stringify(staged), channel_id: item.channel, thread_ts: item.thread_ts, blocks: JSON.stringify(blocks),
          }, token);
        } catch {
          shared = { ok: false, error: readF.files.length && !read.images.length ? 'FILE_SHARE_FAILED' : 'IMAGE_SHARE_FAILED' };
        }
        if (shared.ok) {
          channel = item.channel;
          ts = await findShareTs(item.channel, item.thread_ts, staged[0].id);
          if (ts && usingOwner) recordSentTs(ts);
          if (read.images.length) images = { ok: true, count: read.images.length };
          if (readF.files.length) files = { ok: true, count: readF.files.length };
        } else {
          // 附件合并发不出去：只发文字，输出里写明附件没发出。
          if (read.images.length) images = { ok: false, error: shared.error || 'IMAGE_SHARE_FAILED' };
          if (readF.files.length) files = { ok: false, error: shared.error || 'FILE_SHARE_FAILED' };
        }
      }
      const failed = (error) => ({ code: 1, output: { ok: false, error, item_id: item.id, ...(images ? { images } : {}), ...(files ? { files } : {}) } });
      if (!channel) {
        if (speaker === 'bot_dm') {
          // bot 私聊里交办的事由 bot 回复；发消息的就是助理，不加助理标识。
          const res = await owner.replyInBotDm(item, fallback, { blocks: (richText || planData || tableData || containerData || buttonsData || contextData) ? botBlocks() : null });
          if (!res.sent) return failed(res.reason);
          ({ channel, ts } = res);
        } else if (speaker === 'bot') {
          // 频道里由 bot 发；有 chat:write.public，公开频道不用先加入。
          const res = await botApi('chat.postMessage', {
            channel: item.channel, text: previewText(fallback), blocks: botBlocks(), thread_ts: item.thread_ts, unfurl_links: false,
          });
          if (!res.ok || !res.ts) return failed(botRefused(res.error) || 'SLACK_POST_FAILED');
          channel = res.channel || item.channel;
          ts = res.ts;
        } else {
          const payload = { ...signedPayload(item.channel, body, signature), thread_ts: item.thread_ts, unfurl_links: false };
          const res = await slackApi('chat.postMessage', payload);
          if (!res.ok || !res.ts) return { code: 1, output: { ok: false, error: res.error || 'SLACK_POST_FAILED', item_id: item.id, ...(images ? { images } : {}), ...(files ? { files } : {}) } };
          recordSentTs(res.ts);
          channel = res.channel || item.channel;
          ts = res.ts;
        }
      }
      store.recordReply(item.id, channel, ts, usingOwner ? 'owner' : 'bot');
      const open = store.stillOpen(item);
      return { code: 0, output: {
        ok: true, ts, channel, item_id: item.id, as: usingOwner ? 'owner' : 'bot', ...(images ? { images } : {}), ...(files ? { files } : {}), ...(richText ? { rich_text: true } : {}), ...(planData ? { plan: true } : {}), ...(tableData ? { table: true } : {}), ...(containerData ? { container: true } : {}), ...(buttonsData ? { buttons: true } : {}), ...(contextData ? { context: true } : {}),
        still_open: { conversation: open.conversation.map((i) => i.id), batch: open.batch.map((i) => i.id) },
      } };
    });
  }

  // 跨目标发给其他内部同事（1:1 私聊）或内部频道：硬校验必须由 Owner 自己发起（self）或已批准（approved_at），
  // 并验证接收方是同 workspace 内部成员 / 非外部共享频道，照常走密钥扫描与双签名。
  if (action === 'send-item') {
    const [id, ...rest] = args;
    const textParts = [], imagePaths = [], filePaths = [];
    let toUser = null, toChannel = null, threadTs = null, asOwner = false, richText = false, bodyStdin = false, bodyFile = null, tableFile = null, containerFile = null, buttonsFile = null, contextText = null;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--as-owner') asOwner = true;
      else if (rest[i] === '--rich-text') richText = true;
      else if (rest[i] === '--body-stdin') bodyStdin = true;
      else if (rest[i] === '--body-file') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        bodyFile = rest[++i];
      } else if (rest[i] === '--to-user') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        toUser = rest[++i];
      } else if (rest[i] === '--to-channel') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        toChannel = rest[++i];
      } else if (rest[i] === '--thread-ts') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        threadTs = rest[++i];
      } else if (rest[i] === '--table-file') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        tableFile = rest[++i];
      } else if (rest[i] === '--container-file') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        containerFile = rest[++i];
      } else if (rest[i] === '--buttons-file') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        buttonsFile = rest[++i];
      } else if (rest[i] === '--context') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        contextText = rest[++i];
      } else if (rest[i] === '--file') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        filePaths.push(rest[++i]);
      } else if (rest[i] !== '--image') textParts.push(rest[i]);
      else if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
      else imagePaths.push(rest[++i]);
    }
    const cleanThreadTs = threadTs !== null ? threadTs.trim() : null;
    if (!id || Boolean(toUser) === Boolean(toChannel) || (cleanThreadTs !== null && (!toChannel || !cleanThreadTs || cleanThreadTs === '-'))) {
      return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
    }
    const bodyInput = resolveBodyInput(textParts, { bodyStdin, bodyFile }, stdin);
    if (bodyInput.error) return { code: 1, ...(bodyInput.usage ? { usage: true } : {}), output: { ok: false, error: bodyInput.error, ...(bodyInput.path ? { path: bodyInput.path } : {}) } };
    const tableData = tableFile ? readTableFile(tableFile) : null;
    if (tableData?.error) return { code: 1, output: { ok: false, ...tableData } };
    const containerData = containerFile ? readContainerFile(containerFile) : null;
    if (containerData?.error) return { code: 1, output: { ok: false, ...containerData } };
    const buttonsData = buttonsFile ? readButtonsFile(buttonsFile) : null;
    if (buttonsData?.error) return { code: 1, output: { ok: false, ...buttonsData } };
    const contextData = contextText !== null ? buildContextBlock(contextText) : null;
    if (contextData?.error) return { code: 1, output: { ok: false, ...contextData } };
    const body = stripSignature(bodyInput.text, OWNER);
    if (!body && !tableData && !containerData && !buttonsData && !contextData && !imagePaths.length && !filePaths.length) {
      return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
    }
    return withItem(id, async (store, item) => {
      if (item.status === 'done' || item.status === 'stopped') {
        return { code: 1, output: { ok: false, error: 'ITEM_CLOSED', item_id: item.id } };
      }
      if (item.status === 'awaiting_approval' || (item.outcome === 'semi' && item.approved_at == null) || (item.status === 'awaiting_owner' && item.approved_at == null)) {
        return { code: 1, output: { ok: false, error: 'NOT_APPROVED', item_id: item.id } };
      }
      if (item.entry !== 'self' && item.approved_at == null) {
        return { code: 1, output: { ok: false, error: 'OWNER_AUTH_REQUIRED', item_id: item.id } };
      }
      if (body.length > MARKDOWN_LIMIT - 200) {
        return { code: 1, output: { ok: false, error: 'BODY_TOO_LONG', limit: MARKDOWN_LIMIT - 200, item_id: item.id } };
      }
      const read = readImages(imagePaths);
      if (read.error) return { code: 1, output: { ok: false, ...read, item_id: item.id } };
      const readF = readFiles(filePaths);
      const scanText = [body, tableData?.textForSecretScan, containerData?.textForSecretScan, buttonsData?.textForSecretScan, contextData?.textForSecretScan].filter(Boolean).join('\n');
      const rule = findSecret(scanText);
      const effectiveRule = rule || (readF.error === 'SECRET_PATTERN' ? readF.rule : null);
      const owner = ownerFor(store);
      if (effectiveRule) {
        const config = readLedgerConfig(CONFIG_FILE);
        const handed = store.handToOwner(item.id, `reply withheld: ${effectiveRule}`, addWorkMinutes(now(), config.remindAfterMinutes, config.workHours));
        const sent = await owner.notifyItem(handed, 'withheld');
        const notice = noticeOf(sent);
        await owner.refreshHead(handed, { skipTs: sent.ts ?? null });
        return { code: 2, output: { ok: false, error: 'SECRET_PATTERN', rule: effectiveRule, ...(readF.path ? { path: readF.path } : {}), ...(readF.entry ? { entry: readF.entry } : {}), item_id: item.id, handed_to_owner: true, notice } };
      }
      if (readF.error) return { code: 1, output: { ok: false, ...readF, item_id: item.id } };

      let targetChannel = null, speaker = null;
      if (toUser) {
        if (tableData) return { code: 1, output: { ok: false, error: 'TABLE_REQUIRES_BOT', item_id: item.id } };
        if (containerData) return { code: 1, output: { ok: false, error: 'CONTAINER_REQUIRES_BOT', item_id: item.id } };
        if (buttonsData) return { code: 1, output: { ok: false, error: 'BUTTONS_REQUIRES_BOT', item_id: item.id } };
        if (contextData) return { code: 1, output: { ok: false, error: 'CONTEXT_REQUIRES_BOT', item_id: item.id } };
        if (richText) return { code: 1, output: { ok: false, error: 'RICH_TEXT_REQUIRES_BOT', item_id: item.id } };
        if (!body) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        const check = await verifyTargetUser(store, toUser);
        if (check.error) return { code: 1, output: { ok: false, error: check.error, item_id: item.id } };
        const opened = await slackApi('conversations.open', { users: toUser });
        if (!opened.ok || !opened.channel?.id) {
          return { code: 1, output: { ok: false, error: opened.error || 'DM_OPEN_FAILED', item_id: item.id } };
        }
        targetChannel = opened.channel.id;
        speaker = 'owner';
      } else {
        const check = await verifyTargetChannel(toChannel, asOwner);
        if (check.error) return { code: 1, output: { ok: false, error: check.error, item_id: item.id } };
        targetChannel = toChannel;
        speaker = check.speaker;
        if (speaker === 'owner') {
          if (tableData) return { code: 1, output: { ok: false, error: 'TABLE_REQUIRES_BOT', item_id: item.id } };
          if (containerData) return { code: 1, output: { ok: false, error: 'CONTAINER_REQUIRES_BOT', item_id: item.id } };
          if (buttonsData) return { code: 1, output: { ok: false, error: 'BUTTONS_REQUIRES_BOT', item_id: item.id } };
          if (contextData) return { code: 1, output: { ok: false, error: 'CONTEXT_REQUIRES_BOT', item_id: item.id } };
          if (richText) return { code: 1, output: { ok: false, error: 'RICH_TEXT_REQUIRES_BOT', item_id: item.id } };
          if (!body) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        }
      }

      const usingOwner = speaker === 'owner';
      const token = usingOwner ? TOKEN : BOT_TOKEN;
      const allAttachments = [...read.images, ...readF.files];
      let staged = [];
      if (allAttachments.length) {
        const upload = await stageImages(allAttachments, token);
        if (upload.error) return { code: 1, output: { ok: false, error: upload.error, item_id: item.id } };
        staged = upload.staged;
      }

      const signature = SIGNATURES.triggered;
      const botBlocks = () => {
        const arr = [];
        if (body) arr.push(bodyBlockFor(body, richText));
        if (tableData) arr.push(tableData.block);
        if (containerData) arr.push(...containerData.blocks);
        if (buttonsData) arr.push(buttonsData.block);
        if (contextData) arr.push(contextData.block);
        return arr;
      };
      const fallback = body || tableData?.headerSummary || containerData?.title || buttonsData?.firstText || contextText || '';
      let channel = null, ts = null, images, files;
      if (staged.length) {
        const blocks = usingOwner ? signedPayload(targetChannel, body, signature).blocks : botBlocks();
        let shared;
        try {
          shared = await slackRead('files.completeUploadExternal', {
            files: JSON.stringify(staged), channel_id: targetChannel,
            ...(cleanThreadTs ? { thread_ts: cleanThreadTs } : {}),
            blocks: JSON.stringify(blocks),
          }, token);
        } catch {
          shared = { ok: false, error: readF.files.length && !read.images.length ? 'FILE_SHARE_FAILED' : 'IMAGE_SHARE_FAILED' };
        }
        if (shared.ok) {
          channel = targetChannel;
          ts = await findShareTs(targetChannel, cleanThreadTs, staged[0].id);
          if (ts && usingOwner) recordSentTs(ts);
          if (read.images.length) images = { ok: true, count: read.images.length };
          if (readF.files.length) files = { ok: true, count: readF.files.length };
        } else {
          if (read.images.length) images = { ok: false, error: shared.error || 'IMAGE_SHARE_FAILED' };
          if (readF.files.length) files = { ok: false, error: shared.error || 'FILE_SHARE_FAILED' };
        }
      }
      if (!channel) {
        if (speaker === 'bot') {
          const res = await botApi('chat.postMessage', {
            channel: targetChannel, text: previewText(fallback), blocks: botBlocks(),
            ...(cleanThreadTs ? { thread_ts: cleanThreadTs } : {}), unfurl_links: false,
          });
          if (!res.ok || !res.ts) {
            return { code: 1, output: { ok: false, error: botRefused(res.error) || 'SLACK_POST_FAILED', item_id: item.id, ...(images ? { images } : {}), ...(files ? { files } : {}) } };
          }
          channel = res.channel || targetChannel;
          ts = res.ts;
        } else {
          const payload = { ...signedPayload(targetChannel, body, signature), ...(cleanThreadTs ? { thread_ts: cleanThreadTs } : {}), unfurl_links: false };
          const res = await slackApi('chat.postMessage', payload);
          if (!res.ok || !res.ts) {
            return { code: 1, output: { ok: false, error: res.error || 'SLACK_POST_FAILED', item_id: item.id, ...(images ? { images } : {}), ...(files ? { files } : {}) } };
          }
          recordSentTs(res.ts);
          channel = res.channel || targetChannel;
          ts = res.ts;
        }
      }
      // 跨目标发频道时记为 bot_forward 而非 bot：既避免原频道误建 Slack agent 会话，也让 close 自动在 Bot DM 同步结果给 Owner。
      if (!item.reply_ts) store.recordReply(item.id, channel, ts, usingOwner ? 'owner' : 'bot_forward');
      const open = store.stillOpen(item);
      return { code: 0, output: {
        ok: true, ts, channel, item_id: item.id, as: usingOwner ? 'owner' : 'bot', to: toUser ? 'user' : 'channel', target: toUser || toChannel,
        ...(cleanThreadTs ? { thread_ts: cleanThreadTs } : {}),
        ...(images ? { images } : {}), ...(files ? { files } : {}), ...(richText ? { rich_text: true } : {}), ...(tableData ? { table: true } : {}), ...(containerData ? { container: true } : {}), ...(buttonsData ? { buttons: true } : {}), ...(contextData ? { context: true } : {}),
        still_open: { conversation: open.conversation.map((i) => i.id), batch: open.batch.map((i) => i.id) },
      } };
    });
  }

  if (action === 'plan-item') {
    const [id, ...rest] = args;
    let planFile = null, text = null, clear = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--clear') clear = true;
      else if (rest[i] === '--plan-file') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        planFile = rest[++i];
      } else if (rest[i] === '--text') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        text = rest[++i];
      } else return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
    }
    if (!id || (!clear && !planFile) || (clear && (planFile || text !== null))) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
    const planData = planFile ? readPlanFile(planFile) : null;
    if (planData?.error) return { code: 1, output: { ok: false, ...planData } };
    return withItem(id, async (store, item) => {
      const owner = ownerFor(store);
      const res = await owner.setItemPlan(item, clear ? null : planData.plan, { text });
      if (res.reason === 'SECRET_PATTERN') return { code: 2, output: { ok: false, error: 'SECRET_PATTERN', rule: res.rule, item_id: item.id } };
      if (!res.updated) return { code: 1, output: { ok: false, error: res.reason || 'PLAN_UPDATE_FAILED', ...(res.detail ? { detail: res.detail } : {}), item_id: item.id } };
      return { code: 0, output: { ok: true, item_id: item.id, ...(res.channel ? { channel: res.channel } : {}), ...(res.ts ? { ts: res.ts } : {}), ...(res.cleared ? { cleared: true } : {}) } };
    });
  }

  if (action === 'thread-item') {
    const [id] = args;
    return withItem(id, async (store, item) => {
      const isSelfDm = Boolean(OWNER.selfDmChannel && item.channel === OWNER.selfDmChannel);
      const fromTs = isSelfDm ? String(store.selfHandoverStart(item.conversation) ?? item.message_ts) : null;
      // 不在 thread 里的私聊没有 thread 可读，取这个私聊最近的消息；其余取整个 thread。
      const plainDm = item.conversation === item.channel;
      const res = plainDm
        ? await slackRead('conversations.history', { channel: item.channel, limit: '30', ...(fromTs ? { oldest: fromTs, inclusive: 'true' } : {}) })
        : await slackRead('conversations.replies', { channel: item.channel, ts: item.thread_ts, limit: '200', ...(fromTs ? { oldest: fromTs, inclusive: 'true' } : {}) });
      if (!res.ok || !Array.isArray(res.messages)) return { code: 1, output: { ok: false, error: res.error || 'SLACK_READ_FAILED', item_id: item.id } };
      let list = plainDm ? [...res.messages].reverse() : res.messages;
      // 自 DM 里只读这个 thread 里 Owner 最早交办的那一条和它之后的内容。
      if (isSelfDm) {
        const from = Number(fromTs);
        list = list.filter((m) => Number(m.ts) >= from);
      }
      const names = new Map();
      for (const user of [...new Set(list.map((m) => m.user).filter(Boolean))].slice(0, 30)) {
        const info = await slackRead('users.info', { user });
        names.set(user, (info.ok && (info.user?.real_name || info.user?.name)) || null);
      }
      const messages = list.map((m) => ({
        ts: m.ts, user: m.user || null, name: names.get(m.user) || null, bot: Boolean(m.bot_id),
        text: m.text || '', ...(m.ts === item.message_ts ? { is_item: true } : {}),
      }));
      return { code: 0, output: { ok: true, item_id: item.id, channel: item.channel, thread_ts: item.thread_ts, more: Boolean(res.has_more), messages } };
    });
  }

  if (action === 'eyes-item') {
    const [id] = args;
    return withItem(id, async (store, item) => {
      // bot 私聊里交办的事不加：回复本来就由 bot 发在那里。
      const who = await speakerFor(ownerFor(store), store, item);
      if (who.speaker === 'bot_dm') return { code: 0, output: { ok: true, item_id: item.id, added: false, not_needed: true } };
      // bridge 交接时已由 bot 加过 :eyes:（如频道里 self 或 trustedBots 提醒）：直接复用，不重复发请求，也不因 channelIdentity='owner' 误改成 Owner 的账号。
      if (item.eyes_by === 'bot') return { code: 0, output: { ok: true, item_id: item.id, added: false, by: 'bot' } };
      if (who.error) return { code: 1, output: { ok: false, error: who.error, item_id: item.id } };
      // 频道里先由 bot 加：它和 Owner 是不同的 Slack 用户，已经有了说明是 bot 自己加的。
      // 加表情要 bot 在频道里（chat:write.public 只管发消息）；bot 不在的频道由 Owner 的账号加，不为加 eyes 去加入频道
      // （Owner 2026-11-17：按 Siri 在不在选谁来加）。回复的身份不受影响，仍由 bot 发。
      if (who.speaker === 'bot') {
        const res = await botApi('reactions.add', { channel: item.channel, timestamp: item.message_ts, name: 'eyes' });
        if (res.ok || res.error === 'already_reacted') {
          store.setEyes(item.id, 'bot');
          return { code: 0, output: { ok: true, item_id: item.id, added: res.ok, by: 'bot' } };
        }
        if (botRefused(res.error) !== 'BOT_NOT_IN_CHANNEL') return { code: 1, output: { ok: false, error: res.error || 'SLACK_REACTION_FAILED', item_id: item.id } };
      }
      // Owner 加的和助理加的 eyes 是同一个 Slack 用户；已经有了就不再加。
      const res = await slackApi('reactions.add', { channel: item.channel, timestamp: item.message_ts, name: 'eyes' });
      if (res.ok) {
        store.setEyes(item.id, 'user');
        return { code: 0, output: { ok: true, item_id: item.id, added: true, by: 'owner' } };
      }
      // 已经有了多半是 Owner 自己加的，不记成助理加的，结掉时也不去掉。
      if (res.error === 'already_reacted') return { code: 0, output: { ok: true, item_id: item.id, added: false } };
      return { code: 1, output: { ok: false, error: res.error || 'SLACK_REACTION_FAILED', item_id: item.id } };
    });
  }

  if (action === 'uneyes-item') {
    const [id] = args;
    return withItem(id, async (store, item) => {
      // 只去掉助理自己加的，谁加的谁去掉（见 owner-channel.mjs 的 removeEyes，bridge 按配置结掉时也用它）。
      const res = await ownerFor(store).removeEyes(item);
      if (res.reason === 'not_needed') return { code: 0, output: { ok: true, item_id: item.id, removed: false, not_needed: true } };
      if (!res.removed) return { code: 1, output: { ok: false, error: res.reason, item_id: item.id } };
      return { code: 0, output: { ok: true, item_id: item.id, removed: true } };
    });
  }

  if (action === 'notify-item') {
    // 不带 --kind 时是 bot 要问 Owner 的话；--kind 与 --mention 由事项命令内部使用，按事项内容拼通知。
    const [id, ...rest] = args;
    let kind = 'note', bodyStdin = false, bodyFile = null, mention = false;
    const textParts = [];
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--kind') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        kind = rest[++i];
      } else if (rest[i] === '--mention') {
        mention = true;
      } else if (rest[i] === '--body-stdin') {
        bodyStdin = true;
      } else if (rest[i] === '--body-file') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        bodyFile = rest[++i];
      } else {
        textParts.push(rest[i]);
      }
    }
    const bodyInput = resolveBodyInput(textParts, { bodyStdin, bodyFile }, stdin);
    if (bodyInput.error) return { code: 1, ...(bodyInput.usage ? { usage: true } : {}), output: { ok: false, error: bodyInput.error, ...(bodyInput.path ? { path: bodyInput.path } : {}) } };
    const words = bodyInput.text.trim();
    if (!['note', 'approval', 'owner', 'done'].includes(kind) || (kind === 'note' && !words)) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
    const rule = findSecret(words);
    if (rule) return { code: 2, output: { ok: false, error: 'SECRET_PATTERN', rule } };
    return withItem(id, async (store, item) => {
      const res = await ownerFor(store).notifyItem(item, kind, words, { mention });
      const notice = noticeOf(res);
      if (notice === 'failed') return { code: 1, output: { ok: false, error: res.reason, item_id: item.id, notice } };
      return { code: 0, output: { ok: true, item_id: item.id, notice, ...(res.ts ? { ts: res.ts } : {}) } };
    });
  }

  if (action === 'mark-item') {
    const [id, flag, skipTs] = args;
    if (!id || (flag !== undefined && (flag !== '--skip-ts' || !skipTs))) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
    return withItem(id, async (store, item) => {
      const res = await ownerFor(store).refreshHead(item, { skipTs: skipTs ?? null });
      const head = res.updated ? 'updated' : ['off', 'not_needed'].includes(res.reason) ? res.reason : 'failed';
      if (head === 'failed') return { code: 1, output: { ok: false, error: res.reason, item_id: item.id, head } };
      return { code: 0, output: { ok: true, item_id: item.id, head } };
    });
  }

  // 不挂在事项上告诉 Owner 一件事（例行任务、改方法、运行出问题）：bot 私聊里新的一条。
  // 带 --summary 时主楼只发主题 + 一两行摘要，完整正文发进该消息的 thread（避免长篇报告刷屏）；不带时原样发主楼。
  if (action === 'tell-owner') {
    let topic = null, summary = null, richText = false, bodyStdin = false, bodyFile = null, tableFile = null, containerFile = null, buttonsFile = null, contextText = null;
    const textParts = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--topic') {
        if (args[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        topic = args[++i];
      } else if (args[i] === '--summary') {
        if (args[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        summary = args[++i];
      } else if (args[i] === '--rich-text') {
        richText = true;
      } else if (args[i] === '--body-stdin') {
        bodyStdin = true;
      } else if (args[i] === '--body-file') {
        if (args[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        bodyFile = args[++i];
      } else if (args[i] === '--table-file') {
        if (args[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        tableFile = args[++i];
      } else if (args[i] === '--container-file') {
        if (args[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        containerFile = args[++i];
      } else if (args[i] === '--buttons-file') {
        if (args[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        buttonsFile = args[++i];
      } else if (args[i] === '--context') {
        if (args[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        contextText = args[++i];
      } else {
        textParts.push(args[i]);
      }
    }
    const bodyInput = resolveBodyInput(textParts, { bodyStdin, bodyFile }, stdin);
    if (bodyInput.error) return { code: 1, ...(bodyInput.usage ? { usage: true } : {}), output: { ok: false, error: bodyInput.error, ...(bodyInput.path ? { path: bodyInput.path } : {}) } };
    const body = stripSignature(bodyInput.text, OWNER);
    const cleanTopic = topic ? topic.replace(/\s+/g, ' ').trim() : '';
    const cleanSummary = summary ? summary.trim() : null;
    if (!cleanTopic || (!body && !tableFile && !containerFile && !buttonsFile && !contextText)) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
    const tableData = tableFile ? readTableFile(tableFile) : null;
    if (tableData?.error) return { code: 1, output: { ok: false, ...tableData } };
    const containerData = containerFile ? readContainerFile(containerFile) : null;
    if (containerData?.error) return { code: 1, output: { ok: false, ...containerData } };
    const buttonsData = buttonsFile ? readButtonsFile(buttonsFile) : null;
    if (buttonsData?.error) return { code: 1, output: { ok: false, ...buttonsData } };
    const contextData = contextText !== null ? buildContextBlock(contextText) : null;
    if (contextData?.error) return { code: 1, output: { ok: false, ...contextData } };
    const secretRule = findSecret([cleanTopic, cleanSummary, body, tableData?.textForSecretScan, containerData?.textForSecretScan, buttonsData?.textForSecretScan, contextData?.textForSecretScan].filter(Boolean).join('\n'));
    if (secretRule) return { code: 2, output: { ok: false, error: 'SECRET_PATTERN', rule: secretRule } };
    if (cleanSummary && cleanSummary.length > 1000) return { code: 1, output: { ok: false, error: 'SUMMARY_TOO_LONG', limit: 1000 } };
    if (!cleanSummary && isLongForTopLevel(body)) {
      return { code: 1, output: { ok: false, error: 'SUMMARY_REQUIRED', limit: TOP_LEVEL_INLINE_LIMIT, max_lines: TOP_LEVEL_INLINE_MAX_LINES } };
    }
    let store;
    try {
      store = openItems(path.join(baseDir, 'items.sqlite'), { now });
    } catch {
      return { code: 1, output: { ok: false, error: 'LEDGER_UNAVAILABLE' } };
    }
    try {
      const owner = ownerFor(store);
      if (!owner.enabled()) return { code: 1, output: { ok: false, error: 'OWNER_CHANNEL_OFF' } };
      // 主题自带状态图标（如 🟢/🟡/🔴）时不重复叠加 📝。
      const titleLine = /^[\p{Extended_Pictographic}]/u.test(cleanTopic) ? `**${cleanTopic}**` : `**📝 ${cleanTopic}**`;
      const headText = cleanSummary ? `${titleLine}\n${cleanSummary}` : (body ? `${titleLine}\n\n${body}` : titleLine);
      const headBlocks = (richText || tableData || containerData || buttonsData || contextData)
        ? [bodyBlockFor(headText, richText), ...(tableData ? [tableData.block] : []), ...(containerData ? containerData.blocks : []), ...(buttonsData ? [buttonsData.block] : []), ...(contextData ? [contextData.block] : [])]
        : null;
      const res = await owner.tell(headText, { blocks: headBlocks, detail: cleanSummary && body ? body : null });
      if (!res.sent) return { code: 1, output: { ok: false, error: res.reason } };
      if (res.detailError) return { code: 1, output: { ok: false, error: res.detailError, ts: res.ts, ...(res.detailTs?.length ? { detail_ts: res.detailTs } : {}) } };
      return { code: 0, output: { ok: true, ts: res.ts, ...(res.detailTs?.length ? { detail_ts: res.detailTs } : {}), ...(richText ? { rich_text: true } : {}), ...(tableData ? { table: true } : {}), ...(containerData ? { container: true } : {}), ...(buttonsData ? { buttons: true } : {}), ...(contextData ? { context: true } : {}) } };
    } finally {
      store.closeDb();
    }
  }

  if (action === 'reply' || action === 'send') {
    const [channel, thread_ts, ...rest] = args;
    let asOwner = false, bodyStdin = false, bodyFile = null;
    const textParts = [];
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--as-owner') asOwner = true;
      else if (rest[i] === '--body-stdin') bodyStdin = true;
      else if (rest[i] === '--body-file') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        bodyFile = rest[++i];
      } else textParts.push(rest[i]);
    }
    if (!channel || !thread_ts) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
    const bodyInput = resolveBodyInput(textParts, { bodyStdin, bodyFile }, stdin);
    if (bodyInput.error) return { code: 1, ...(bodyInput.usage ? { usage: true } : {}), output: { ok: false, error: bodyInput.error, ...(bodyInput.path ? { path: bodyInput.path } : {}) } };
    const cleanBody = stripSignature(bodyInput.text, OWNER);
    if ((bodyStdin || bodyFile !== null) && !cleanBody) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
    const rule = findSecret(cleanBody);
    if (rule) return { code: 2, output: { ok: false, error: 'SECRET_PATTERN', rule } };
    const chunks = splitBody(cleanBody, MARKDOWN_LIMIT - 200);
    const inThread = thread_ts !== '-' && thread_ts !== 'null';

    // 助理标识不能由调用方关掉；仅配置的 unsignedDmChannels 例外不带。
    const omitSignature = OWNER.unsignedDmChannels.includes(channel);

    // 不挂在事项上的消息（例行日报这类）和 reply-item 用同一条身份规则：
    // channelIdentity 为 "bot" 时频道里由 bot 发，私聊仍以 Owner 的账号发并带标识；--as-owner 是 Owner 明确要求的一次性例外。
    if (!omitSignature && !asOwner && ledgerConfig.channelIdentity === 'bot') {
      let store;
      try {
        store = openItems(path.join(baseDir, 'items.sqlite'), { now });
      } catch {
        return { code: 1, output: { ok: false, error: 'LEDGER_UNAVAILABLE' } };
      }
      let kind;
      try {
        kind = await conversationKind(store, channel);
      } finally {
        store.closeDb();
      }
      if (!kind) return { code: 1, output: { ok: false, error: 'CONVERSATION_KIND_UNKNOWN' } };
      if (kind === 'channel') {
        if (!BOT_TOKEN) return { code: 1, output: { ok: false, error: 'BOT_UNAVAILABLE' } };
        const sentTs = [];
        let sentChannel = channel;
        for (let i = 0; i < chunks.length; i++) {
          const targetThread = inThread ? thread_ts : (i > 0 ? sentTs[0] : null);
          const res = await botApi('chat.postMessage', {
            channel, text: chunks[i], blocks: [{ type: 'markdown', text: chunks[i] }], unfurl_links: false, ...(targetThread ? { thread_ts: targetThread } : {}),
          });
          if (!res.ok || !res.ts) {
            return { code: 1, output: {
              ok: false, error: botRefused(res.error) || 'SLACK_POST_FAILED', as: 'bot',
              ...(sentTs.length ? { ts: sentTs[0], channel: sentChannel, parts: sentTs } : {}),
            } };
          }
          sentTs.push(res.ts);
          if (i === 0 && res.channel) sentChannel = res.channel;
        }
        return { code: 0, output: {
          ok: true, ts: sentTs[0], channel: sentChannel, as: 'bot',
          ...(sentTs.length > 1 ? { parts: sentTs } : {}),
        } };
      }
    }
    const sentTs = [];
    let sentChannel = channel;
    const signature = signatureFor(SIGNATURES, null, { asOwner });
    for (let i = 0; i < chunks.length; i++) {
      const payload = omitSignature ? { channel, text: chunks[i] } : signedPayload(channel, chunks[i], signature);
      const targetThread = inThread ? thread_ts : (i > 0 ? sentTs[0] : null);
      if (targetThread) payload.thread_ts = targetThread;
      payload.unfurl_links = false;
      const res = await slackApi('chat.postMessage', payload);
      if (res.ok && res.ts) {
        recordSentTs(res.ts);
        sentTs.push(res.ts);
        if (i === 0 && res.channel) sentChannel = res.channel;
        continue;
      }
      if (i === 0) {
        const output = { ok: res.ok, ts: res.ts, channel: res.channel, omitSignature, error: res.error, as: 'owner' };
        if (noSigRequested && !omitSignature) output.noSigIgnored = true;
        return { code: 0, output };
      }
      return { code: 1, output: {
        ok: false, ts: sentTs[0], channel: sentChannel, parts: sentTs, omitSignature, error: res.error || 'SLACK_POST_FAILED', as: 'owner',
      } };
    }
    const output = {
      ok: true, ts: sentTs[0], channel: sentChannel, omitSignature, error: undefined, as: 'owner',
      ...(sentTs.length > 1 ? { parts: sentTs } : {}),
    };
    if (noSigRequested && !omitSignature) output.noSigIgnored = true;
    return { code: 0, output };
  }

  if (action === 'update') {
    const [channel, ts, ...rest] = args;
    const textParts = [];
    let richText = false, bodyStdin = false, bodyFile = null, planFile = null, tableFile = null, containerFile = null, buttonsFile = null, contextText = null;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--rich-text') richText = true;
      else if (rest[i] === '--body-stdin') bodyStdin = true;
      else if (rest[i] === '--body-file') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        bodyFile = rest[++i];
      } else if (rest[i] === '--plan-file') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        planFile = rest[++i];
      } else if (rest[i] === '--table-file') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        tableFile = rest[++i];
      } else if (rest[i] === '--container-file') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        containerFile = rest[++i];
      } else if (rest[i] === '--buttons-file') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        buttonsFile = rest[++i];
      } else if (rest[i] === '--context') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        contextText = rest[++i];
      } else textParts.push(rest[i]);
    }
    const bodyInput = resolveBodyInput(textParts, { bodyStdin, bodyFile }, stdin);
    if (bodyInput.error) return { code: 1, ...(bodyInput.usage ? { usage: true } : {}), output: { ok: false, error: bodyInput.error, ...(bodyInput.path ? { path: bodyInput.path } : {}) } };
    const cleanBody = stripSignature(bodyInput.text, OWNER);
    if (!channel || !ts || (!cleanBody && !planFile && !tableFile && !containerFile && !buttonsFile && !contextText)) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
    const planData = planFile ? readPlanFile(planFile) : null;
    if (planData?.error) return { code: 1, output: { ok: false, ...planData } };
    const tableData = tableFile ? readTableFile(tableFile) : null;
    if (tableData?.error) return { code: 1, output: { ok: false, ...tableData } };
    const containerData = containerFile ? readContainerFile(containerFile) : null;
    if (containerData?.error) return { code: 1, output: { ok: false, ...containerData } };
    const buttonsData = buttonsFile ? readButtonsFile(buttonsFile) : null;
    if (buttonsData?.error) return { code: 1, output: { ok: false, ...buttonsData } };
    const contextData = contextText !== null ? buildContextBlock(contextText) : null;
    if (contextData?.error) return { code: 1, output: { ok: false, ...contextData } };
    const rule = findSecret([cleanBody, planData?.textForSecretScan, tableData?.textForSecretScan, containerData?.textForSecretScan, buttonsData?.textForSecretScan, contextData?.textForSecretScan].filter(Boolean).join('\n'));
    if (rule) return { code: 2, output: { ok: false, error: 'SECRET_PATTERN', rule } };
    if (cleanBody.length > MARKDOWN_LIMIT - 200) return { code: 1, output: { ok: false, error: 'BODY_TOO_LONG', limit: MARKDOWN_LIMIT - 200 } };
    if (!BOT_TOKEN) return { code: 1, output: { ok: false, error: 'BOT_UNAVAILABLE' } };
    const blocks = [];
    if (cleanBody) blocks.push(bodyBlockFor(cleanBody, richText));
    if (planData) blocks.push(planData.block);
    if (tableData) blocks.push(tableData.block);
    if (containerData) blocks.push(...containerData.blocks);
    if (buttonsData) blocks.push(buttonsData.block);
    if (contextData) blocks.push(contextData.block);
    // 只用 bot 身份调用 chat.update，Slack 侧保证只能改 bot 自己发出的消息，不回退到 Owner 的账号。
    const res = await botApi('chat.update', {
      channel, ts, text: previewText(cleanBody || planData?.plan?.title || tableData?.headerSummary || containerData?.title || buttonsData?.firstText || contextText || ''), blocks,
    });
    if (!res.ok) return { code: 1, output: { ok: false, error: botRefused(res.error) || 'SLACK_UPDATE_FAILED', as: 'bot' } };
    return { code: 0, output: { ok: true, ts: res.ts || ts, channel: res.channel || channel, as: 'bot', ...(richText ? { rich_text: true } : {}), ...(planData ? { plan: true } : {}), ...(tableData ? { table: true } : {}), ...(containerData ? { container: true } : {}), ...(buttonsData ? { buttons: true } : {}), ...(contextData ? { context: true } : {}) } };
  }

  if (action === 'draft' || action === 'draft-item') {
    let channel = null, targetThread = null, itemId = null, rest = [];
    if (action === 'draft') {
      const [ch, threadTs, ...tail] = args;
      if (!ch || !threadTs) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
      channel = ch;
      targetThread = threadTs !== '-' && threadTs !== 'null' ? threadTs : null;
      rest = tail;
    } else {
      const [idArg, ...tail] = args;
      if (!idArg) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
      itemId = idArg;
      rest = tail;
    }
    let bodyStdin = false, bodyFile = null;
    const textParts = [];
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--body-stdin') bodyStdin = true;
      else if (rest[i] === '--body-file') {
        if (rest[i + 1] === undefined) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
        bodyFile = rest[++i];
      } else textParts.push(rest[i]);
    }
    const bodyInput = resolveBodyInput(textParts, { bodyStdin, bodyFile }, stdin);
    if (bodyInput.error) return { code: 1, ...(bodyInput.usage ? { usage: true } : {}), output: { ok: false, error: bodyInput.error, ...(bodyInput.path ? { path: bodyInput.path } : {}) } };
    const cleanBody = stripSignature(bodyInput.text, OWNER);
    if (!cleanBody) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
    const secretRule = findSecret(cleanBody);
    if (secretRule) return { code: 2, output: { ok: false, error: 'SECRET_PATTERN', rule: secretRule } };

    let resolvedItemId = null;
    if (action === 'draft-item') {
      let store;
      try {
        store = openItems(path.join(baseDir, 'items.sqlite'), { now });
      } catch {
        return { code: 1, output: { ok: false, error: 'LEDGER_UNAVAILABLE' } };
      }
      try {
        const item = store.get(itemId);
        if (!item) return { code: 1, output: { ok: false, error: 'ITEM_NOT_FOUND' } };
        resolvedItemId = item.id;
        channel = item.channel;
        targetThread = item.channel.startsWith('D') && item.thread_ts === item.message_ts ? null : item.thread_ts;
      } finally {
        store.closeDb();
      }
    }
    if (OWNER.selfDmChannel && channel === OWNER.selfDmChannel) return { code: 1, output: { ok: false, error: 'SELF_DM_FORBIDDEN' } };
    const res = await sendSlackDraft({ fetch: fetchImpl, userToken: TOKEN, channel, threadTs: targetThread, message: cleanBody });
    if (!res.ok) {
      return {
        code: res.error === 'SECRET_PATTERN' ? 2 : 1,
        output: {
          ok: false,
          error: res.error,
          channel,
          ...(targetThread ? { thread_ts: targetThread } : {}),
          ...(resolvedItemId != null ? { item_id: resolvedItemId } : {}),
          ...(res.error === 'ATTACHED_DRAFT_EXISTS' ? { draft_text: cleanBody } : {}),
        },
      };
    }
    return {
      code: 0,
      output: {
        ok: true,
        channel,
        ...(targetThread ? { thread_ts: targetThread } : {}),
        ...(resolvedItemId != null ? { item_id: resolvedItemId } : {}),
        ...(res.channel_link ? { channel_link: res.channel_link } : {}),
      },
    };
  }

  if (action === 'react' || action === 'unreact') {
    const [channel, timestamp, name] = args;
    if (!channel || !timestamp || !name) return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
    const method = action === 'react' ? 'reactions.add' : 'reactions.remove';
    const res = await slackApi(method, { channel, timestamp, name: name.replace(/:/g, '') });
    return { code: 0, output: { ok: res.ok, error: res.error } };
  }

  return { code: 1, usage: true, output: { ok: false, error: 'USAGE' } };
}

if (process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1])) {
  let result;
  try {
    result = await runCli(process.argv.slice(2));
  } catch {
    // 不打印异常内容，避免把请求细节带进输出。
    result = { code: 1, output: { ok: false, error: 'SLACK_REQUEST_FAILED' } };
  }
  if (result.usage) console.error(USAGE);
  console.log(JSON.stringify(result.output));
  process.exitCode = result.code;
}
