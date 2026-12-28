import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { handlePrePush } from './pre-push.mjs';

const ZERO_SHA = '0'.repeat(40);
const LOCAL_SHA = '1'.repeat(40);
const REMOTE_SHA = '2'.repeat(40);

function update(localRef, localSha, remoteRef, remoteSha) {
  return `${localRef} ${localSha} ${remoteRef} ${remoteSha}\n`;
}

function runHook(input) {
  const messages = [];
  const exitCode = handlePrePush(input, {
    reportError: (message) => messages.push(message),
  });
  return { exitCode, messages };
}

test('allows ordinary pushes without running any checks', () => {
  const inputs = [
    '',
    update(
      'refs/heads/feature/work',
      LOCAL_SHA,
      'refs/heads/feature/work',
      REMOTE_SHA,
    ),
    update(
      'refs/heads/feature/new',
      LOCAL_SHA,
      'refs/heads/feature/new',
      ZERO_SHA,
    ),
    update('(delete)', ZERO_SHA, 'refs/heads/feature/old', REMOTE_SHA),
    update('(delete)', ZERO_SHA, 'refs/tags/v1.0.0', REMOTE_SHA),
  ];

  for (const input of inputs) {
    assert.deepEqual(runHook(input), { exitCode: 0, messages: [] });
  }
});

test('blocks deletion of the remote main branch, even in a mixed push', () => {
  const deletion = update('(delete)', ZERO_SHA, 'refs/heads/main', REMOTE_SHA);
  const ordinary = update(
    'refs/heads/feature/work',
    LOCAL_SHA,
    'refs/heads/feature/work',
    REMOTE_SHA,
  );

  for (const input of [deletion, ordinary + deletion]) {
    assert.deepEqual(runHook(input), {
      exitCode: 1,
      messages: [
        'Push blocked: deleting the protected remote main branch is not allowed.',
      ],
    });
  }
});

test('the installed shell hook delegates its stdin to the ref-aware handler', async () => {
  const hook = await readFile(
    new URL('../../.githooks/pre-push', import.meta.url),
    'utf8',
  );

  assert.match(hook, /scripts\/git\/pre-push\.mjs/);
  assert.doesNotMatch(hook, /\bdirname\b/);
});

test('the push hook runs no checks and the release runs the complete suite', async () => {
  const [handler, release] = await Promise.all([
    readFile(new URL('./pre-push.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../release/build-release.mjs', import.meta.url), 'utf8'),
  ]);

  assert.doesNotMatch(handler, /ci:local/);
  assert.match(release, /\['run', 'ci:local'\]/);
});
