import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  DEFAULT_EVENTS,
  buildMeetingSummaryTask,
  createFeishuMeetingWatcher,
  formatDateInZone,
  parseCliJson,
  parseFeishuEvent,
  parseMeetingTimeMs,
  readFeishuMeetingConfig,
} from '../payload/feishu-meeting.mjs';

const silentLogger = { log() {}, error() {}, warn() {} };

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-feishu-meeting-'));
}

function makeFakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.stdinEnded = false;
  const origEnd = child.stdin.end.bind(child.stdin);
  child.stdin.end = (...args) => {
    child.stdinEnded = true;
    return origEnd(...args);
  };
  child.signals = [];
  child.kill = (sig) => {
    child.signals.push(sig);
    child.emit('close', 0);
    return true;
  };
  return child;
}

test('readFeishuMeetingConfig returns null when disabled and applies defaults when enabled', () => {
  assert.equal(readFeishuMeetingConfig({}, '/tmp/base'), null);
  assert.equal(readFeishuMeetingConfig({ feishuMeeting: { enabled: false } }, '/tmp/base'), null);

  const cfg = readFeishuMeetingConfig({
    ledger: { workHours: { timezone: 'Asia/Shanghai' } },
    feishuMeeting: { enabled: true },
  }, '/tmp/base');
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.larkCli, 'lark-cli');
  assert.deepEqual(cfg.events, DEFAULT_EVENTS);
  assert.equal(cfg.pollIntervalMinutes, 30);
  assert.equal(cfg.lookbackDays, 1);
  assert.equal(cfg.minuteFallbackGraceMinutes, 15);
  assert.equal(cfg.timezone, 'Asia/Shanghai');
  assert.equal(cfg.stateFile, path.join('/tmp/base', 'feishu-meetings.json'));
  assert.equal(cfg.agentId, null);
});

test('parseFeishuEvent parses meeting-sourced note and minute events and ignores non-meeting uploads', () => {
  const noteLine = JSON.stringify({
    type: 'vc.note.generated_v1',
    event_id: 'evt_note_1',
    note_id: '7720001',
    note_token: 'fixture_note_doc_001',
    verbatim_token: 'fixture_verbatim_doc_001',
    note_source: { source_type: 'meeting', source_entity_id: '90001' },
  });
  const parsedNote = parseFeishuEvent('vc.note.generated_v1', noteLine);
  assert.deepEqual(parsedNote, {
    meetingId: '90001',
    noteId: '7720001',
    noteToken: 'fixture_note_doc_001',
    verbatimToken: 'fixture_verbatim_doc_001',
    minuteToken: null,
    topic: null,
    startTime: null,
    endTime: null,
    eventId: 'evt_note_1',
    trigger: 'event:vc.note.generated_v1',
  });

  // Non-meeting local upload should be ignored
  const uploadNote = JSON.stringify({
    type: 'vc.note.generated_v1',
    event_id: 'evt_note_2',
    note_id: '7720002',
  });
  assert.equal(parseFeishuEvent('vc.note.generated_v1', uploadNote), null);

  const minuteLine = JSON.stringify({
    type: 'minutes.minute.generated_v1',
    event_id: 'evt_min_1',
    minute_token: 'fixture_minute_001',
    title: 'Weekly Sync',
    minute_source: { source_type: 'meeting', source_entity_id: '90002' },
  });
  const parsedMin = parseFeishuEvent('minutes.minute.generated_v1', minuteLine);
  assert.deepEqual(parsedMin, {
    meetingId: '90002',
    noteId: null,
    noteToken: null,
    verbatimToken: null,
    minuteToken: 'fixture_minute_001',
    topic: 'Weekly Sync',
    startTime: null,
    endTime: null,
    eventId: 'evt_min_1',
    trigger: 'event:minutes.minute.generated_v1',
  });

  assert.equal(parseFeishuEvent('minutes.minute.generated_v1', 'not json'), null);
});

test('parseCliJson strips progress preamble and formatDateInZone / parseMeetingTimeMs respect timezone', () => {
  const out = '[vc +detail] querying 1 meeting_id(s)\n{"ok":true,"data":{"meetings":[]}}';
  assert.deepEqual(parseCliJson(out), { ok: true, data: { meetings: [] } });
  // 2026-12-17T18:00:00Z is 2026-12-18 in Asia/Singapore (UTC+8)
  assert.equal(formatDateInZone(Date.parse('2026-12-17T18:00:00Z'), 'Asia/Singapore'), '2026-12-18');
  assert.equal(parseMeetingTimeMs('2026-12-18 18:28', 'Asia/Singapore'), Date.parse('2026-12-18T10:28:00Z'));
  assert.equal(parseMeetingTimeMs('2026-12-18T10:28:00Z', 'Asia/Singapore'), Date.parse('2026-12-18T10:28:00Z'));
  assert.equal(parseMeetingTimeMs('', 'Asia/Singapore'), null);
});

test('first boot seeds ready meetings without dispatching, leaves in-progress meetings unseeded, and triggers once ready', async () => {
  const dir = makeTempDir();
  try {
    const stateFile = path.join(dir, 'feishu-meetings.json');
    const createdTasks = [];
    let pollStep = 0;

    const runCli = async (_bin, args) => {
      if (args[1] === '+search') {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              has_more: false,
              items: [{ id: 'm_old_ready' }, { id: 'm_ongoing' }],
            },
          }),
          stderr: '',
        };
      }
      if (args[1] === '+detail') {
        pollStep++;
        const meetings = pollStep === 1
          ? [
              { meeting_id: 'm_old_ready', topic: 'Old Standup', note_id: 'n_old', minute_token: '' },
              { meeting_id: 'm_ongoing', topic: 'Live Sync', note_id: '', minute_token: '' },
            ]
          : [
              { meeting_id: 'm_ongoing', topic: 'Live Sync', start_time: '2026-12-18 10:00', end_time: '2026-12-18 10:30', note_id: 'n_live', minute_token: 'fixture_min_live' },
            ];
        return {
          code: 0,
          stdout: `[vc +detail] done\n${JSON.stringify({ ok: true, data: { meetings } })}`,
          stderr: '',
        };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };

    const multica = {
      async createTask(title, description, opts) {
        createdTasks.push({ title, description, opts });
        return { id: '00000000-0000-0000-0000-000000000001', identifier: 'TASK-9999' };
      },
    };

    const settings = readFeishuMeetingConfig({
      feishuMeeting: { enabled: true, stateFile, events: [] },
    }, dir);
    const watcher = createFeishuMeetingWatcher({
      settings,
      multica,
      runCli,
      now: () => Date.parse('2026-12-18T03:00:00Z'),
      logger: silentLogger,
    });

    // Step 1: initial seed skips m_old_ready, does not seed m_ongoing
    const first = await watcher.pollOnce({ seedIfFresh: true });
    assert.equal(first.ok, true);
    assert.equal(first.seeded, 1);
    assert.equal(first.triggered, 0);
    assert.equal(createdTasks.length, 0);

    // Step 2: m_ongoing now has note_id -> triggers once
    const second = await watcher.pollOnce({ seedIfFresh: false });
    assert.equal(second.ok, true);
    assert.equal(second.triggered, 1);
    assert.equal(createdTasks.length, 1);
    assert.equal(createdTasks[0].title, '飞书会议自动总结 · Live Sync (2026-12-18 10:00)');
    assert.deepEqual(createdTasks[0].opts, { allowDuplicate: true });
    assert.match(createdTasks[0].description, /tell-owner/);
    assert.match(createdTasks[0].description, /m_ongoing/);

    // Step 3: third poll skips both
    const third = await watcher.pollOnce({ seedIfFresh: false });
    assert.equal(third.ok, true);
    assert.equal(third.triggered, 0);
    assert.equal(createdTasks.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('realtime event consumers deduplicate across note and minute events and shut down cleanly with SIGTERM', async () => {
  const dir = makeTempDir();
  try {
    const stateFile = path.join(dir, 'feishu-meetings.json');
    fs.writeFileSync(stateFile, JSON.stringify({ version: 1, seededAt: '2026-12-18T00:00:00Z', processed: {} }));

    const spawned = new Map();
    const spawnFn = (_bin, args) => {
      const key = args[2];
      const child = makeFakeChild();
      spawned.set(key, child);
      return child;
    };

    const createdTasks = [];
    const multica = {
      async createTask(title, description) {
        createdTasks.push({ title, description });
        return { id: '00000000-0000-0000-0000-000000000002', identifier: 'TASK-10000' };
      },
    };

    const settings = readFeishuMeetingConfig({
      feishuMeeting: { enabled: true, stateFile, pollIntervalMinutes: 0 },
    }, dir);
    const watcher = createFeishuMeetingWatcher({
      settings,
      multica,
      spawnFn,
      runCli: async () => ({ code: 0, stdout: '{"ok":true,"data":{"has_more":false,"items":[]}}', stderr: '' }),
      now: () => Date.parse('2026-12-18T03:05:00Z'),
      logger: silentLogger,
    });

    await watcher.start();
    assert.equal(spawned.size, 2);
    const noteChild = spawned.get('vc.note.generated_v1');
    const minChild = spawned.get('minutes.minute.generated_v1');

    // Emit note event and minute event for the same meeting_id
    noteChild.stderr.write('[event] ready event_key=vc.note.generated_v1\n');
    noteChild.stdout.write(`${JSON.stringify({
      type: 'vc.note.generated_v1',
      event_id: 'e1',
      note_id: 'n_555',
      note_token: 'fixture_note_555',
      note_source: { source_type: 'meeting', source_entity_id: 'm_555' },
    })}\n`);

    minChild.stdout.write(`${JSON.stringify({
      type: 'minutes.minute.generated_v1',
      event_id: 'e2',
      minute_token: 'fixture_min_555',
      title: 'Design Review',
      minute_source: { source_type: 'meeting', source_entity_id: 'm_555' },
    })}\n`);

    // Allow async dispatch microtasks to settle
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(createdTasks.length, 1);
    assert.match(createdTasks[0].description, /m_555/);

    // Graceful stop sends SIGTERM and closes stdin
    await watcher.stop();
    assert.equal(noteChild.stdinEnded, true);
    assert.deepEqual(noteChild.signals, ['SIGTERM']);
    assert.equal(minChild.stdinEnded, true);
    assert.deepEqual(minChild.signals, ['SIGTERM']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dispatch failure does not mark meeting processed so next poll retries', async () => {
  const dir = makeTempDir();
  try {
    const stateFile = path.join(dir, 'feishu-meetings.json');
    fs.writeFileSync(stateFile, JSON.stringify({ version: 1, seededAt: '2026-12-18T00:00:00Z', processed: {} }));

    let attempts = 0;
    const multica = {
      async createTask() {
        attempts++;
        if (attempts === 1) throw Object.assign(new Error('MULTICA_TIMEOUT'), { code: 'MULTICA_TIMEOUT' });
        return { id: '00000000-0000-0000-0000-000000000003', identifier: 'TASK-10001' };
      },
    };
    const settings = readFeishuMeetingConfig({
      feishuMeeting: { enabled: true, stateFile, pollIntervalMinutes: 0, events: [] },
    }, dir);
    const watcher = createFeishuMeetingWatcher({ settings, multica, logger: silentLogger });

    const first = await watcher.dispatchMeeting({ meetingId: 'm_retry', noteId: 'n_retry', trigger: 'event:vc.note.generated_v1' });
    assert.equal(first.ok, false);

    const second = await watcher.dispatchMeeting({ meetingId: 'm_retry', noteId: 'n_retry', trigger: 'poll:vc+search' });
    assert.equal(second.ok, true);
    assert.equal(attempts, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildMeetingSummaryTask formats prompt with non-bridge instruction and tell-owner delivery', () => {
  const { title, description } = buildMeetingSummaryTask({
    meetingId: '772045',
    topic: 'Sprint Planning',
    noteId: 'n_1',
    minuteToken: 'fixture_min_1',
    trigger: 'event:vc.note.generated_v1',
  });
  assert.equal(title, '飞书会议自动总结 · Sprint Planning');
  assert.match(description, /不是 Slack bridge 对话任务/);
  assert.match(description, /tell-owner/);
  assert.match(description, /772045/);
  assert.match(description, /不下载原始音视频/);

  const withTime = buildMeetingSummaryTask({
    meetingId: '772046',
    topic: 'Sprint Planning',
    startTime: '2026-12-22 09:38',
    noteId: 'n_2',
    trigger: 'poll:vc+search',
  });
  assert.equal(withTime.title, '飞书会议自动总结 · Sprint Planning (2026-12-22 09:38)');
});

test('polling waits during grace window when only minute_token exists, then dispatches immediately once note_id arrives', async () => {
  const dir = makeTempDir();
  try {
    const stateFile = path.join(dir, 'feishu-meetings.json');
    fs.writeFileSync(stateFile, JSON.stringify({ version: 1, seededAt: '2026-12-18T00:00:00Z', processed: {} }));

    let pollStep = 0;
    let currentNow = Date.parse('2026-12-18T10:29:14Z'); // 18:29:14 SG (1m14s after 18:28 end)
    const createdTasks = [];

    const runCli = async (_bin, args) => {
      if (args[1] === '+search') {
        return { code: 0, stdout: JSON.stringify({ ok: true, data: { has_more: false, items: [{ id: 'm_race' }] } }), stderr: '' };
      }
      if (args[1] === '+detail') {
        pollStep++;
        const m = pollStep === 1
          ? { meeting_id: 'm_race', topic: 'Weekly Sync', start_time: '2026-12-18 17:01', end_time: '2026-12-18 18:28', note_id: '', minute_token: 'fixture_min_race' }
          : { meeting_id: 'm_race', topic: 'Weekly Sync', start_time: '2026-12-18 17:01', end_time: '2026-12-18 18:28', note_id: 'n_race', minute_token: 'fixture_min_race' };
        return { code: 0, stdout: JSON.stringify({ ok: true, data: { meetings: [m] } }), stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };

    const multica = {
      async createTask(title, description) {
        createdTasks.push({ title, description });
        return { id: '00000000-0000-0000-0000-000000000010', identifier: 'TASK-10010' };
      },
    };

    const settings = readFeishuMeetingConfig({
      feishuMeeting: { enabled: true, stateFile, events: [], timezone: 'Asia/Singapore', minuteFallbackGraceMinutes: 15 },
    }, dir);
    const watcher = createFeishuMeetingWatcher({ settings, multica, runCli, now: () => currentNow, logger: silentLogger });

    // Poll 1: 1m after meeting ended, only minute_token exists -> skipped
    const r1 = await watcher.pollOnce({ seedIfFresh: false });
    assert.equal(r1.ok, true);
    assert.equal(r1.triggered, 0);
    assert.equal(createdTasks.length, 0);

    // Poll 2: 2m after meeting ended, note_id is ready -> dispatched immediately
    currentNow = Date.parse('2026-12-18T10:30:30Z');
    const r2 = await watcher.pollOnce({ seedIfFresh: false });
    assert.equal(r2.ok, true);
    assert.equal(r2.triggered, 1);
    assert.equal(createdTasks.length, 1);
    assert.match(createdTasks[0].description, /note_id: `n_race`/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('minute-only fallback triggers after grace window and upgrades once when note_id arrives later', async () => {
  const dir = makeTempDir();
  try {
    const stateFile = path.join(dir, 'feishu-meetings.json');
    fs.writeFileSync(stateFile, JSON.stringify({ version: 1, seededAt: '2026-12-18T00:00:00Z', processed: {} }));

    let pollStep = 0;
    const currentNow = Date.parse('2026-12-18T10:50:00Z'); // 18:50 SG (22m after 18:28 end > 15m grace)
    const createdTasks = [];

    const runCli = async (_bin, args) => {
      if (args[1] === '+search') {
        return { code: 0, stdout: JSON.stringify({ ok: true, data: { has_more: false, items: [{ id: 'm_upgrade' }] } }), stderr: '' };
      }
      if (args[1] === '+detail') {
        pollStep++;
        const m = pollStep <= 2
          ? { meeting_id: 'm_upgrade', topic: 'Late Note Sync', start_time: '2026-12-18 17:01', end_time: '2026-12-18 18:28', note_id: '', minute_token: 'fixture_min_up' }
          : { meeting_id: 'm_upgrade', topic: 'Late Note Sync', start_time: '2026-12-18 17:01', end_time: '2026-12-18 18:28', note_id: 'n_late', minute_token: 'fixture_min_up' };
        return { code: 0, stdout: JSON.stringify({ ok: true, data: { meetings: [m] } }), stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };

    const multica = {
      async createTask(title, description) {
        createdTasks.push({ title, description });
        return { id: `00000000-0000-0000-0000-0000000000${createdTasks.length}`, identifier: `TASK-1002${createdTasks.length}` };
      },
    };

    const settings = readFeishuMeetingConfig({
      feishuMeeting: { enabled: true, stateFile, events: [], timezone: 'Asia/Singapore', minuteFallbackGraceMinutes: 15 },
    }, dir);
    const watcher = createFeishuMeetingWatcher({ settings, multica, runCli, now: () => currentNow, logger: silentLogger });

    // Poll 1: past grace window -> minute fallback dispatches
    const r1 = await watcher.pollOnce({ seedIfFresh: false });
    assert.equal(r1.triggered, 1);
    assert.equal(createdTasks.length, 1);

    // Poll 2: still only minute_token -> does not duplicate fallback
    const r2 = await watcher.pollOnce({ seedIfFresh: false });
    assert.equal(r2.triggered, 0);
    assert.equal(createdTasks.length, 1);

    // Poll 3: note_id arrives -> upgrades and dispatches once
    const r3 = await watcher.pollOnce({ seedIfFresh: false });
    assert.equal(r3.triggered, 1);
    assert.equal(createdTasks.length, 2);
    assert.match(createdTasks[1].description, /note_id: `n_late`/);
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(saved.processed.m_upgrade.upgradedFromMinuteFallback, true);
    assert.equal(saved.processed.m_upgrade.noteId, 'n_late');

    // Poll 4: fully processed -> skipped
    const r4 = await watcher.pollOnce({ seedIfFresh: false });
    assert.equal(r4.triggered, 0);
    assert.equal(createdTasks.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('realtime minute event defers dispatch so subsequent note event wins without double-trigger', async () => {
  const dir = makeTempDir();
  try {
    const stateFile = path.join(dir, 'feishu-meetings.json');
    fs.writeFileSync(stateFile, JSON.stringify({ version: 1, seededAt: '2026-12-18T00:00:00Z', processed: {} }));

    const spawned = new Map();
    const spawnFn = (_bin, args) => {
      const child = makeFakeChild();
      spawned.set(args[2], child);
      return child;
    };

    const createdTasks = [];
    const multica = {
      async createTask(title, description) {
        createdTasks.push({ title, description });
        return { id: '00000000-0000-0000-0000-000000000030', identifier: 'TASK-10030' };
      },
    };

    const settings = readFeishuMeetingConfig({
      feishuMeeting: { enabled: true, stateFile, pollIntervalMinutes: 0, minuteFallbackGraceMinutes: 15 },
    }, dir);
    const watcher = createFeishuMeetingWatcher({
      settings,
      multica,
      spawnFn,
      runCli: async () => ({ code: 0, stdout: '{"ok":true,"data":{"has_more":false,"items":[]}}', stderr: '' }),
      logger: silentLogger,
    });

    await watcher.start();
    const noteChild = spawned.get('vc.note.generated_v1');
    const minChild = spawned.get('minutes.minute.generated_v1');

    // Minute event arrives FIRST -> deferred, not dispatched immediately
    minChild.stdout.write(`${JSON.stringify({
      type: 'minutes.minute.generated_v1',
      event_id: 'e_min_first',
      minute_token: 'fixture_min_first',
      title: 'Design Review',
      minute_source: { source_type: 'meeting', source_entity_id: 'm_ev_race' },
    })}\n`);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(createdTasks.length, 0);

    // Note event arrives next -> dispatches immediately and cancels deferred minute fallback
    noteChild.stdout.write(`${JSON.stringify({
      type: 'vc.note.generated_v1',
      event_id: 'e_note_second',
      note_id: 'n_ev_second',
      note_token: 'fixture_note_doc_second',
      note_source: { source_type: 'meeting', source_entity_id: 'm_ev_race' },
    })}\n`);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(createdTasks.length, 1);
    assert.match(createdTasks[0].description, /note_id: `n_ev_second`/);

    await watcher.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
