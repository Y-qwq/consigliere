import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// bridge 调用 Multica 命令行的那一层：参数、正文、输出的解析和失败的归类。命令行换成替身，不起子进程。
const here = path.dirname(fileURLToPath(import.meta.url));
const { readMulticaConfig, createMultica } = await import(pathToFileURL(path.join(here, '..', 'payload', 'multica.mjs')));

const AGENT = '0fa4e000-0000-4000-8000-00000000a11c';
const SETTINGS = { cli: '/fake/bin/multica', profile: 'fake-profile', workspaceId: 'fake-workspace', agentId: AGENT };

test('the Multica settings need the command line, profile, workspace and an agent id; nothing is guessed', () => {
  assert.deepEqual(readMulticaConfig({ multica: SETTINGS }), { ...SETTINGS, agentName: 'Siri' });
  for (const missing of ['cli', 'profile', 'workspaceId', 'agentId']) {
    assert.equal(readMulticaConfig({ multica: { ...SETTINGS, [missing]: '' } }), null, missing);
  }
  assert.equal(readMulticaConfig({ multica: { ...SETTINGS, agentId: 'Siri' } }), null, 'the agent is named by its id');
  assert.equal(readMulticaConfig({}), null);
});

test('a task is created for Siri with the description on stdin, and a comment names Siri so it is woken', async () => {
  const calls = [];
  const run = async (file, args, input) => {
    calls.push({ file, args, input });
    if (args[5] === 'create') return { code: 0, stdout: JSON.stringify({ id: '00000000-0000-4000-8000-000000000001', identifier: 'SIRI-1' }) };
    return { code: 0, stdout: 'Comment added to issue 00000000-0000-4000-8000-000000000001.\n{"id":"c1"}' };
  };
  const mc = createMultica({ ...SETTINGS, agentName: 'Siri' }, run);
  assert.deepEqual(await mc.createTask('synthetic title', 'synthetic description'), { id: '00000000-0000-4000-8000-000000000001', identifier: 'SIRI-1' });
  assert.deepEqual(calls[0].args, ['--profile', 'fake-profile', '--workspace-id', 'fake-workspace',
    'issue', 'create', '--title', 'synthetic title', '--assignee-id', AGENT, '--description-stdin', '--output', 'json']);
  assert.equal(calls[0].input, 'synthetic description');
  assert.equal(calls[0].file, '/fake/bin/multica');
  await mc.createTask('synthetic dup', 'desc', { allowDuplicate: true });
  assert.deepEqual(calls[1].args, ['--profile', 'fake-profile', '--workspace-id', 'fake-workspace',
    'issue', 'create', '--title', 'synthetic dup', '--assignee-id', AGENT, '--description-stdin', '--output', 'json', '--allow-duplicate']);
  await mc.comment('00000000-0000-4000-8000-000000000001', `${mc.mention} synthetic`);
  assert.equal(calls[2].input, `[@Siri](mention://agent/${AGENT}) synthetic`);
});

test('a comment can be added to the running turn; the result says what the platform did with it, and a blocked one is sent again as a normal comment', async () => {
  const TASK = '00000000-0000-4000-8000-000000000001';
  const calls = [];
  const outcomes = [];
  const run = async (file, args, input) => {
    calls.push({ args, input });
    const status = outcomes.shift();
    const body = status === undefined ? { id: 'c1' } : { id: 'c1', trigger_outcomes: [{ target_type: 'agent', target_id: 'someone-else', status: 'queued' }, { target_type: 'agent', target_id: AGENT, status }] };
    return { code: 0, stdout: JSON.stringify(body) };
  };
  const mc = createMultica({ ...SETTINGS, agentName: 'Siri' }, run);
  outcomes.push('steered');
  assert.deepEqual(await mc.comment(TASK, 'synthetic', { steer: true }), { status: 'steered' });
  assert.deepEqual(calls[0].args.slice(4), ['issue', 'comment', 'add', TASK, '--content-stdin', '--output', 'json', '--steer-active']);
  outcomes.push('queued');
  assert.deepEqual(await mc.comment(TASK, 'synthetic', { steer: true }), { status: 'queued' });
  outcomes.push('blocked', 'queued');
  assert.deepEqual(await mc.comment(TASK, 'synthetic again', { steer: true }), { status: 'resent' });
  assert.ok(!calls[3].args.includes('--steer-active'), 'the second try is a normal comment');
  assert.equal(calls[3].input, 'synthetic again');
  assert.deepEqual(await mc.comment(TASK, 'synthetic'), { status: null }, 'without the option nothing is added and an older command line without outcomes still works');
  assert.ok(!calls[4].args.includes('--steer-active'));
});

test('a task has an active run when the run list is not empty; anything that is not a list is a failure', async () => {
  const TASK = '00000000-0000-4000-8000-000000000001';
  const outputs = ['[]', 'a line of text first\n[{"id":"r1","status":"running"}]', '{"runs":[]}'];
  const calls = [];
  const mc = createMultica(SETTINGS, async (file, args) => { calls.push(args); return { code: 0, stdout: outputs.shift() }; });
  assert.equal(await mc.hasActiveRun(TASK), false);
  assert.equal(await mc.hasActiveRun(TASK), true);
  assert.deepEqual(calls[0].slice(4), ['issue', 'runs', TASK, '--active', '--output', 'json']);
  await assert.rejects(() => mc.hasActiveRun(TASK), { code: 'MULTICA_BAD_OUTPUT' });
});

test('a task that no longer exists is told apart from a failure, and neither carries the command output', async () => {
  const outputs = [
    { code: 1, stdout: '', stderr: 'The requested resource was not found. token xoxp-fake' },
    { code: 1, stdout: '', stderr: 'active duplicate issue exists. token xoxp-fake' },
    { code: 1, stdout: '', stderr: 'connection refused to https://fake.invalid with token xoxp-fake' },
    { code: null, stdout: '', stderr: '', timedOut: true },
    { code: 0, stdout: 'no json here', stderr: '' },
  ];
  const mc = createMultica(SETTINGS, async () => outputs.shift());
  const codes = [];
  for (let i = 0; i < 5; i++) {
    try { await mc.getTask('00000000-0000-4000-8000-000000000001'); } catch (err) { codes.push(err.code); assert.ok(!err.message.includes('xoxp')); }
  }
  assert.deepEqual(codes, ['MULTICA_NOT_FOUND', 'MULTICA_DUPLICATE', 'MULTICA_FAILED', 'MULTICA_TIMEOUT', 'MULTICA_BAD_OUTPUT']);
});
