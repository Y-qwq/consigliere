import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let syntaxFailures = 0;
const tests = ['tests/multica.test.mjs', 'tests/items.test.mjs', 'tests/ledger.test.mjs', 'tests/slack-cli.test.mjs', 'tests/guard.test.mjs', 'tests/feishu-meeting.test.mjs', 'tests/home-tab.test.mjs'];
const files = ['payload/bridge.mjs', 'payload/multica.mjs', 'payload/owner-channel.mjs', 'payload/items.mjs', 'payload/item-cli.mjs', 'payload/slack-cli.mjs', 'payload/guard.mjs', 'payload/guard-cli.mjs', 'payload/feishu-meeting.mjs', 'payload/home-tab.mjs', ...tests, 'tests/run.mjs'];
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', path.join(root, file)], { encoding: 'utf8' });
  if (result.status !== 0) syntaxFailures++;
}
const result = spawnSync(process.execPath, ['--no-warnings', '--test', '--test-reporter=tap', ...tests.map((file) => path.join(root, file))], { encoding: 'utf8', timeout: 60000 });
// Never persist arbitrary subprocess errors or fixture values in the numeric report.
const count = name => Number(result.stdout?.match(new RegExp(`^# ${name} ([0-9.]+)$`, 'm'))?.[1] || 0);
const report = {
  tests: count('tests'), pass: count('pass'), fail: count('fail'),
  cancelled: count('cancelled'), skipped: count('skipped'), todo: count('todo'),
  duration_ms: count('duration_ms'), syntax_checks: files.length, syntax_failures: syntaxFailures,
  exit_code: result.status === 0 && syntaxFailures === 0 && count('tests') > 0 ? 0 : 1,
};
fs.writeFileSync(path.join(root, 'test-report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.exit_code;
