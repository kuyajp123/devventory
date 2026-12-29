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

  for (const [state, extra] of [
    ['countdown', {}],
    ['shutting_down', {}],
    ['blocked', { reason: 'locked' }],
  ]) {
    socket.send(report(request.requestId, state, extra));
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
    assert.equal(read.reason, extra.reason ?? null);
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

const readPhone = (remote, uid, phoneId) =>
  remote.send(uid, 'GET', `/v1/remote/phones/${phoneId}`);

test('a phone can ask whether the laptop is connected', async (t) => {
  const remote = await startRemote(t);
  const alice = await remote.laptop('alice');
  const phoneId = await pair(remote, alice);
  const read = () => readPhone(remote, 'alice', phoneId);
  assert.deepEqual(await read(), {
    status: 200,
    code: undefined,
    protocolVersion: 1,
    phoneId,
    laptopConnected: false,
  });

  const socket = await remote.connect('alice', alice.device);
  const connected = await read();
  assert.deepEqual([connected.status, connected.laptopConnected], [200, true]);

  socket.drop();
  for (let attempt = 0; (await read()).laptopConnected; attempt++)
    assert.ok(attempt < 100, 'the laptop still looks connected');
  assert.equal((await read()).status, 200);
});

test('only a paired phone can ask about the connection', async (t) => {
  const remote = await startRemote(t);
  await remote.send('alice', 'POST', '/v1/workspaces', { body: {} });
  const early = await readPhone(remote, 'alice', crypto.randomUUID());
  assert.deepEqual([early.status, early.code], [409, 'LAPTOP_REQUIRED']);

  const alice = await remote.laptop('alice');
  await remote.connect('alice', alice.device);
  const phoneId = await pair(remote, alice);
  const refused = async (id) => {
    const { status, code, laptopConnected } = await readPhone(
      remote,
      'alice',
      id,
    );
    assert.deepEqual(
      [status, code, laptopConnected],
      [403, 'PHONE_NOT_PAIRED', undefined],
    );
  };
  await refused(crypto.randomUUID());
  assert.equal((await readPhone(remote, 'alice', phoneId)).status, 200);
  await remote.send('alice', 'DELETE', `/v1/remote/phones/${phoneId}`, {
    device: alice.device,
  });
  await refused(phoneId);
});

test('another account cannot read a phone or its connection', async (t) => {
  const remote = await startRemote(t);
  const [alice, bob] = [
    await remote.laptop('alice'),
    await remote.laptop('bob'),
  ];
  const alicePhone = await pair(remote, alice);
  const bobPhone = await pair(remote, bob);
  await remote.connect('alice', alice.device);

  const other = await readPhone(remote, 'bob', alicePhone);
  assert.deepEqual([other.status, other.code], [403, 'PHONE_NOT_PAIRED']);
  assert.equal(other.laptopConnected, undefined);
  const own = await readPhone(remote, 'bob', bobPhone);
  assert.deepEqual([own.status, own.laptopConnected], [200, false]);
  assert.equal(
    (await readPhone(remote, 'alice', alicePhone)).laptopConnected,
    true,
  );
});

test('asking about the connection changes nothing', async (t) => {
  const remote = await startRemote(t);
  const alice = await remote.laptop('alice');
  const phoneId = await pair(remote, alice);
  const socket = await remote.connect('alice', alice.device);
  for (let attempt = 0; attempt < 3; attempt++)
    assert.equal((await readPhone(remote, 'alice', phoneId)).status, 200);
  assert.deepEqual(await settled(socket), []);

  // A request made by reading would block this one as REQUEST_ACTIVE.
  const request = shutdown(alice, phoneId);
  const path = `/v1/remote/requests/${request.requestId}`;
  const created = await remote.send('alice', 'POST', '/v1/remote/requests', {
    body: request,
  });
  assert.equal(created.status, 200);
  assert.equal((await readPhone(remote, 'alice', phoneId)).status, 200);
  assert.deepEqual(await remote.send('alice', 'GET', path), created);
  assert.deepEqual(
    (await settled(socket)).map(({ type }) => type),
    ['request'],
  );
});

// A shutdown request whose phone and laptop are ready, and what each can do.
async function requested(t, { connected = true } = {}) {
  const remote = await startRemote(t);
  const alice = await remote.laptop('alice');
  const phoneId = await pair(remote, alice);
  const connect = () => remote.connect('alice', alice.device);
  const socket = connected ? await connect() : undefined;
  const request = shutdown(alice, phoneId);
  const path = `/v1/remote/requests/${request.requestId}`;
  const created = await remote.send('alice', 'POST', '/v1/remote/requests', {
    body: request,
  });
  return {
    remote,
    socket,
    connect,
    created,
    path,
    id: request.requestId,
    read: () => remote.send('alice', 'GET', path),
    cancel: () => remote.send('alice', 'POST', `${path}/cancel`, { body: {} }),
    again: () =>
      remote.send('alice', 'POST', '/v1/remote/requests', {
        body: shutdown(alice, phoneId),
      }),
    // Waits until the server has answered the report.
    async report(state, extra, from = socket) {
      from.send(report(request.requestId, state, extra));
      await until(() =>
        from.messages.some(
          (message) => message.type === 'ack' && message.state === state,
        ),
      );
    },
  };
}
const cancels = async (connection) =>
  (await settled(connection)).filter(({ type }) => type === 'cancel');

test('a phone sees the time left and can cancel the countdown', async (t) => {
  const { id, socket, created, read, cancel, report } = await requested(t);
  assert.deepEqual(
    [created.canCancel, created.millisecondsLeft],
    [false, null],
  );
  await report('countdown', { millisecondsLeft: 42_000 });
  const counting = await read();
  assert.equal(counting.canCancel, true);
  assert.ok(
    counting.millisecondsLeft > 30_000 && counting.millisecondsLeft <= 42_000,
    String(counting.millisecondsLeft),
  );

  // Only the laptop can say that it stopped.
  for (let attempt = 0; attempt < 2; attempt++) {
    const asked = await cancel();
    assert.deepEqual([asked.status, asked.state], [200, 'countdown']);
  }
  assert.deepEqual((await cancels(socket))[0], {
    type: 'cancel',
    requestId: id,
  });
  await report('cancelled');
  const { state, active, canCancel, millisecondsLeft } = await read();
  assert.deepEqual(
    [state, active, canCancel, millisecondsLeft],
    ['cancelled', false, false, null],
  );
});

test('a request the laptop never got is cancelled at once', async (t) => {
  const { created, connect, cancel, again } = await requested(t, {
    connected: false,
  });
  assert.equal(created.canCancel, true);
  const cancelled = await cancel();
  assert.deepEqual(
    [cancelled.state, cancelled.active, cancelled.canCancel],
    ['cancelled', false, false],
  );
  assert.equal((await cancel()).state, 'cancelled');
  assert.deepEqual(await settled(await connect()), []);
  assert.equal((await again()).status, 200);
});

test('a cancel is kept until the laptop can act on it', async (t) => {
  const { id, socket, connect, cancel, report } = await requested(t);
  // The laptop has the request, but has not said that it is counting.
  assert.equal((await cancel()).state, 'waiting');
  assert.deepEqual(await cancels(socket), []);
  await report('countdown', { millisecondsLeft: 60_000 });
  const expected = [{ type: 'cancel', requestId: id }];
  assert.deepEqual(await cancels(socket), expected);

  socket.drop();
  const back = await connect();
  assert.deepEqual(await settled(back), expected);
  await report('cancelled', {}, back);
  assert.deepEqual(await settled(await connect()), []);
});

test('a laptop that cannot be cancelled is never asked', async (t) => {
  const { socket, read, cancel, report } = await requested(t);
  await report('countdown');
  const counting = await read();
  assert.deepEqual(
    [counting.canCancel, counting.millisecondsLeft],
    [false, null],
  );
  assert.equal((await cancel()).state, 'countdown');
  assert.deepEqual(await cancels(socket), []);
});

test('cancelling too late changes nothing', async (t) => {
  const { remote, path, socket, cancel, report } = await requested(t);
  await report('countdown', { millisecondsLeft: 0 });
  await report('shutting_down');
  const late = await cancel();
  assert.deepEqual(
    [late.status, late.state, late.canCancel],
    [200, 'shutting_down', false],
  );
  assert.deepEqual(await cancels(socket), []);

  await remote.laptop('bob');
  const other = await remote.send('bob', 'POST', `${path}/cancel`, {
    body: {},
  });
  assert.deepEqual([other.status, other.code], [404, 'REQUEST_NOT_FOUND']);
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
