// 助理找 Owner 的通道：Slack 里助理 bot 与 Owner 的私聊（下称 bot 私聊）。
// config.json 的 ledger.ownerChannel 为 "slack_bot"、secrets.json 里有 SLACK_BOT_TOKEN 时才启用；没启用时一律不发，返回 reason: 'off'。
// bridge 与命令行共用：等 Owner 确认或处理的事、办完的事、提醒、每日简报、故障告警都从这里发出。
// 关于某件事的通知记在账本的 notices 表里：主楼维持最新状态卡与操作按钮，thread 内按时间只增不改，保留完整历史。
// Owner 在通知下面回复或点击主楼按钮，bridge 据此把动作归到那件事所在的对话。

// 发出前检查的密钥与凭据格式，与 tools/secret_scan.py 的规则一致，另加 Slack 的 app token。
const SECRET_PATTERNS = [
  ['private-key', /-----BEGIN (?:RSA |DSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{16,}/],
  ['slack-app-token', /\bxapp-[A-Za-z0-9-]{16,}/],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{24,}|github_pat_[A-Za-z0-9_]{30,})/],
  ['provider-token', /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}/],
  ['aws-access-key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['slack-webhook', /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]+/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}/],
  ['bearer-literal', /Bearer [A-Za-z0-9_.-]{30,}/],
  ['credential-url', /https?:\/\/[^\s/"':]+:[^\s/"'@]+@[^\s/"']+/],
];
export function findSecret(text) {
  for (const [rule, pattern] of SECRET_PATTERNS) if (pattern.test(text || '')) return rule;
  return null;
}

export const OWNER_CHANNEL = 'slack_bot';
const LIST_LIMIT = 15;
const WITHHELD_TEXT = '（这里的内容像有密钥或凭据，没有发出；请看原消息或 Multica 任务）';

// 发给 Owner 的消息都用标准 Markdown 写，作为 markdown_text 或 markdown block 交给 Slack 解析。
// Slack 对单个 markdown block / markdown_text 的上限是 12,000 字符，超出的截断并注明。
export const MARKDOWN_LIMIT = 12000;
// 主动发到 bot 私聊主楼的正文超过此阈值时，必须显式提供 --summary（主楼只发摘要，完整内容沉进 thread，防刷屏）。
export const TOP_LEVEL_INLINE_LIMIT = 300;
export const TOP_LEVEL_INLINE_MAX_LINES = 5;
export function isLongForTopLevel(text) {
  const s = String(text ?? '').trim();
  return s.length > TOP_LEVEL_INLINE_LIMIT || s.split('\n').length > TOP_LEVEL_INLINE_MAX_LINES;
}
const fitMarkdown = (text) => (text.length <= MARKDOWN_LIMIT - 50 ? text : `${text.slice(0, MARKDOWN_LIMIT - 50)}\n\n…（太长，后面省略）`);
const oneLine = (s, max = 140) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
// 单行 Markdown 摘要截断：按可见字符数截断，绝不在 [label](url) 的 URL 中间切断导致链接退化成普通文本。
const MD_LINK_RE = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
export function oneLineMarkdown(s, max = 120) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  if (t.replace(MD_LINK_RE, '$1').length <= max) return t;

  let out = '';
  let visible = 0;
  let last = 0;
  const budget = Math.max(1, max - 1);
  let closedWithLinkEllipsis = false;

  const appendPlain = (chunk) => {
    if (!chunk) return false;
    if (visible + chunk.length <= budget) {
      out += chunk;
      visible += chunk.length;
      return false;
    }
    const take = Math.max(0, budget - visible);
    out += chunk.slice(0, take).trimEnd();
    visible = budget;
    return true;
  };

  for (const m of t.matchAll(MD_LINK_RE)) {
    if (appendPlain(t.slice(last, m.index))) break;
    const [full, label, url] = m;
    if (visible + label.length <= budget) {
      out += full;
      visible += label.length;
    } else {
      const take = Math.max(0, budget - visible);
      if (take >= 2) {
        out += `[${label.slice(0, take - 1).trimEnd()}…](${url})`;
        closedWithLinkEllipsis = true;
      }
      visible = budget;
      break;
    }
    last = m.index + full.length;
  }
  if (visible < budget && last < t.length) appendPlain(t.slice(last));
  if ((out.match(/\*\*/g) || []).length % 2 === 1) out += '**';
  if ((out.match(/`/g) || []).length % 2 === 1) out += '`';
  return closedWithLinkEllipsis ? out : `${out}…`;
}
// 摘要、依据是助理写的；像有凭据就不发原文。
const safeText = (s) => (findSecret(s) ? WITHHELD_TEXT : String(s ?? ''));
// 顶层通知兜底纯文本，保持在 Slack chat.update 4,000 字节上限之下。
const fallbackText = (text) => {
  const line = String(text ?? '').split('\n')[0].replace(/\*\*/g, '').trim();
  return oneLine(line || '助理通知', 180);
};

// 超长正文按段落/换行/空格切分，供 thread 续发。
function splitMarkdown(text, limit = MARKDOWN_LIMIT - 200) {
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

// 通知第一行是"图标 状态｜主题"，Slack 的消息列表预览显示的就是这一行，Owner 据此分辨是哪件事（Owner 2026-11-17）。
const HEADS = {
  approval: '🟡 等你确认',
  owner: '🔴 交给你处理',
  withheld: '🔴 回复像有密钥或凭据，没有发出，交给你处理',
  done: '✅ 办完了',
  note: '💬 助理有事找你',
};
const REMIND_HEADS = {
  awaiting_approval: '⏰ 提醒：还在等你确认',
  awaiting_owner: '⏰ 提醒：还在等你处理',
  new: '⏰ 提醒：叫了助理两次都没有结局，需要你看一下',
};
// 正文前的小标题：等确认的是方案，交给 Owner 的是要他处理的事，办完的是结果。
const BODY_LABELS = { approval: '方案', owner: '要你处理', done: '结果', awaiting_approval: '方案', awaiting_owner: '要你处理' };

// 主楼状态卡按事情现在的状态生成的样子：只维持最新状态与一句短摘要，不覆盖 thread 里的历史解释。
function stateOf(item) {
  if (item.status === 'awaiting_approval') return { head: '🟡 等你确认', label: '方案', body: item.summary };
  if (item.status === 'awaiting_owner') return { head: '🔴 交给你处理', label: '要你处理', body: item.summary };
  if (item.status === 'awaiting_requester') return { head: '❓ 在等请求方回答', label: '问了', body: item.question };
  if (item.status === 'in_progress') {
    const head = item.approved_at != null ? '🔵 已确认，在办' : item.outcome === 'semi' ? '🔵 按意见处理中' : '🔵 在办';
    return { head, label: '方案', body: item.summary };
  }
  if (item.status === 'done') return { head: '✅ 已办完', label: '结果', body: item.evidence || item.summary };
  if (item.status === 'stopped') return { head: '⚪ 已停', label: '停在', body: item.evidence };
  return null;
}

// Slack 原生 agent 会话（Agents 页签的会话列表、"Working…" 状态）：一件事在 bot 私聊里的那个 thread 就是一个会话。
// 等 Owner 拍板（含助理在 bot 私聊里追问他）是 suspended；助理在办是 processing（Slack 1 小时没刷新自动回 active）；
// 办完、叫停或在等别人回答是 active，不用 closed：Owner 在 thread 里再说话时这件事还要接着办。
export function sessionStatusOf(item, ownerId) {
  if (!item) return null;
  if (item.status === 'new' || item.status === 'in_progress') return 'processing';
  if (item.status === 'awaiting_approval' || item.status === 'awaiting_owner') return 'suspended';
  if (item.status === 'awaiting_requester') return item.requester === ownerId ? 'suspended' : 'active';
  if (item.status === 'done' || item.status === 'stopped') return 'active';
  return null;
}

// 频道 thread 也可以是 agent 会话，频道里的人都看得到它的状态和标题（Owner 2026-12-02：不限频道）。
// 只在助理在那个 thread 里看得见地干活时建：自动档、Owner 当场交办（bot 加了 :eyes:），或已经用 bot 身份回过话。
// 私聊（D…）里 bot 不在，不建。
export function channelSessionEligible(item) {
  return Boolean(item && item.channel && !item.channel.startsWith('D') && item.thread_ts
    && (item.outcome === 'auto' || item.entry === 'self' || item.reply_as === 'bot'));
}
// 频道里看到的状态：在办 processing；在等请求方回答 suspended（就是在等 thread 里的人）；
// 等 Owner 确认或处理是他私下的事，频道里只显示空闲，不把"等 Owner"公开出去。
export function channelSessionStatusOf(item) {
  if (!item) return null;
  if (item.status === 'new' || item.status === 'in_progress') return 'processing';
  if (item.status === 'awaiting_requester') return 'suspended';
  if (['awaiting_approval', 'awaiting_owner', 'done', 'stopped'].includes(item.status)) return 'active';
  return null;
}

// 同一个会话里几件事的状态取最需要注意的一个，与 Slack 自己合并会话状态的优先级一致。
const SESSION_PRIORITY = ['suspended', 'processing', 'active'];

// 主楼交互按钮：仅在等 Owner 决策或处理时显示；进入在办/终态后自动移除。
function button(text, actionId, value, style = null) {
  return {
    type: 'button',
    text: { type: 'plain_text', text, emoji: true },
    action_id: actionId,
    value: String(value),
    ...(style ? { style } : {}),
  };
}

export function buttonsForItem(item, assistantName = '助理') {
  if (!item) return [];
  if (item.status === 'awaiting_approval') {
    return [
      button('✅ 按方案执行', 'item_approve', item.id, 'primary'),
      button('✏️ 改指令', 'item_revise', item.id),
      button('🙋 我自己来', 'item_takeover', item.id),
      button('❌ 不执行', 'item_reject', item.id, 'danger'),
    ];
  }
  if (item.status === 'awaiting_owner') {
    const name = oneLine(assistantName || '助理', 20);
    return [
      button('✅ 已办完', 'item_resolve', item.id, 'primary'),
      button(`🤖 让 ${name} 办`, 'item_delegate', item.id),
      button(`✏️ 写指示给 ${name}`, 'item_revise', item.id),
      button('⚪ 不用处理', 'item_stop', item.id),
    ];
  }
  return [];
}

const PLAN_STATUSES = new Set(['pending', 'in_progress', 'complete', 'error']);
const PLAN_MAX_TASKS = 50;

function extractRichText(node, out) {
  if (!node || typeof node !== 'object') return;
  if (typeof node.text === 'string') out.push(node.text);
  if (typeof node.url === 'string') out.push(node.url);
  if (Array.isArray(node.elements)) {
    for (const child of node.elements) extractRichText(child, out);
  }
}

// 构造 Slack 原生 Block Kit `plan` 块（type: "plan"，无需额外权限或回调）。
// 每次更新换一个新的 block_id 避免客户端缓存不重绘；同时汇总全部文本供出站密钥扫描。
export function buildPlanBlock(input, { blockId = null } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'INVALID_PLAN', detail: 'plan must be a JSON object' };
  }
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title || title.length > 200) {
    return { error: 'INVALID_PLAN', detail: 'title must be a non-empty string (<= 200 chars)' };
  }
  if (!Array.isArray(input.tasks) || input.tasks.length === 0 || input.tasks.length > PLAN_MAX_TASKS) {
    return { error: 'INVALID_PLAN', detail: `tasks must be an array of 1..${PLAN_MAX_TASKS} items` };
  }
  const seenIds = new Set();
  const tasks = [];
  const scanParts = [title];
  for (let i = 0; i < input.tasks.length; i++) {
    const raw = input.tasks[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { error: 'INVALID_PLAN', detail: `tasks[${i}] must be an object` };
    }
    const taskId = typeof raw.task_id === 'string' ? raw.task_id.trim() : '';
    const taskTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
    const status = typeof raw.status === 'string' ? raw.status.trim() : '';
    if (!taskId) return { error: 'INVALID_PLAN', detail: `tasks[${i}].task_id is required` };
    if (seenIds.has(taskId)) return { error: 'INVALID_PLAN', detail: `duplicate task_id: ${taskId}` };
    seenIds.add(taskId);
    if (!taskTitle) return { error: 'INVALID_PLAN', detail: `tasks[${i}].title is required` };
    if (!PLAN_STATUSES.has(status)) {
      return { error: 'INVALID_PLAN', detail: `tasks[${i}].status must be one of pending|in_progress|complete|error` };
    }
    scanParts.push(taskTitle);
    const task = { task_id: taskId, title: taskTitle, status };
    if (raw.sources !== undefined) {
      if (!Array.isArray(raw.sources)) return { error: 'INVALID_PLAN', detail: `tasks[${i}].sources must be an array` };
      const sources = [];
      for (let j = 0; j < raw.sources.length; j++) {
        const src = raw.sources[j];
        const url = typeof src?.url === 'string' ? src.url.trim() : '';
        const text = typeof src?.text === 'string' ? src.text.trim() : '';
        if (!/^https?:\/\//.test(url) || !text) {
          return { error: 'INVALID_PLAN', detail: `tasks[${i}].sources[${j}] requires http(s) url and non-empty text` };
        }
        sources.push({ type: 'url', url, text });
        scanParts.push(text, url);
      }
      if (sources.length) task.sources = sources;
    }
    if (raw.output !== undefined && raw.output !== null) {
      if (typeof raw.output === 'string') {
        const outText = raw.output.trim();
        if (outText) {
          task.output = {
            type: 'rich_text',
            elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: outText }] }],
          };
          scanParts.push(outText);
        }
      } else if (typeof raw.output === 'object' && raw.output.type === 'rich_text' && Array.isArray(raw.output.elements)) {
        task.output = raw.output;
        extractRichText(raw.output, scanParts);
      } else {
        return { error: 'INVALID_PLAN', detail: `tasks[${i}].output must be a string or rich_text object` };
      }
    }
    tasks.push(task);
  }
  const id = blockId || `plan_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const block = { type: 'plan', block_id: id, title, tasks };
  return {
    block,
    textForSecretScan: `${scanParts.join('\n')}\n${JSON.stringify(block)}`,
  };
}

const CONTAINER_MAX_BLOCKS = 5;
const CONTAINER_MAX_CHILDREN = 10;
const CONTAINER_TITLE_MAX = 150;
// Slack container 的 child_blocks 不支持 markdown / plan / container 等块类型。
const CONTAINER_ALLOWED_CHILDREN = new Set([
  'actions', 'context', 'divider', 'file', 'header', 'image', 'input', 'rich_text', 'section', 'table', 'video',
]);

const EMOJI_SHORTCODE_RE = /(?<![A-Za-z0-9:]):([+-]1|[a-z0-9][a-z0-9_+-]{0,63}):(?![A-Za-z0-9:])/g;

function pushStyledTextWithEmojis(elements, text, style = null) {
  let last = 0;
  for (const m of text.matchAll(EMOJI_SHORTCODE_RE)) {
    if (m.index > last) {
      elements.push(style ? { type: 'text', text: text.slice(last, m.index), style } : { type: 'text', text: text.slice(last, m.index) });
    }
    elements.push({ type: 'emoji', name: m[1] });
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    elements.push(style ? { type: 'text', text: text.slice(last), style } : { type: 'text', text: text.slice(last) });
  }
}

function mergeStyle(base, extra) {
  if (!base && !extra) return null;
  return { ...(base || {}), ...(extra || {}) };
}

function unwrapLinkLabel(rawLabel, inheritedStyle = null) {
  let text = String(rawLabel ?? '');
  let style = inheritedStyle ? { ...inheritedStyle } : null;
  let changed = true;
  while (changed) {
    changed = false;
    let m;
    if ((m = text.match(/^\*\*([^*\n]+)\*\*$/))) {
      text = m[1];
      style = mergeStyle(style, { bold: true });
      changed = true;
    } else if ((m = text.match(/^~~([^~\n]+)~~$/))) {
      text = m[1];
      style = mergeStyle(style, { strike: true });
      changed = true;
    } else if ((m = text.match(/^`([^`\n]+)`$/))) {
      text = m[1];
      style = mergeStyle(style, { code: true });
      changed = true;
    }
  }
  return { text, style };
}

// 把常见行内 Markdown（[label](url)、`code`、**bold**、~~strike~~、:emoji:）转成 Slack rich_text_section elements。
// 支持粗体/删除线内嵌链接、代码、emoji（如 **结论（含 [PR #8003](url)）**），以及链接内嵌样式（如 [**PR #8003**](url)）。
function parseInlineRichText(str, inheritedStyle = null) {
  const input = String(str ?? '');
  const elements = [];
  const tokenRe = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|`([^`\n]+)`|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~/g;
  let last = 0;
  for (const m of input.matchAll(tokenRe)) {
    if (m.index > last) pushStyledTextWithEmojis(elements, input.slice(last, m.index), inheritedStyle);
    if (m[1] !== undefined && m[2] !== undefined) {
      const { text, style } = unwrapLinkLabel(m[1], inheritedStyle);
      elements.push(style ? { type: 'link', url: m[2], text, style } : { type: 'link', url: m[2], text });
    } else if (m[3] !== undefined) {
      elements.push({ type: 'text', text: m[3], style: mergeStyle(inheritedStyle, { code: true }) });
    } else if (m[4] !== undefined) {
      elements.push(...parseInlineRichText(m[4], mergeStyle(inheritedStyle, { bold: true })));
    } else if (m[5] !== undefined) {
      elements.push(...parseInlineRichText(m[5], mergeStyle(inheritedStyle, { strike: true })));
    }
    last = m.index + m[0].length;
  }
  if (last < input.length) pushStyledTextWithEmojis(elements, input.slice(last), inheritedStyle);
  if (elements.length) return elements;
  return [inheritedStyle ? { type: 'text', text: input, style: inheritedStyle } : { type: 'text', text: input }];
}

const INLINE_MARKDOWN_RE = /\[[^\]]+\]\(https?:\/\/[^\s)]+\)|`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|(?<![A-Za-z0-9:]):(?:[+-]1|[a-z0-9][a-z0-9_+-]{0,63}):(?![A-Za-z0-9:])/;

// 把标准 Markdown 转成 Slack 原生 `rich_text` 块：支持段落、标题、无序/有序多级列表、引用块、代码块与行内样式。
// 相比 Slack `markdown` 块，结构化 `rich_text` 不会因中文标点紧贴 `**加粗**` 出现星号外露。
export function buildRichTextBlock(markdown, { blockId = null } = {}) {
  const text = String(markdown ?? '').trim();
  if (!text) return { error: 'INVALID_RICH_TEXT', detail: 'rich_text body must be a non-empty string' };
  const lines = text.split('\n');
  const elements = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    // 围栏代码块
    if (line.trimStart().startsWith('```')) {
      const codeLines = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      elements.push({
        type: 'rich_text_preformatted',
        elements: [{ type: 'text', text: codeLines.join('\n') || ' ' }],
      });
      continue;
    }

    // 引用块（连续 > 行合并）
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      const qEls = [];
      for (let q = 0; q < quoteLines.length; q++) {
        if (q > 0) qEls.push({ type: 'text', text: '\n' });
        if (quoteLines[q]) qEls.push(...parseInlineRichText(quoteLines[q]));
      }
      elements.push({ type: 'rich_text_quote', elements: qEls.length ? qEls : [{ type: 'text', text: ' ' }] });
      continue;
    }

    // 无序 / 有序列表（按同级同样式聚合为 rich_text_list，支持缩进层级 0..4）
    const bulletMatch = line.match(/^(\s*)(?:[-*•])\s+(.*)$/);
    const orderedMatch = !bulletMatch ? line.match(/^(\s*)\d+\.\s+(.*)$/) : null;
    if (bulletMatch || orderedMatch) {
      const style = bulletMatch ? 'bullet' : 'ordered';
      const indent = Math.min(4, Math.floor(((bulletMatch || orderedMatch)[1].length) / 2));
      const listItems = [];
      while (i < lines.length) {
        const bm = style === 'bullet' ? lines[i].match(/^(\s*)(?:[-*•])\s+(.*)$/) : null;
        const om = style === 'ordered' ? lines[i].match(/^(\s*)\d+\.\s+(.*)$/) : null;
        const m = bm || om;
        if (!m) break;
        const curIndent = Math.min(4, Math.floor(m[1].length / 2));
        if (curIndent !== indent) break;
        listItems.push({ type: 'rich_text_section', elements: parseInlineRichText(m[2].trim()) });
        i++;
      }
      elements.push({ type: 'rich_text_list', style, indent, elements: listItems });
      continue;
    }

    // 标题行（# .. ######）转为加粗段落
    const headingMatch = line.match(/^#{1,6}\s+(.*)$/);
    if (headingMatch) {
      const headingEls = parseInlineRichText(headingMatch[1].trim(), { bold: true });
      elements.push({ type: 'rich_text_section', elements: headingEls });
      i++;
      continue;
    }

    // 普通段落（直到空行或特殊块起点）
    const paraLines = [];
    while (
      i < lines.length
      && lines[i].trim()
      && !lines[i].trimStart().startsWith('```')
      && !/^\s*>\s?/.test(lines[i])
      && !/^(\s*)(?:[-*•]|\d+\.)\s+/.test(lines[i])
      && !/^#{1,6}\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    elements.push(buildTextRichSection(paraLines.join('\n')));
  }

  const block = {
    type: 'rich_text',
    block_id: blockId || `rt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    elements,
  };
  return {
    block,
    textForSecretScan: `${text}\n${JSON.stringify(block)}`,
  };
}

function buildTextRichSection(text) {
  const lines = String(text).split('\n');
  const elements = [];
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) elements.push({ type: 'text', text: '\n' });
    if (lines[i]) elements.push(...parseInlineRichText(lines[i]));
  }
  return { type: 'rich_text_section', elements: elements.length ? elements : [{ type: 'text', text: String(text) }] };
}

// 构造 Slack 原生 Block Kit `container` 可折叠容器块（支持单个对象或 1..5 个对象的数组）。
// 每次构造生成新的 block_id 避免客户端缓存不重绘；同时汇总全部文本（含完整 JSON）供出站密钥扫描。
export function buildContainerBlocks(input, { blockIdPrefix = null } = {}) {
  const list = Array.isArray(input) ? input : [input];
  if (list.length === 0 || list.length > CONTAINER_MAX_BLOCKS) {
    return { error: 'INVALID_CONTAINER', detail: `container input must be an object or array of 1..${CONTAINER_MAX_BLOCKS} objects` };
  }
  const blocks = [];
  const scanParts = [];
  const prefix = blockIdPrefix || `cnt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

  for (let i = 0; i < list.length; i++) {
    const raw = list[i];
    const tag = Array.isArray(input) ? `containers[${i}]` : 'container';
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { error: 'INVALID_CONTAINER', detail: `${tag} must be a JSON object` };
    }
    const title = typeof raw.title === 'string' ? raw.title.trim() : '';
    if (!title || title.length > CONTAINER_TITLE_MAX) {
      return { error: 'INVALID_CONTAINER', detail: `${tag}.title must be a non-empty string (<= ${CONTAINER_TITLE_MAX} chars)` };
    }
    let subtitle = null;
    if (raw.subtitle !== undefined && raw.subtitle !== null) {
      if (typeof raw.subtitle !== 'string') {
        return { error: 'INVALID_CONTAINER', detail: `${tag}.subtitle must be a string` };
      }
      const trimmed = raw.subtitle.trim();
      if (trimmed.length > CONTAINER_TITLE_MAX) {
        return { error: 'INVALID_CONTAINER', detail: `${tag}.subtitle must be <= ${CONTAINER_TITLE_MAX} chars` };
      }
      if (trimmed) subtitle = trimmed;
    }

    const rawCollapsible = raw.is_collapsible !== undefined ? raw.is_collapsible : raw.collapsible;
    if (rawCollapsible !== undefined && typeof rawCollapsible !== 'boolean') {
      return { error: 'INVALID_CONTAINER', detail: `${tag}.is_collapsible must be a boolean` };
    }
    const isCollapsible = rawCollapsible !== undefined ? rawCollapsible : true;

    const rawCollapsed = raw.default_collapsed !== undefined ? raw.default_collapsed : raw.collapsed;
    if (rawCollapsed !== undefined && typeof rawCollapsed !== 'boolean') {
      return { error: 'INVALID_CONTAINER', detail: `${tag}.default_collapsed must be a boolean` };
    }
    const defaultCollapsed = rawCollapsed !== undefined ? rawCollapsed : isCollapsible;

    const richElements = [];
    if (raw.text !== undefined && raw.text !== null) {
      if (typeof raw.text !== 'string' || !raw.text.trim()) {
        return { error: 'INVALID_CONTAINER', detail: `${tag}.text must be a non-empty string` };
      }
      richElements.push(buildTextRichSection(raw.text.trim()));
      scanParts.push(raw.text.trim());
    }
    if (raw.items !== undefined && raw.items !== null) {
      if (!Array.isArray(raw.items) || raw.items.length === 0) {
        return { error: 'INVALID_CONTAINER', detail: `${tag}.items must be a non-empty array of strings` };
      }
      const listItems = [];
      for (let j = 0; j < raw.items.length; j++) {
        const entry = typeof raw.items[j] === 'string' ? raw.items[j].trim() : '';
        if (!entry) return { error: 'INVALID_CONTAINER', detail: `${tag}.items[${j}] must be a non-empty string` };
        listItems.push({ type: 'rich_text_section', elements: parseInlineRichText(entry) });
        scanParts.push(entry);
      }
      richElements.push({ type: 'rich_text_list', style: 'bullet', indent: 0, elements: listItems });
    }

    const childBlocks = [];
    if (richElements.length) childBlocks.push({ type: 'rich_text', elements: richElements });

    if (raw.child_blocks !== undefined && raw.child_blocks !== null) {
      if (!Array.isArray(raw.child_blocks)) {
        return { error: 'INVALID_CONTAINER', detail: `${tag}.child_blocks must be an array` };
      }
      for (let j = 0; j < raw.child_blocks.length; j++) {
        const child = raw.child_blocks[j];
        if (!child || typeof child !== 'object' || Array.isArray(child) || typeof child.type !== 'string') {
          return { error: 'INVALID_CONTAINER', detail: `${tag}.child_blocks[${j}] must be a Block Kit object with a type` };
        }
        if (!CONTAINER_ALLOWED_CHILDREN.has(child.type)) {
          return {
            error: 'INVALID_CONTAINER',
            detail: `${tag}.child_blocks[${j}].type '${child.type}' is not supported inside Slack container blocks (use rich_text or section)`,
          };
        }
        childBlocks.push(child);
      }
    }

    if (childBlocks.length === 0) {
      return { error: 'INVALID_CONTAINER', detail: `${tag} requires at least one of text, items, or child_blocks` };
    }
    if (childBlocks.length > CONTAINER_MAX_CHILDREN) {
      return { error: 'INVALID_CONTAINER', detail: `${tag}.child_blocks must have at most ${CONTAINER_MAX_CHILDREN} blocks` };
    }

    scanParts.push(title);
    if (subtitle) scanParts.push(subtitle);
    const block = {
      type: 'container',
      block_id: list.length === 1 ? prefix : `${prefix}_${i}`,
      title: { type: 'plain_text', text: title, emoji: true },
      ...(subtitle ? { subtitle: { type: 'plain_text', text: subtitle, emoji: true } } : {}),
      is_collapsible: isCollapsible,
      ...(isCollapsible ? { default_collapsed: defaultCollapsed } : {}),
      child_blocks: childBlocks,
    };
    blocks.push(block);
  }

  return {
    blocks,
    title: blocks[0].title.text,
    textForSecretScan: `${scanParts.join('\n')}\n${JSON.stringify(blocks)}`,
  };
}

const LINK_BUTTON_MAX = 5;
const LINK_BUTTON_TEXT_MAX = 75;
const LINK_BUTTON_URL_MAX = 3000;
const LINK_BUTTON_STYLES = new Set(['primary', 'danger']);

// 构造 Slack 原生 `actions` 块里的纯外链 URL 按钮（1..5 个，用于报告、预览、Jira、PR 等关键入口）。
// 仅允许 http/https URL，并汇总全部文本与 URL 供出站密钥扫描。
export function buildLinkButtonsBlock(input, { blockId = null } = {}) {
  const rawList = Array.isArray(input) ? input : (input && typeof input === 'object' && Array.isArray(input.buttons) ? input.buttons : null);
  if (!rawList || rawList.length === 0 || rawList.length > LINK_BUTTON_MAX) {
    return { error: 'INVALID_BUTTONS', detail: `buttons input must be an array (or { buttons: [...] }) of 1..${LINK_BUTTON_MAX} items` };
  }
  const elements = [];
  const scanParts = [];
  for (let i = 0; i < rawList.length; i++) {
    const raw = rawList[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { error: 'INVALID_BUTTONS', detail: `buttons[${i}] must be a JSON object` };
    }
    const label = typeof raw.text === 'string' ? raw.text.trim() : '';
    if (!label || label.length > LINK_BUTTON_TEXT_MAX) {
      return { error: 'INVALID_BUTTONS', detail: `buttons[${i}].text must be a non-empty string (<= ${LINK_BUTTON_TEXT_MAX} chars)` };
    }
    const url = typeof raw.url === 'string' ? raw.url.trim() : '';
    if (!url || url.length > LINK_BUTTON_URL_MAX) {
      return { error: 'INVALID_BUTTONS', detail: `buttons[${i}].url must be a non-empty http(s) URL (<= ${LINK_BUTTON_URL_MAX} chars)` };
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      return { error: 'INVALID_BUTTONS', detail: `buttons[${i}].url is not a valid URL` };
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return { error: 'INVALID_BUTTONS', detail: `buttons[${i}].url must use http or https` };
    }
    let style = null;
    if (raw.style !== undefined && raw.style !== null) {
      if (typeof raw.style !== 'string' || !LINK_BUTTON_STYLES.has(raw.style)) {
        return { error: 'INVALID_BUTTONS', detail: `buttons[${i}].style must be 'primary' or 'danger'` };
      }
      style = raw.style;
    }
    scanParts.push(label, url);
    elements.push({
      type: 'button',
      action_id: `link_${i}`,
      text: { type: 'plain_text', text: label, emoji: true },
      url,
      ...(style ? { style } : {}),
    });
  }
  const block = {
    type: 'actions',
    block_id: blockId || `links_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    elements,
  };
  return {
    block,
    firstText: elements[0].text.text,
    textForSecretScan: `${scanParts.join('\n')}\n${JSON.stringify(block)}`,
  };
}

const TABLE_MAX_COLS = 20;
const TABLE_MAX_ROWS = 99; // 加上表头最多 100 行（Slack 原生 table 限制）
const TABLE_ALIGNS = new Set(['left', 'center', 'right']);

// 构造 Slack 原生 Block Kit `table` 块。
// 输入：{ headers: string[], rows: string[][], align?: ('left'|'center'|'right')[] }。
// 单元格含行内 Markdown（链接/加粗/代码/删除线）时自动转为 rich_text 单元格，纯文本用 raw_text。
export function buildTableBlock(input, { blockId = null } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'INVALID_TABLE', detail: 'table input must be a JSON object with headers and rows' };
  }
  const { headers, rows, align } = input;
  if (!Array.isArray(headers) || headers.length === 0 || headers.length > TABLE_MAX_COLS) {
    return { error: 'INVALID_TABLE', detail: `table.headers must be an array of 1..${TABLE_MAX_COLS} strings` };
  }
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > TABLE_MAX_ROWS) {
    return { error: 'INVALID_TABLE', detail: `table.rows must be an array of 1..${TABLE_MAX_ROWS} rows` };
  }
  const cols = headers.length;
  const scanParts = [];
  const toCell = (val, { allowRich = true } = {}) => {
    const s = String(val ?? '').trim();
    const text = s || ' ';
    scanParts.push(text);
    if (allowRich && INLINE_MARKDOWN_RE.test(text)) {
      return {
        type: 'rich_text',
        elements: [{ type: 'rich_text_section', elements: parseInlineRichText(text) }],
      };
    }
    return { type: 'raw_text', text };
  };

  const headerCells = [];
  for (let c = 0; c < cols; c++) {
    if (typeof headers[c] !== 'string' || !headers[c].trim()) {
      return { error: 'INVALID_TABLE', detail: `table.headers[${c}] must be a non-empty string` };
    }
    headerCells.push(toCell(headers[c], { allowRich: false }));
  }

  const slackRows = [headerCells];
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    if (!Array.isArray(row) || row.length !== cols) {
      return { error: 'INVALID_TABLE', detail: `table.rows[${r}] must be an array of ${cols} cells` };
    }
    const cells = [];
    for (let c = 0; c < cols; c++) {
      const cell = row[c];
      if (cell !== null && cell !== undefined && typeof cell !== 'string' && typeof cell !== 'number' && typeof cell !== 'boolean') {
        return { error: 'INVALID_TABLE', detail: `table.rows[${r}][${c}] must be a string, number, or boolean` };
      }
      cells.push(toCell(cell));
    }
    slackRows.push(cells);
  }

  let columnSettings = null;
  if (align !== undefined && align !== null) {
    if (!Array.isArray(align) || align.length !== cols) {
      return { error: 'INVALID_TABLE', detail: `table.align must be an array of ${cols} alignments` };
    }
    columnSettings = [];
    for (let c = 0; c < cols; c++) {
      const a = align[c];
      if (typeof a !== 'string' || !TABLE_ALIGNS.has(a)) {
        return { error: 'INVALID_TABLE', detail: `table.align[${c}] must be 'left', 'center', or 'right'` };
      }
      columnSettings.push({ align: a, is_wrapped: true });
    }
  } else {
    columnSettings = Array.from({ length: cols }, () => ({ is_wrapped: true }));
  }

  const block = {
    type: 'table',
    block_id: blockId || `tbl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    column_settings: columnSettings,
    rows: slackRows,
  };
  return {
    block,
    headerSummary: headers.map((h) => h.trim()).join(' | '),
    textForSecretScan: `${scanParts.join('\n')}\n${JSON.stringify(block)}`,
  };
}

const CONTEXT_TEXT_MAX = 1000;

// 构造 Slack 原生 `context` 底部小字元信息块（支持把 [label](url) 转成 Slack mrkdwn 链接）。
export function buildContextBlock(input, { blockId = null } = {}) {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw || raw.length > CONTEXT_TEXT_MAX) {
    return { error: 'INVALID_CONTEXT', detail: `context must be a non-empty string (<= ${CONTEXT_TEXT_MAX} chars)` };
  }
  const mrkdwn = raw.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<$2|$1>');
  const block = {
    type: 'context',
    block_id: blockId || `ctx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    elements: [{ type: 'mrkdwn', text: mrkdwn }],
  };
  return {
    block,
    textForSecretScan: `${raw}\n${JSON.stringify(block)}`,
  };
}

export function guardActionBlocks(requestId, text) {
  return [
    { type: 'markdown', text: fitMarkdown(text) },
    {
      type: 'actions',
      block_id: `guard_${requestId}`,
      elements: [
        button('✅ 批准生效', 'guard_approve', requestId, 'primary'),
        button('❌ 拒绝', 'guard_reject', requestId, 'danger'),
      ],
    },
  ];
}

export function createOwnerChannel({ fetch, botToken, userToken, ownerId, ownerName = 'the owner', assistantName = '助理', getStore, isEnabled, isSessionsEnabled = () => false }) {
  let knownChannel = null;
  const enabled = () => Boolean(botToken) && Boolean(isEnabled());

  async function api(token, method, body) {
    const res = await fetch(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
    });
    return res.json();
  }
  const botApi = (method, body) => api(botToken, method, body);

  // bot 私聊的频道。第一次用 conversations.open 打开，之后从账本里读。
  async function channel() {
    if (knownChannel) return knownChannel;
    const store = getStore();
    const saved = store?.getMeta('owner_bot_channel');
    if (saved) return (knownChannel = saved);
    const res = await botApi('conversations.open', { users: ownerId });
    const id = res.ok ? res.channel?.id : null;
    if (!id) return null;
    knownChannel = id;
    try { store?.setMeta('owner_bot_channel', id); } catch {}
    return id;
  }

  // 只读查询用表单方式调用；出错返回 null，通知照发，只是少一点信息。
  async function read(token, method, params) {
    if (!token) return null;
    try {
      const res = await fetch(`https://slack.com/api/${method}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
        body: new URLSearchParams(params).toString(),
      });
      const data = await res.json();
      return data.ok ? data : null;
    } catch {
      return null;
    }
  }

  // 原消息的链接用 Owner 的身份取：bot 不在那些频道里。取不到就不带链接。
  async function link(item) {
    const data = await read(userToken, 'chat.getPermalink', { channel: item.channel, message_ts: item.message_ts });
    return data?.permalink || null;
  }

  // 通知第二行的来源：谁、在哪。人名用 Owner 的身份查；频道名由 bot 查（公开频道它看得见），查不到就不写。
  async function source(item) {
    const user = item.requester ? await read(userToken, 'users.info', { user: item.requester }) : null;
    const who = user?.user ? (user.user.real_name || user.user.name || null) : null;
    let where = null;
    if (item.channel.startsWith('D')) where = '私聊';
    else {
      const info = await read(botToken, 'conversations.info', { channel: item.channel });
      const c = info?.channel;
      if (c) where = c.is_mpim ? '多人私聊' : c.name ? `#${c.name}` : null;
    }
    return { who, where };
  }

  async function post(text, { threadTs = null, itemId = null, kind = null, blocks = null, mentionOwner = false } = {}) {
    if (!enabled()) return { sent: false, reason: 'off' };
    if (findSecret(text) || (blocks && findSecret(JSON.stringify(blocks)))) return { sent: false, reason: 'SECRET_PATTERN' };
    let ch, res;
    try {
      ch = await channel();
      if (!ch) return { sent: false, reason: 'OWNER_CHANNEL_UNAVAILABLE' };
      const shouldMention = Boolean(mentionOwner && ownerId);
      // Slack 的 type:"markdown" block 不保证解析 <@U...> 为真正触发通知的 mention，
      // 需用 mrkdwn section block 显式 @ Owner；放在正文末尾保持首行预览仍是状态标题。
      const effectiveBlocks = blocks
        ? blocks
        : shouldMention
          ? [{ type: 'markdown', text: fitMarkdown(text) }, { type: 'section', text: { type: 'mrkdwn', text: `<@${ownerId}>` } }]
          : null;
      const topText = shouldMention ? `${fallbackText(text)} <@${ownerId}>` : fallbackText(text);
      const payload = effectiveBlocks
        ? { channel: ch, text: topText, blocks: effectiveBlocks, ...(threadTs ? { thread_ts: threadTs } : {}), unfurl_links: false, unfurl_media: false }
        : { channel: ch, markdown_text: fitMarkdown(text), ...(threadTs ? { thread_ts: threadTs } : {}), unfurl_links: false, unfurl_media: false };
      res = await botApi('chat.postMessage', payload);
    } catch {
      return { sent: false, reason: 'SLACK_POST_FAILED' };
    }
    if (!res.ok || !res.ts) return { sent: false, reason: res.error || 'SLACK_POST_FAILED' };
    if (itemId != null) {
      try { getStore()?.recordNotice(ch, res.ts, threadTs || res.ts, itemId, kind); } catch {}
    }
    return { sent: true, channel: ch, ts: res.ts };
  }

  async function updateMessage(ch, ts, text, { blocks = null } = {}) {
    if (!enabled()) return { updated: false, reason: 'off' };
    if (findSecret(text) || (blocks && findSecret(JSON.stringify(blocks)))) return { updated: false, reason: 'SECRET_PATTERN' };
    let res;
    try {
      const payload = blocks
        ? { channel: ch, ts, text: fallbackText(text), blocks }
        : { channel: ch, ts, text: fallbackText(text), blocks: [{ type: 'markdown', text: fitMarkdown(text) }] };
      res = await botApi('chat.update', payload);
    } catch {
      return { updated: false, reason: 'SLACK_UPDATE_FAILED' };
    }
    return res.ok ? { updated: true } : { updated: false, reason: res.error || 'SLACK_UPDATE_FAILED' };
  }

  // 主楼极简状态卡：第 1 行"图标 状态｜主题"，第 2 行"谁 · 在哪 · #编号 · 原消息"，第 3 行可选一句话摘要。
  // 正文完整解释发在 thread 第 1 条，后续只增不改，避免状态更新覆盖掉历史上下文。
  async function composeSummary(item, { head, label, body }) {
    const from = await source(item);
    const place = [from.who, from.where].filter(Boolean).join(' · ');
    const topic = oneLine(item.topic || place || item.summary || '', 60);
    const url = await link(item);
    const waiting = ['awaiting_approval', 'awaiting_owner'].includes(item.status);
    const spoke = waiting && Number(getStore()?.getMeta(`owner_spoke:${item.conversation}`)) >= item.arrived_at ? '原 thread 已回复' : null;
    const muted = item.reminded && waiting ? '已静音提醒' : null;
    const meta = [place, `#${item.id}`, spoke, muted, url ? `[原消息](${url})` : null].filter(Boolean).join(' · ');
    const lines = [`**${head}${topic ? `｜${safeText(topic)}` : ''}**`, meta];
    if (body) {
      const snippet = oneLineMarkdown(safeText(body), 120);
      lines.push(label ? `**${label}**：${snippet}` : snippet);
    }
    return lines.join('\n');
  }

  function storedPlanBlock(itemId) {
    const raw = getStore()?.getMeta(`item_plan:${itemId}`);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      const built = buildPlanBlock(parsed);
      if (built.error || findSecret(built.textForSecretScan)) return null;
      return built.block;
    } catch {
      return null;
    }
  }

  function summaryBlocks(item, summaryText) {
    const buttons = buttonsForItem(item, assistantName);
    const planBlock = storedPlanBlock(item.id);
    const blocks = [{ type: 'markdown', text: fitMarkdown(summaryText) }];
    if (planBlock) blocks.push(planBlock);
    if (buttons.length) blocks.push({ type: 'actions', block_id: `item_${item.id}`, elements: buttons });
    return blocks;
  }

  // thread 内不可变详情消息：保留完整正文，永不原地 edit。
  function composeDetail({ head, label, body }) {
    const lines = [`**${head}**`];
    if (body) lines.push('', label ? `**${label}**：${safeText(body)}` : safeText(body));
    return lines.join('\n');
  }

  // 完整通知格式（用于 bot 私聊内回复和私发给 Owner 的交付内容）。
  async function compose(item, { head, label, body }, inBotDm) {
    const from = inBotDm ? { who: null, where: null } : await source(item);
    const place = [from.who, from.where].filter(Boolean).join(' · ');
    const topic = oneLine(item.topic || place || item.summary || '', 60);
    const lines = [`**${head}${topic ? `｜${safeText(topic)}` : ''}**`, [place, `#${item.id}`].filter(Boolean).join(' · ')];
    if (body) lines.push('', label ? `**${label}**：${safeText(body)}` : safeText(body));
    if (!inBotDm) {
      const url = await link(item);
      if (url) lines.push(`[原消息](${url})`);
    }
    return lines.join('\n');
  }

  // 卡内 thread 追加消息时，只有真正需要唤醒主人的类型（延迟提醒、待审批）才显式 @ 主人；
  // note / done / withheld / owner 等不强制 @，减少刷屏打扰。
  const MENTION_ON_THREAD_KINDS = new Set(['remind', 'approval']);

  // 关于一件事的通知：
  // - bot 私聊里交办的事：直接发在那个 thread 里。
  // - 其它事：同一对话若仍有活跃主楼状态卡则复用并追加到该主楼 thread；旧卡下事项全部结单/已停后则新开主楼卡，避免埋进陈年旧楼。
  async function notifyItem(item, kind, text = null, { mention = false } = {}) {
    if (!enabled()) return { sent: false, reason: 'off' };
    let ch;
    try { ch = await channel(); } catch { ch = null; }
    if (!ch) return { sent: false, reason: 'OWNER_CHANNEL_UNAVAILABLE' };
    const inBotDm = item.channel === ch;
    // bot 私聊里交办的事，结果已经由 bot 回在那个 thread 里。
    if (kind === 'done' && inBotDm) return { sent: false, reason: 'not_needed' };
    // 这件事来了之后 Owner 自己在那个对话里说过话：他就在那里协作，办完了不用再私聊告诉他（bridge 记的 owner_spoke）。
    if (kind === 'done' && Number(getStore()?.getMeta(`owner_spoke:${item.conversation}`)) >= item.arrived_at) return { sent: false, reason: 'not_needed' };
    const head = kind === 'remind' ? (REMIND_HEADS[item.status] || '⏰ 提醒') : HEADS[kind];
    const body = kind === 'note' ? text : kind === 'done' ? (item.evidence || item.summary) : kind === 'withheld' ? null : item.summary;
    const label = BODY_LABELS[kind === 'remind' ? item.status : kind];
    const mentionOwner = mention || MENTION_ON_THREAD_KINDS.has(kind);
    if (inBotDm) {
      return post(await compose(item, { head, label, body }, true), { threadTs: item.thread_ts, itemId: item.id, kind, mentionOwner: kind === 'remind' });
    }
    const existing = getStore()?.noticeThread(item.id);
    if (existing?.thread_ts) {
      // Bot 发起的主楼若 Owner 从未回复过 thread，Slack 不会推送普通 thread 回复；仅关键类型或显式 --notify 才 @ 主人。
      return post(composeDetail({ head, label, body }), { threadTs: existing.thread_ts, itemId: item.id, kind, mentionOwner });
    }
    const convHead = getStore()?.conversationHeadNotice?.(item.conversation);
    if (convHead?.ts) {
      // 同一对话仍有活跃主楼状态卡：把本事项详情追加到原主楼 thread，避免同波次反复弹新卡；
      // done 通知不覆盖仍挂着其它未结事项的主楼状态与操作按钮。
      const summaryText = await composeSummary(item, { head, label, body });
      const detail = composeDetail({ head, label, body });
      const chunks = splitMarkdown(detail);
      let firstRes = null;
      for (let i = 0; i < chunks.length; i++) {
        const res = await post(chunks[i], {
          threadTs: convHead.thread_ts,
          itemId: item.id,
          kind: i === 0 ? kind : `${kind}_detail`,
          mentionOwner: i === 0 && mentionOwner,
        });
        if (!res.sent) return res;
        if (!firstRes) firstRes = res;
      }
      if (kind !== 'done') {
        await updateMessage(convHead.channel, convHead.ts, summaryText, { blocks: summaryBlocks(item, summaryText) });
      }
      return { sent: true, channel: convHead.channel, ts: convHead.ts };
    }
    const summaryText = await composeSummary(item, { head, label, body });
    const headRes = await post(summaryText, { itemId: item.id, kind, blocks: summaryBlocks(item, summaryText) });
    if (!headRes.sent) return headRes;
    if (body) {
      // 完整说明追加到 thread 第 1 条，后续状态变更只改主楼，不丢失当时解释。
      const detail = composeDetail({ head, label, body });
      for (const chunk of splitMarkdown(detail)) {
        await post(chunk, { threadTs: headRes.ts, itemId: item.id, kind: `${kind}_detail` });
      }
    }
    return headRes;
  }

  // Owner 要求私发给他的结果：作为 bot 私聊里新的一条发出，第一行"📩 私发给你｜主题"，带原消息的来源和链接。
  // 记成这件事的通知（kind private），Owner 在下面回复就回到这件事所在的对话；状态变了也不改写它。
  // 传入 summary 或正文偏长时，主楼只发极简摘要，完整正文按段发进该主楼的 thread，避免刷屏。
  async function privateText(item, body) {
    return compose(item, { head: '📩 私发给你', label: null, body }, false);
  }
  async function privateHeadText(item, summary) {
    const from = await source(item);
    const place = [from.who, from.where].filter(Boolean).join(' · ');
    const topic = oneLine(item.topic || place || item.summary || '', 60);
    const url = await link(item);
    const meta = [place, `#${item.id}`, url ? `[原消息](${url})` : null].filter(Boolean).join(' · ');
    const lines = [`**📩 私发给你${topic ? `｜${safeText(topic)}` : ''}**`, meta];
    if (summary) lines.push(safeText(summary));
    return lines.join('\n');
  }
  async function postPrivateHead(item, summary, { extraBlocks = null } = {}) {
    const headText = await privateHeadText(item, summary);
    const blocks = extraBlocks?.length ? [{ type: 'markdown', text: fitMarkdown(headText) }, ...extraBlocks] : null;
    return post(headText, { itemId: item.id, kind: 'private', blocks });
  }
  async function sendPrivately(item, body, { summary = null, extraBlocks = null, richText = false } = {}) {
    const cleanSummary = summary ? String(summary).trim() : null;
    if (cleanSummary && findSecret(cleanSummary)) return { sent: false, reason: 'SECRET_PATTERN' };
    if (findSecret(body)) return { sent: false, reason: 'SECRET_PATTERN' };
    if (extraBlocks?.length && findSecret(JSON.stringify(extraBlocks))) return { sent: false, reason: 'SECRET_PATTERN' };
    if (!cleanSummary && isLongForTopLevel(body)) return { sent: false, reason: 'SUMMARY_REQUIRED' };
    const toBodyBlock = (t) => (richText ? buildRichTextBlock(t).block : { type: 'markdown', text: fitMarkdown(t) });
    if (!cleanSummary) {
      const text = await privateText(item, body);
      const blocks = (richText || extraBlocks?.length) ? [toBodyBlock(text), ...(extraBlocks || [])] : null;
      return post(text, { itemId: item.id, kind: 'private', blocks });
    }
    const headRes = await postPrivateHead(item, cleanSummary, { extraBlocks });
    if (!headRes.sent || !body) return headRes;
    const detailTs = [];
    for (const chunk of splitMarkdown(body)) {
      const part = await post(chunk, { threadTs: headRes.ts, itemId: item.id, kind: 'private_detail', blocks: richText ? [toBodyBlock(chunk)] : null });
      if (!part.sent) return { ...headRes, detailTs, detailError: part.reason };
      detailTs.push(part.ts);
    }
    return { ...headRes, detailTs };
  }

  // 把事项状态同步成 Slack agent 会话（没有就由 setStatus 建出来）：
  // - bot 私聊里它的那个 thread（Owner 自己看的列表）；
  // - 助理在频道 thread 里看得见地干活时，那个频道 thread（频道里的人都看得到，口径见 channelSessionStatusOf）。
  // config.json 的 ledger.agentSessions 为 true 时才做。这是附带的展示：做不成只返回原因，不影响通知和记账。
  async function syncSession(item) {
    if (!enabled() || !isSessionsEnabled()) return { synced: false, reason: 'off' };
    let ch = null;
    try { ch = await channel(); } catch {}
    const targets = [];
    // bot 私聊里交办的事，会话就是 Owner 说话的那个 thread；别的事是它的主楼通知 thread，还没通知过就不建。
    const ownerThread = ch ? (item.channel === ch ? item.thread_ts : getStore()?.noticeThread(item.id)?.thread_ts) : null;
    if (ownerThread) {
      targets.push({ channel: ch, threadTs: ownerThread, statusOf: (i) => sessionStatusOf(i, ownerId), counts: () => true, placeholder: true });
    }
    if (item.channel !== ch && channelSessionEligible(item)) {
      targets.push({ channel: item.channel, threadTs: item.thread_ts, statusOf: channelSessionStatusOf, counts: channelSessionEligible, placeholder: false });
    }
    let result = { synced: false, reason: 'not_needed' };
    for (const target of targets) {
      const res = await syncThread(item, target);
      // bot 不在那个频道：这个频道不显示会话，不算失败。
      if (!res.synced && ['not_in_channel', 'channel_not_found', 'not_authorized'].includes(res.reason) && target.channel !== ch) continue;
      if (!res.synced && res.reason !== 'not_needed') return res;
      if (res.synced) result = res;
    }
    return result;
  }

  // 一个 thread 就是一个会话，里面可能挂着几件事（同一 thread 里接着交办、在通知下回复、频道里多次 @Owner）：
  // 状态取最需要注意的那件（等人 > 在办 > 空闲）；
  // 标题优先取该 thread 里最早显式定下的 thread_title（代表整个 thread 在聊什么），未传时回退到第一件事的 topic，不随后来的事来回改。
  async function syncThread(item, { channel: ch, threadTs, statusOf, counts, placeholder }) {
    if (!statusOf(item)) return { synced: false, reason: 'not_needed' };
    try {
      const rawSiblings = getStore()?.threadItems?.(ch, threadTs) || [];
      const allItems = (rawSiblings.some((i) => i.id === item.id) ? rawSiblings.map((i) => (i.id === item.id ? item : i)) : [...rawSiblings, item])
        .sort((a, b) => a.id - b.id);
      const items = allItems.filter(counts);
      if (!items.length) return { synced: false, reason: 'not_needed' };
      const statuses = items.map(statusOf);
      const status = SESSION_PRIORITY.find((s) => statuses.includes(s));
      const first = items[0];
      // bot 私聊里先用摘要或编号占位；频道里只用主题（摘要是写给 Owner 的，编号对别人没意义），没有主题时不带标题，由 Slack 显示默认名。
      // Slack 不收标题里的 `#`：建会话时开头的被去掉、中间的变成 `_`，改名时直接报 invalid_name。发出去前统一去掉。
      const sessionTitle = (t) => oneLine(safeText(t).replace(/#/g, ''), 60).trim() || null;
      const explicitThreadTitle = allItems.find((i) => i.thread_title)?.thread_title || null;
      const desiredSource = explicitThreadTitle || first.topic || null;
      const fallbacks = placeholder ? [String(first.id), sessionTitle(first.summary || String(first.id))] : [];
      const title = desiredSource ? sessionTitle(desiredSource) : fallbacks.at(-1) ?? null;
      const res = await botApi('agents.sessions.setStatus', {
        channel_id: ch, thread_ts: threadTs, status, ...(title ? { title } : {}), initiator_user_id: ownerId,
      });
      if (!res.ok) return { synced: false, reason: res.error || 'SLACK_SESSION_FAILED' };
      // title 只在建会话时生效。建的时候还没有主题、先占位或没带标题（或先用了第一件事的 topic、后来补上了整楼 thread_title）的，再改名一次；
      // 其它标题（已经是最终标题，别的 agent 起的，或有人在 Slack 里改过的）不动。
      // 之前带 `#` 建的会话（`#859` 存成 `859`，`a #1` 存成 `a _1`）：比对时按 Slack 的改法还原，
      // 还原后就是这个主题的，说明是我们自己的标题被 Slack 改坏了，也改成干净的。
      const norm = (t) => String(t ?? '').replace(/(^|\s)[#_]/g, '$1').replace(/#/g, '').replace(/\s+/g, ' ').trim();
      const replaceable = [...fallbacks, ...(explicitThreadTitle && first.topic ? [sessionTitle(first.topic)] : [])].filter(Boolean);
      const ours = !norm(res.title) || norm(res.title) === norm(title) || replaceable.some((f) => norm(f) === norm(res.title));
      if (desiredSource && title && res.title !== title && ours) {
        const renamed = await botApi('agents.sessions.rename', { channel_id: ch, thread_ts: threadTs, title });
        if (!renamed.ok) return { synced: true, status, reason: renamed.error || 'SLACK_SESSION_RENAME_FAILED' };
      }
      return { synced: true, status };
    } catch {
      return { synced: false, reason: 'SLACK_SESSION_FAILED' };
    }
  }

  // 事情的状态变了：只更新主楼状态卡（含按钮），不动 thread 里的历史消息。
  // skipTs 是这次刚发出的主楼，刚发的就是现在的样子，不用再改。
  async function refreshHead(item, { skipTs = null } = {}) {
    if (!enabled()) return { updated: false, reason: 'off' };
    // 每次状态变化都会走到这里（item-cli 的 mark-item、按钮回调、自动结单），会话状态在这里一起跟上。
    await syncSession(item);
    const notice = getStore()?.headNotice(item.id);
    const state = stateOf(item);
    if (!notice || !state || notice.ts === skipTs) return { updated: false, reason: 'not_needed' };
    const summaryText = await composeSummary(item, state);
    return updateMessage(notice.channel, notice.ts, summaryText, { blocks: summaryBlocks(item, summaryText) });
  }

  // 往事项主楼的 thread 追加一条不可变记录（如 Owner 点击按钮批准/拒绝及原因）。没有主楼时跳过。
  async function postThreadNote(item, text, kind = 'action') {
    if (!enabled()) return { sent: false, reason: 'off' };
    const thread = getStore()?.noticeThread(item.id);
    if (!thread?.thread_ts) return { sent: false, reason: 'not_needed' };
    return post(text, { threadTs: thread.thread_ts, itemId: item.id, kind });
  }

  // 拒绝半自动确认时的可选原因弹窗：直接提交即拒绝，填写原因后一并记入 thread 留痕。
  async function openRejectModal(triggerId, item) {
    if (!enabled()) return { ok: false, error: 'off' };
    const topic = oneLine(item.topic || item.summary || `#${item.id}`, 60);
    const view = {
      type: 'modal',
      callback_id: 'item_reject_modal',
      private_metadata: JSON.stringify({ itemId: item.id }),
      title: { type: 'plain_text', text: '不执行此方案' },
      submit: { type: 'plain_text', text: '确认不执行' },
      close: { type: 'plain_text', text: '取消' },
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: `*#${item.id}｜${safeText(topic)}*` } },
        {
          type: 'input',
          block_id: 'reason_block',
          optional: true,
          label: { type: 'plain_text', text: '备注原因（可选，留空直接结束）' },
          element: {
            type: 'plain_text_input',
            action_id: 'reason_input',
            multiline: true,
            placeholder: { type: 'plain_text', text: '留空直接结束；填写原因便于后续回溯' },
          },
        },
      ],
    };
    try {
      const res = await botApi('views.open', { trigger_id: triggerId, view });
      return res.ok ? { ok: true } : { ok: false, error: res.error || 'VIEWS_OPEN_FAILED' };
    } catch {
      return { ok: false, error: 'VIEWS_OPEN_FAILED' };
    }
  }

  // 补充说明 / 前置条件 / 修改方案的弹窗：
  // - awaiting_approval：默认仅让 Siri 按意见改方案或先做准备（不越权放行），也可选「附条件批准放行」；
  // - awaiting_owner：填写前置准备结果或具体指令后交给 Siri 执行。
  async function openReviseModal(triggerId, item) {
    if (!enabled()) return { ok: false, error: 'off' };
    const topic = oneLine(item.topic || item.summary || `#${item.id}`, 60);
    const isApproval = item.status === 'awaiting_approval';
    const blocks = [
      { type: 'section', text: { type: 'mrkdwn', text: `*#${item.id}｜${safeText(topic)}*` } },
      {
        type: 'input',
        block_id: 'note_block',
        label: { type: 'plain_text', text: isApproval ? `告诉 ${oneLine(assistantName, 20)} 怎么改或怎么办` : `给 ${oneLine(assistantName, 20)} 的指示或补充说明` },
        element: {
          type: 'plain_text_input',
          action_id: 'note_input',
          multiline: true,
          placeholder: { type: 'plain_text', text: isApproval ? '例如：cr 没问题就 approve，或先等我开好白名单再发' : '例如：配置我已配好，按这个口径去回复对方' },
        },
      },
    ];
    if (isApproval) {
      const optRevise = { text: { type: 'plain_text', text: '按新指令办（不执行原方案）' }, value: 'revise' };
      const optApprove = { text: { type: 'plain_text', text: '附此条件直接执行原方案' }, value: 'approve' };
      blocks.push({
        type: 'input',
        block_id: 'mode_block',
        label: { type: 'plain_text', text: '下一步' },
        element: {
          type: 'radio_buttons',
          action_id: 'mode_input',
          initial_option: optRevise,
          options: [optRevise, optApprove],
        },
      });
    }
    const view = {
      type: 'modal',
      callback_id: 'item_revise_modal',
      private_metadata: JSON.stringify({ itemId: item.id }),
      title: { type: 'plain_text', text: isApproval ? '改指令 / 补要求' : `写指示给 ${oneLine(assistantName, 16)}` },
      submit: { type: 'plain_text', text: isApproval ? '提交' : `让 ${oneLine(assistantName, 18)} 办` },
      close: { type: 'plain_text', text: '取消' },
      blocks,
    };
    try {
      const res = await botApi('views.open', { trigger_id: triggerId, view });
      return res.ok ? { ok: true } : { ok: false, error: res.error || 'VIEWS_OPEN_FAILED' };
    } catch {
      return { ok: false, error: 'VIEWS_OPEN_FAILED' };
    }
  }

  // 每日简报：主楼只发 1 行计数摘要；thread 只展开未结待办（单条摘要收紧到 70 字），已归档组只保留计数不展开。
  // 没有未结待办时只发主楼一行，不开空 thread；什么都没有也发一句，Owner 据此知道通道和 bridge 都还活着。
  async function postBrief(date, brief) {
    const byStatus = (status) => brief.open.filter((item) => item.status === status);
    const openGroups = [
      ['等你处理', byStatus('awaiting_owner')],
      ['等你确认', byStatus('awaiting_approval')],
      ['正在处理', byStatus('in_progress')],
      ['在等请求方回答', byStatus('awaiting_requester')],
      ['还没有结局', byStatus('new')],
    ];
    const archivedGroups = [
      ['助理自动办完', brief.autoDone],
      ['已结（外面已有结果）', brief.resolved],
      ['知会', brief.fyi],
      ['你确认后执行的', brief.approved],
    ];
    const openCounts = openGroups.filter(([, items]) => items.length).map(([title, items]) => `${title} ${items.length}`);
    const archivedCounts = archivedGroups.filter(([, items]) => items.length).map(([title, items]) => `${title} ${items.length}`);
    if (brief.ownerReplied) archivedCounts.push(`自回私聊 ${brief.ownerReplied}`);
    const counts = [...openCounts, ...archivedCounts];
    if (!counts.length) return post(`📋 **每日简报 ${date}**：没有需要你看的事。`);

    if (!openCounts.length) return post(`📋 **每日简报 ${date}** · ${counts.join(' · ')}`);

    const headText = `📋 **每日简报 ${date}** · ${counts.join(' · ')}（明细见 thread）`;
    const headRes = await post(headText);
    if (!headRes.sent) return headRes;

    const detailLines = [`📋 **每日简报明细 ${date}**`];
    for (const [title, items] of openGroups) {
      if (!items.length) continue;
      detailLines.push('', `**${title}** ${items.length}`);
      for (const item of items.slice(0, LIST_LIMIT)) {
        const raw = oneLine(item.summary || item.evidence, 70);
        const url = await link(item);
        const topic = item.topic ? `**${safeText(oneLine(item.topic, 50))}**：` : '';
        detailLines.push(`- #${item.id} ${topic}${raw ? safeText(raw) : '（没有摘要）'}${url ? ` [原消息](${url})` : ''}`);
      }
      if (items.length > LIST_LIMIT) detailLines.push(`…另有 ${items.length - LIST_LIMIT} 件`);
    }
    if (archivedCounts.length) detailLines.push('', `**已归档**：${archivedCounts.join(' · ')}`);

    const detailText = detailLines.join('\n');
    const detailTs = [];
    for (const chunk of splitMarkdown(detailText)) {
      const part = await post(chunk, { threadTs: headRes.ts });
      if (part.sent) detailTs.push(part.ts);
    }
    return { ...headRes, detailTs };
  }

  // bot 私聊里交办的事，由 bot 回在那个 thread 里；可选附带原生 plan 进度块。
  async function replyInBotDm(item, text, { blocks = null } = {}) {
    return post(text, { threadTs: item.thread_ts, blocks });
  }

  function defaultPlanHeader(plan) {
    const tasks = plan.tasks || [];
    const total = tasks.length;
    const done = tasks.filter((t) => t.status === 'complete').length;
    const errored = tasks.filter((t) => t.status === 'error');
    if (errored.length) return `⚠️ **步骤异常**｜${oneLine(safeText(errored[0].title), 60)}（已完成 ${done}/${total}）`;
    if (total > 0 && done === total) return `✅ **步骤已全部完成**（${total}/${total}）`;
    const active = tasks.filter((t) => t.status === 'in_progress');
    if (active.length === 1) return `🔵 **处理中**｜正在执行：${oneLine(safeText(active[0].title), 60)}（${done}/${total}）`;
    if (active.length > 1) return `🔵 **处理中**｜并行推进 ${active.length} 项（已完成 ${done}/${total}）`;
    if (done > 0) return `🔵 **处理中**｜已完成 ${done}/${total} 步`;
    return `🔵 **已接手，开始推进**（共 ${total} 步）`;
  }

  // 在 Bot 私聊主楼卡片（或 bot 私聊交办 thread）原地设置或清空 Slack 原生 `plan` 进度块。
  // Bot 私聊交办 thread 下，上方自动附一行 Markdown 状态说明（传了 text 用自定义文案，未传按步骤状态自动生成）。
  async function setItemPlan(item, planInput, { text = null } = {}) {
    if (!enabled()) return { updated: false, reason: 'off' };
    const store = getStore();
    if (!store) return { updated: false, reason: 'LEDGER_UNAVAILABLE' };
    let ch;
    try { ch = await channel(); } catch { ch = null; }
    if (!ch) return { updated: false, reason: 'OWNER_CHANNEL_UNAVAILABLE' };
    const planKey = `item_plan:${item.id}`;
    const msgKey = `item_plan_msg:${item.id}`;
    if (planInput === null) {
      store.setMeta(planKey, '');
      if (item.channel === ch) {
        const existingTs = store.getMeta(msgKey);
        if (!existingTs) return { updated: true, cleared: true };
        const up = await updateMessage(ch, existingTs, '⚪ **进度条已清除**');
        if (!up.updated && up.reason !== 'message_not_found') {
          return { updated: false, reason: up.reason };
        }
        store.setMeta(msgKey, '');
        return { updated: true, cleared: true, channel: ch, ts: existingTs };
      }
      const res = await refreshHead(item);
      return { ...res, cleared: true };
    }
    const built = buildPlanBlock(planInput);
    if (built.error) return { updated: false, reason: built.error, detail: built.detail };
    const cleanText = typeof text === 'string' && text.trim() ? text.trim() : null;
    const scanText = cleanText ? `${cleanText}\n${built.textForSecretScan}` : built.textForSecretScan;
    const rule = findSecret(scanText);
    if (rule) return { updated: false, reason: 'SECRET_PATTERN', rule };
    store.setMeta(planKey, JSON.stringify(planInput));
    if (item.channel === ch) {
      const headerText = cleanText || defaultPlanHeader(planInput);
      const dmBlocks = [{ type: 'markdown', text: fitMarkdown(headerText) }, built.block];
      const existingTs = store.getMeta(msgKey);
      if (existingTs) {
        const up = await updateMessage(ch, existingTs, headerText, { blocks: dmBlocks });
        if (up.updated) return { updated: true, channel: ch, ts: existingTs };
        if (!['message_not_found', 'cant_update_message'].includes(up.reason)) {
          return { updated: false, reason: up.reason };
        }
      }
      const sent = await post(headerText, { threadTs: item.thread_ts, itemId: item.id, kind: 'plan', blocks: dmBlocks });
      if (!sent.sent) return { updated: false, reason: sent.reason };
      store.setMeta(msgKey, sent.ts);
      return { updated: true, channel: sent.channel, ts: sent.ts };
    }
    const refreshed = await refreshHead(item);
    if (refreshed.updated) return { updated: true, channel: ch, ts: store.noticeThread(item.id)?.thread_ts || null };
    return refreshed;
  }

  // Owner 交办的一句（bot 私聊里说的、频道里 @Siri 或 @自己）已经交给助理：由 bot 在那条消息上加 :eyes:，让 Owner 知道收到了。
  // 已经有了算成功；bot 不在那个会话里时返回 Slack 的错误（not_in_channel、channel_not_found），由调用方跳过。
  async function acknowledge(item) {
    if (!enabled()) return { added: false, reason: 'off' };
    try {
      const res = await botApi('reactions.add', { channel: item.channel, timestamp: item.message_ts, name: 'eyes' });
      if (res.ok || res.error === 'already_reacted') return { added: true };
      return { added: false, reason: res.error || 'SLACK_REACTION_FAILED' };
    } catch {
      return { added: false, reason: 'SLACK_REACTION_FAILED' };
    }
  }

  // 事情结掉或叫停：去掉助理加过的 :eyes:（账本的 eyes_by）。谁加的谁去掉：bot 加的用 bot 的身份，user 是以 Owner 的账号加的。
  // Owner 自己加的没有记录，不碰。已经没有了算去掉。返回 removed；reason 为 not_needed（助理没加过）或去不掉的原因。
  async function removeEyes(item) {
    if (!item.eyes_by) return { removed: false, reason: 'not_needed' };
    const token = item.eyes_by === 'bot' ? botToken : userToken;
    if (!token) return { removed: false, reason: item.eyes_by === 'bot' ? 'BOT_UNAVAILABLE' : 'USER_TOKEN_MISSING' };
    let res;
    try {
      res = await api(token, 'reactions.remove', { channel: item.channel, timestamp: item.message_ts, name: 'eyes' });
    } catch {
      return { removed: false, reason: 'SLACK_REACTION_FAILED' };
    }
    if (!res.ok && res.error !== 'no_reaction') return { removed: false, reason: res.error || 'SLACK_REACTION_FAILED' };
    try { getStore()?.setEyes(item.id, null); } catch {}
    return { removed: true };
  }

  // 别人私聊 bot 时回的一句：这是 Owner 的个人助理，要用请找 Owner。只发到对方和 bot 的那个私聊。
  async function declineOther(otherChannel) {
    if (!enabled()) return { sent: false, reason: 'off' };
    try {
      const res = await botApi('chat.postMessage', {
        channel: otherChannel,
        text: `Hi, this is ${ownerName}'s personal agent, and only ${ownerName} can use it. If you'd like to use it, please contact <@${ownerId}>.`,
      });
      return res.ok ? { sent: true, ts: res.ts } : { sent: false, reason: res.error || 'SLACK_POST_FAILED' };
    } catch {
      return { sent: false, reason: 'SLACK_POST_FAILED' };
    }
  }

  // 别人 @Siri 时，由 bot 在那条消息上加 :x:：Siri 只为 Owner 服务，不接。bot 不在那个会话里时返回 Slack 的错误，由调用方跳过。
  async function markDeclined(otherChannel, ts) {
    if (!enabled()) return { added: false, reason: 'off' };
    try {
      const res = await botApi('reactions.add', { channel: otherChannel, timestamp: ts, name: 'x' });
      if (res.ok || res.error === 'already_reacted') return { added: true };
      return { added: false, reason: res.error || 'SLACK_REACTION_FAILED' };
    } catch {
      return { added: false, reason: 'SLACK_REACTION_FAILED' };
    }
  }

  // 不挂在事项上的一条（例行任务的知会、规则改动、等批准的申请）。
  // detail 给了时：text 作为极简主楼发出去，detail 拆段发进该消息的 thread（避免长篇报告刷屏）。
  async function tell(text, { threadTs = null, blocks = null, detail = null } = {}) {
    if (detail && findSecret(detail)) return { sent: false, reason: 'SECRET_PATTERN' };
    const headRes = await post(text, { threadTs, blocks });
    if (!headRes.sent || !detail) return headRes;
    const detailTs = [];
    for (const chunk of splitMarkdown(detail)) {
      const part = await post(chunk, { threadTs: headRes.ts });
      if (!part.sent) return { ...headRes, detailTs, detailError: part.reason };
      detailTs.push(part.ts);
    }
    return { ...headRes, detailTs };
  }

  return {
    enabled, channel, notifyItem, refreshHead, syncSession, postThreadNote, openRejectModal, openReviseModal, updateMessage,
    privateText, privateHeadText, postPrivateHead, sendPrivately, postBrief, replyInBotDm, setItemPlan, acknowledge, removeEyes, declineOther, markDeclined,
    tell, alert: (text) => post(`⚠️ **故障**｜${text}`),
  };
}

export const SLACK_MCP_ENDPOINT = 'https://mcp.slack.com/mcp';

async function parseMcpPayload(res) {
  const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
  const raw = await res.text();
  if (!raw.trim()) return null;
  if (ct.includes('text/event-stream')) {
    const lines = raw.split(/\r?\n/);
    let last = null;
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const body = line.slice(5).trim();
      if (!body || body === '[DONE]') continue;
      try { last = JSON.parse(body); } catch {}
    }
    return last;
  }
  try { return JSON.parse(raw); } catch { return null; }
}

function normalizeDraftError(rawText) {
  const s = String(rawText || '');
  if (/attached_draft_exists/i.test(s)) return 'ATTACHED_DRAFT_EXISTS';
  if (/not_in_channel/i.test(s)) return 'NOT_IN_CHANNEL';
  if (/channel_not_found/i.test(s)) return 'CHANNEL_NOT_FOUND';
  if (/missing_scope/i.test(s)) return 'MISSING_SCOPE';
  if (/unauthorized|invalid_auth|token_revoked|not_authed/i.test(s)) return 'MCP_UNAUTHORIZED';
  return 'DRAFT_FAILED';
}

// 经 Slack 官方 MCP（https://mcp.slack.com/mcp）写入原生客户端草稿（slack_send_message_draft）。
// 直接复用现有 SLACK_USER_TOKEN（xoxp），零额外依赖；撞上同频道旧草稿占位时返回规范化错误码 ATTACHED_DRAFT_EXISTS。
export async function sendSlackDraft({
  fetch = globalThis.fetch,
  userToken,
  channel,
  threadTs = null,
  message,
  endpoint = SLACK_MCP_ENDPOINT,
} = {}) {
  const clean = String(message || '').trim();
  if (!clean) return { ok: false, error: 'EMPTY_DRAFT' };
  if (!channel) return { ok: false, error: 'CHANNEL_REQUIRED' };
  const secretRule = findSecret(clean);
  if (secretRule) return { ok: false, error: 'SECRET_PATTERN', rule: secretRule };
  if (!userToken) return { ok: false, error: 'USER_TOKEN_MISSING' };

  const baseHeaders = {
    Authorization: `Bearer ${userToken}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  try {
    const initRes = await fetch(endpoint, {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'slack-draft-client', version: '1.0.0' },
        },
      }),
    });
    if (!initRes.ok) {
      return { ok: false, error: initRes.status === 401 || initRes.status === 403 ? 'MCP_UNAUTHORIZED' : `MCP_INIT_HTTP_${initRes.status}` };
    }
    const sid = initRes.headers?.get?.('mcp-session-id') || null;
    const callHeaders = sid ? { ...baseHeaders, 'mcp-session-id': sid } : baseHeaders;
    const args = { channel_id: channel, message: clean };
    if (threadTs) args.thread_ts = threadTs;
    const callRes = await fetch(endpoint, {
      method: 'POST',
      headers: callHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'slack_send_message_draft', arguments: args },
      }),
    });
    if (!callRes.ok) {
      return { ok: false, error: callRes.status === 401 || callRes.status === 403 ? 'MCP_UNAUTHORIZED' : `MCP_CALL_HTTP_${callRes.status}` };
    }
    const rpc = await parseMcpPayload(callRes);
    if (!rpc) return { ok: false, error: 'MCP_INVALID_RESPONSE' };
    if (rpc.error) return { ok: false, error: normalizeDraftError(rpc.error.message || JSON.stringify(rpc.error)) };
    const result = rpc.result || {};
    const textContent = Array.isArray(result.content)
      ? result.content.filter((c) => c && typeof c.text === 'string').map((c) => c.text).join('\n').trim()
      : '';
    let parsed = null;
    if (textContent) {
      try { parsed = JSON.parse(textContent); } catch {}
    }
    if (result.isError === true
      || parsed?.ok === false
      || typeof parsed?.error === 'string'
      || /\b(attached_draft_exists|not_in_channel|channel_not_found|failed_to_create_draft|missing_scope)\b/i.test(textContent)) {
      return { ok: false, error: normalizeDraftError(parsed?.error || textContent) };
    }
    const linkMatch = textContent.match(/https:\/\/app\.slack\.com\/client\/[^\s"'<>]+/);
    const channelLink = (typeof parsed?.channel_link === 'string' && parsed.channel_link) || (linkMatch ? linkMatch[0] : null);
    return {
      ok: true,
      channel,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      ...(channelLink ? { channel_link: channelLink } : {}),
    };
  } catch {
    return { ok: false, error: 'MCP_REQUEST_FAILED' };
  }
}
