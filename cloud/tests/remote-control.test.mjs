import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  now,
  privateTokens,
  settled,
  startRemote,
  until,
} from './remote-harness.mjs';

const publicKey = `BA${'x'.repeat(85)}`;
const phoneKey = (phoneId = crypto.randomUUID()) => ({
  phoneId,
  phoneName: 'Synthetic phone',
  publicKey,
  proof: 'a'.repeat(64),
});
function shutdown(laptop, phoneId, change = {}) {
  const issuedAt = change.issuedAt ?? now();
  return {
    requestId: crypto.randomUUID(),
    phoneId,
    deviceId: laptop.deviceId,
    action: 'shutdown',
    mode: 'normal',
    issuedAt,
    expiresAt: issuedAt + 120,
    signature: 'c2lnbmF0dXJl',
    ...change,
  };
}
async function pair(remote, laptop) {
  const { uid, device } = laptop;
  const pairingId = crypto.randomUUID();
  const phone = phoneKey();
  const steps = [
    await remote.send(uid, 'POST', '/v1/remote/pairings', {
      device,
      body: { pairingId },
    }),
    await remote.send(uid, 'POST', `/v1/remote/pairings/${pairingId}/phone`, {
      body: phone,
    }),
    await remote.send(uid, 'POST', `/v1/remote/pairings/${pairingId}/result`, {
      device,
      body: { accepted: true },
    }),
  ];
  assert.deepEqual(
    steps.map(({ status, state }) => [status, state]),
    [
      [200, 'open'],
      [200, 'submitted'],
      [200, 'accepted'],
    ],
  );
  return phone.phoneId;
}
const report = (requestId, state, extra = {}) => ({
  type: 'state',
  requestId,
  state,
  testMode: true,
  ...extra,
});

test('pairs a phone, delivers its request, and reports each step', async (t) => {
  const remote = await startRemote(t);
  const alice = await remote.laptop('alice');
  const socket = await remote.connect('alice', alice.device);
  assert.equal(socket.status, 101);
  const phoneId = await pair(remote, alice);
  const offered = await until(() =>
    socket.messages.find(({ type }) => type === 'pairing'),
  );
  assert.equal(offered.phone.phoneId, phoneId);
  assert.equal(offered.phone.publicKey, publicKey);

  const request = shutdown(alice, phoneId);
  const created = await remote.send('alice', 'POST', '/v1/remote/requests', {
    body: request,
  });
  assert.equal(created.status, 200);
  assert.equal(created.state, 'waiting');
  assert.equal(created.laptopConnected, true);
  const delivered = await until(() =>
    socket.messages.find(({ type }) => type === 'request'),
  );
  assert.deepEqual(delivered.request, request);

  for (const state of ['countdown', 'shutting_down', 'blocked']) {
    socket.send(report(request.requestId, state));
    await until(() =>
      socket.messages.some(
        (message) => message.type === 'ack' && message.state === state,
      ),
    );
    const read = await remote.send(
      'alice',
      'GET',
      `/v1/remote/requests/${request.requestId}`,
    );
    assert.equal(read.state, state);
    assert.equal(read.testMode, true);
  }
  const forced = shutdown(alice, phoneId, { mode: 'force' });
  assert.equal(
    (
      await remote.send('alice', 'POST', '/v1/remote/requests', {
        body: forced,
      })
    ).status,
    200,
  );
});

test('each side can use only its own routes', async (t) => {
  const remote = await startRemote(t);
  const alice = await remote.laptop('alice');
  const id = crypto.randomUUID();
  for (const [method, path, body] of [
    ['POST', '/v1/remote/pairings', { pairingId: id }],
    ['POST', `/v1/remote/pairings/${id}/result`, { accepted: true }],
    ['DELETE', `/v1/remote/phones/${id}`],
    ['GET', '/v1/remote/connect'],
  ]) {
    const phone = await remote.send('alice', method, path, { body });
    assert.deepEqual(
      [phone.status, phone.code],
      [403, 'DEVICE_REQUIRED'],
      path,
    );
    const forged = await remote.send('alice', method, path, {
      body,
      device: '0'.repeat(64),
    });
    assert.equal(forged.status, 403, path);
  }
  const plain = await remote.send('alice', 'GET', '/v1/remote/connect', {
    device: alice.device,
  });
  assert.deepEqual([plain.status, plain.code], [426, 'WEBSOCKET_REQUIRED']);
  assert.equal(
    (await remote.send('alice', 'GET', '/v1/remote/unknown')).status,
    404,
  );
  // The existing rule for every other write from a phone is unchanged.
  const upload = await remote.send('alice', 'POST', '/v1/sync/snapshots', {
    body: {},
  });
  assert.deepEqual([upload.status, upload.code], [403, 'DEVICE_REQUIRED']);
});

test('private access tokens cannot reach remote control', async (t) => {
  const remote = await startRemote(t);
  for (const secret of Object.values(privateTokens)) {
    const headers = { Authorization: `Bearer ${secret}` };
    const read = (path) => remote.send('alice', 'GET', path, { headers });
    assert.equal((await read('/v1/projects')).status, 200);
    assert.equal(
      (await read(`/v1/remote/requests/${crypto.randomUUID()}`)).status,
      401,
    );
  }
});

test('accounts cannot see or affect each other', async (t) => {
  const remote = await startRemote(t);
  const [alice, bob] = [
    await remote.laptop('alice'),
    await remote.laptop('bob'),
  ];
  const socket = await remote.connect('bob', bob.device);
  const phoneId = await pair(remote, alice);
  const request = shutdown(alice, phoneId);
  await remote.send('alice', 'POST', '/v1/remote/requests', { body: request });

  const read = await remote.send(
    'bob',
    'GET',
    `/v1/remote/requests/${request.requestId}`,
  );
  assert.deepEqual([read.status, read.code], [404, 'REQUEST_NOT_FOUND']);
  const target = await remote.send('bob', 'POST', '/v1/remote/requests', {
    body: shutdown(alice, phoneId),
  });
  assert.equal(target.status, 409);
  const borrowed = await remote.send('bob', 'POST', '/v1/remote/requests', {
    body: shutdown(bob, phoneId),
  });
  assert.deepEqual([borrowed.status, borrowed.code], [403, 'PHONE_NOT_PAIRED']);
  socket.send(report(request.requestId, 'cancelled'));
  assert.deepEqual(await settled(socket), []);
  assert.equal((await remote.connect('bob', alice.device)).status, 403);
});

test('only paired phones can send, and removing one stops it', async (t) => {
  const remote = await startRemote(t);
  const alice = await remote.laptop('alice');
  const send = (phoneId) =>
    remote.send('alice', 'POST', '/v1/remote/requests', {
      body: shutdown(alice, phoneId),
    });
  assert.equal((await send(crypto.randomUUID())).code, 'PHONE_NOT_PAIRED');
  const phoneId = await pair(remote, alice);
  const waiting = await send(phoneId);
  assert.equal(waiting.status, 200);
  for (let attempt = 0; attempt < 2; attempt++)
    assert.equal(
      (
        await remote.send('alice', 'DELETE', `/v1/remote/phones/${phoneId}`, {
          device: alice.device,
        })
      ).status,
      200,
    );
  const read = await remote.send(
    'alice',
    'GET',
    `/v1/remote/requests/${waiting.requestId}`,
  );
  assert.deepEqual([read.state, read.reason], ['rejected', 'unknown_phone']);
  assert.equal((await send(phoneId)).code, 'PHONE_NOT_PAIRED');
  assert.deepEqual(
    await settled(await remote.connect('alice', alice.device)),
    [],
  );
});

test('a pairing works once, for five minutes, and only when accepted', async (t) => {
  const remote = await startRemote(t);
  const alice = await remote.laptop('alice');
  const { device } = alice;
  const open = async () => {
    const pairingId = crypto.randomUUID();
    await remote.send('alice', 'POST', '/v1/remote/pairings', {
      device,
      body: { pairingId },
    });
    return `/v1/remote/pairings/${pairingId}`;
  };
  const submit = (path, body) =>
    remote.send('alice', 'POST', `${path}/phone`, { body });

  const first = await open();
  const phone = phoneKey();
  assert.equal((await submit(first, phone)).status, 200);
  assert.equal((await submit(first, phone)).status, 200, 'a retry is safe');
  assert.equal((await submit(first, phoneKey())).code, 'PAIRING_USED');
  const rejected = await remote.send('alice', 'POST', `${first}/result`, {
    device,
    body: { accepted: false },
  });
  assert.equal(rejected.state, 'rejected');
  assert.equal((await remote.send('alice', 'GET', first)).state, 'rejected');
  const flipped = await remote.send('alice', 'POST', `${first}/result`, {
    device,
    body: { accepted: true },
  });
  assert.equal(flipped.code, 'PAIRING_CONFLICT');
  assert.equal(
    (
      await remote.send('alice', 'POST', '/v1/remote/requests', {
        body: shutdown(alice, phone.phoneId),
      })
    ).code,
    'PHONE_NOT_PAIRED',
  );

  const abandoned = await open();
  const latest = await open();
  assert.equal((await submit(abandoned, phoneKey())).status, 404);
  const early = await remote.send('alice', 'POST', `${latest}/result`, {
    device,
    body: { accepted: true },
  });
  assert.equal(early.code, 'PAIRING_CONFLICT');
  await remote.clock(301);
  assert.equal((await submit(latest, phoneKey())).code, 'PAIRING_EXPIRED');
  assert.equal((await remote.send('alice', 'GET', latest)).state, 'expired');
});

test('limits how many phones can be paired', async (t) => {
  const remote = await startRemote(t);
  const alice = await remote.laptop('alice');
  for (let count = 0; count < 5; count++) await pair(remote, alice);
  await assert.rejects(pair(remote, alice), /PHONE_LIMIT|409/);
});

test('allows one active request, repeats safely, and refuses altered copies', async (t) => {
  const remote = await startRemote(t);
  const alice = await remote.laptop('alice');
  const phoneId = await pair(remote, alice);
  const request = shutdown(alice, phoneId);
  const send = (body) =>
    remote.send('alice', 'POST', '/v1/remote/requests', { body });
  assert.equal((await send(request)).status, 200);
  assert.equal((await send(request)).status, 200);
  assert.equal(
    (await send({ ...request, mode: 'force' })).code,
    'REQUEST_CONFLICT',
  );
  assert.equal((await send(shutdown(alice, phoneId))).code, 'REQUEST_ACTIVE');
  const socket = await remote.connect('alice', alice.device);
  assert.equal(
    (await settled(socket)).filter(({ type }) => type === 'request').length,
    1,
  );
  socket.send(report(request.requestId, 'rejected', { reason: 'busy' }));
  await until(() => socket.messages.some(({ type }) => type === 'ack'));
  assert.equal((await send(shutdown(alice, phoneId))).status, 200);
});

test('delivers a request after reconnecting in time and expires it otherwise', async (t) => {
  const remote = await startRemote(t);
  const alice = await remote.laptop('alice');
  const phoneId = await pair(remote, alice);
  const request = shutdown(alice, phoneId);
  const created = await remote.send('alice', 'POST', '/v1/remote/requests', {
    body: request,
  });
  assert.equal(created.laptopConnected, false);
  const inTime = await remote.connect('alice', alice.device);
  await until(() => inTime.messages.some(({ type }) => type === 'request'));

  await remote.clock(130);
  const late = await remote.connect('alice', alice.device);
  assert.deepEqual(await settled(late), []);
  const read = await remote.send(
    'alice',
    'GET',
    `/v1/remote/requests/${request.requestId}`,
  );
  assert.equal(read.state, 'expired');
});

test('refuses requests from a phone whose clock is wrong', async (t) => {
  const remote = await startRemote(t);
  const alice = await remote.laptop('alice');
  const phoneId = await pair(remote, alice);
  for (const difference of [-121, 60]) {
    const response = await remote.send('alice', 'POST', '/v1/remote/requests', {
      body: shutdown(alice, phoneId, { issuedAt: now() + difference }),
    });
    assert.deepEqual([response.status, response.code], [422, 'CLOCK_SKEW']);
  }
});

test('ignores impossible, unknown, malformed, and oversized laptop messages', async (t) => {
  const remote = await startRemote(t);
  const alice = await remote.laptop('alice');
  const phoneId = await pair(remote, alice);
  const request = shutdown(alice, phoneId);
  await remote.send('alice', 'POST', '/v1/remote/requests', { body: request });
  const socket = await remote.connect('alice', alice.device);
  const expected = [
    [report(request.requestId, 'shutting_down'), 'STATE_CONFLICT'],
    [report(crypto.randomUUID(), 'countdown'), 'REQUEST_NOT_FOUND'],
    ['{', 'INVALID_INPUT'],
    [{ type: 'state' }, 'INVALID_INPUT'],
    [' '.repeat(5000), 'INVALID_INPUT'],
  ];
  for (const [message] of expected) socket.send(message);
  const errors = await until(() => {
    const found = socket.messages.filter(({ type }) => type === 'error');
    return found.length === expected.length && found;
  });
  assert.deepEqual(
    errors.map(({ code }) => code),
    expected.map(([, code]) => code),
  );
  assert.equal(
    (
      await remote.send(
        'alice',
        'GET',
        `/v1/remote/requests/${request.requestId}`,
      )
    ).state,
    'waiting',
  );
});

test('a new connection replaces the old one', async (t) => {
  const remote = await startRemote(t);
  const alice = await remote.laptop('alice');
  const phoneId = await pair(remote, alice);
  const old = await remote.connect('alice', alice.device);
  const current = await remote.connect('alice', alice.device);
  assert.equal(await old.closeCode(), 4000);
  await remote.send('alice', 'POST', '/v1/remote/requests', {
    body: shutdown(alice, phoneId),
  });
  await until(() => current.messages.some(({ type }) => type === 'request'));
  assert.deepEqual(old.messages, []);
});

test('nothing is delivered after the sign-in for a connection expires', async (t) => {
  const remote = await startRemote(t);
  const alice = await remote.laptop('alice');
  const phoneId = await pair(remote, alice);
  const socket = await remote.connect('alice', alice.device, 60);
  await remote.clock(61);
  const created = await remote.send('alice', 'POST', '/v1/remote/requests', {
    body: shutdown(alice, phoneId, { issuedAt: now() + 20 }),
  });
  assert.equal(created.laptopConnected, false);
  await remote.alarm(alice.workspaceId);
  assert.equal(await socket.closeCode(), 4001);
  assert.deepEqual(socket.messages, []);
});

test('replacing the laptop closes its connection and removes its phones', async (t) => {
  const remote = await startRemote(t);
  const first = await remote.laptop('alice');
  const phoneId = await pair(remote, first);
  const old = await remote.connect('alice', first.device);
  const second = await remote.laptop('alice', first);
  assert.notEqual(second.deviceId, first.deviceId);
  const stale = await remote.send('alice', 'POST', '/v1/remote/requests', {
    body: shutdown(first, phoneId),
  });
  assert.deepEqual([stale.status, stale.code], [409, 'LAPTOP_REPLACED']);
  assert.equal(await old.closeCode(), 4000);
  assert.deepEqual(old.messages, []);
  const unpaired = await remote.send('alice', 'POST', '/v1/remote/requests', {
    body: shutdown(second, phoneId),
  });
  assert.equal(unpaired.code, 'PHONE_NOT_PAIRED');
  assert.equal((await remote.connect('alice', first.device)).status, 403);
});

test('an idle connection hibernates and still delivers a request', async (t) => {
  const remote = await startRemote(t);
  const alice = await remote.laptop('alice');
  const phoneId = await pair(remote, alice);
  const socket = await remote.connect('alice', alice.device);
  await remote.hibernate(alice.workspaceId);
  const request = shutdown(alice, phoneId);
  const created = await remote.send('alice', 'POST', '/v1/remote/requests', {
    body: request,
  });
  assert.equal(created.laptopConnected, true);
  await until(() => socket.messages.some(({ type }) => type === 'request'));
  await remote.hibernate(alice.workspaceId);
  socket.send(report(request.requestId, 'countdown'));
  await until(() => socket.messages.some(({ type }) => type === 'ack'));
  assert.equal(socket.isOpen(), true);
});

test('shows when the laptop drops off and when a step goes quiet', async (t) => {
  const remote = await startRemote(t);
  const alice = await remote.laptop('alice');
  const phoneId = await pair(remote, alice);
  const socket = await remote.connect('alice', alice.device);
  const request = shutdown(alice, phoneId);
  await remote.send('alice', 'POST', '/v1/remote/requests', { body: request });
  const read = () =>
    remote.send('alice', 'GET', `/v1/remote/requests/${request.requestId}`);
  socket.send(report(request.requestId, 'countdown'));
  await until(() => socket.messages.some(({ type }) => type === 'ack'));
  const counting = await read();
  assert.deepEqual([counting.active, counting.laptopConnected], [true, true]);

  socket.drop();
  for (let attempt = 0; (await read()).laptopConnected; attempt++)
    assert.ok(attempt < 100, 'the laptop still looks connected');
  await remote.clock(91);
  const quiet = await read();
  assert.deepEqual([quiet.state, quiet.active], ['countdown', false]);
  const next = await remote.send('alice', 'POST', '/v1/remote/requests', {
    body: shutdown(alice, phoneId, { issuedAt: now() + 91 }),
  });
  assert.deepEqual([next.status, next.active], [200, true]);
});

test('deletes finished requests and old pairings after a day', async (t) => {
  const remote = await startRemote(t);
  const alice = await remote.laptop('alice');
  const phoneId = await pair(remote, alice);
  const request = shutdown(alice, phoneId);
  const path = `/v1/remote/requests/${request.requestId}`;
  await remote.send('alice', 'POST', '/v1/remote/requests', { body: request });
  await remote.clock(3600);
  await remote.alarm(alice.workspaceId);
  assert.equal((await remote.send('alice', 'GET', path)).status, 200);
  await remote.clock(86_400 + 60);
  await remote.alarm(alice.workspaceId);
  assert.equal((await remote.send('alice', 'GET', path)).status, 404);
});

test('remote control has its own rate limit', async (t) => {
  const remote = await startRemote(t, { limit: 8 });
  await remote.laptop('alice');
  const path = `/v1/remote/requests/${crypto.randomUUID()}`;
  const codes = [];
  for (let count = 0; count < 9; count++)
    codes.push((await remote.send('alice', 'GET', path)).status);
  assert.equal(codes.at(-1), 429);
  assert.equal((await remote.send('alice', 'GET', '/v1/projects')).status, 200);
});
