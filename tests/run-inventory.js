'use strict';

const { run } = require('node:test');
const { spec } = require('node:test/reporters');
const { join } = require('node:path');
const { withTestClient } = require('./test-database');

async function main() {
  await withTestClient(async () => {});
  // Child processes inherit this flag only after verifying the connected database.
  process.env.ALLOW_COMMITTED_TESTS = '1';
  for (const [file, expected] of [['inventoryMath.test.js', 7], ['inventory.integration.test.js', 12]]) {
    const stream = run({ files: [join(__dirname, file)] });
    let passed = 0;
    let skipped = 0;
    let failed = 0;
    stream.on('test:pass', event => {
      if (event.skip || event.todo) skipped++;
      else passed++;
    });
    stream.on('test:fail', () => failed++);
    for await (const line of stream.compose(spec)) process.stdout.write(line);
    if (passed < expected || failed || skipped) {
      console.error(file, { passed, expectedMinimum: expected, failed, skipped });
      process.exitCode = 1;
    }
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
