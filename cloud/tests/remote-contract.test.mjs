import assert from 'node:assert/strict';
import { createHmac, createPublicKey, verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  laptopMessageSchema,
  pairingProofText,
  phoneKeySchema,
  shutdownRequestSchema,
  signedRequestText,
} from '../src/remote-contracts.ts';

const fixture = JSON.parse(
  await readFile(
    new URL('../contracts/fixtures/remote-v1.json', import.meta.url),
    'utf8',
  ),
);
const point = Buffer.from(fixture.publicKey, 'base64url');
const publicKey = createPublicKey({
  key: {
    kty: 'EC',
    crv: 'P-256',
    x: point.subarray(1, 33).toString('base64url'),
    y: point.subarray(33).toString('base64url'),
  },
  format: 'jwk',
});

test('the signed text is the exact documented order and separator', () => {
  const { name, workspaceId, request, signedText } = fixture.requests[0];
  assert.equal(name, 'valid normal request');
  assert.equal(signedRequestText(workspaceId, request), signedText);
  assert.equal(
    signedText,
    [
      'devventory-remote-v1',
      'shutdown',
      'normal',
      workspaceId,
      request.deviceId,
      request.phoneId,
      request.requestId,
      request.issuedAt,
      request.expiresAt,
    ].join('\n'),
  );
});

for (const { name, workspaceId, request, valid } of fixture.requests)
  test(`request example: ${name}`, () => {
    shutdownRequestSchema.parse(request);
    assert.equal(
      verify(
        'sha256',
        Buffer.from(signedRequestText(workspaceId, request)),
        publicKey,
        Buffer.from(request.signature, 'base64url'),
      ),
      valid,
    );
  });

for (const { name, pairing, phone, valid } of fixture.pairings)
  test(`pairing example: ${name}`, () => {
    phoneKeySchema.parse(phone);
    const expected = createHmac(
      'sha256',
      Buffer.from(fixture.pairingSecret, 'base64url'),
    )
      .update(pairingProofText(pairing, phone))
      .digest('hex');
    assert.equal(expected === phone.proof, valid);
  });

test('the QR code text names the laptop, pairing, and secret', () => {
  const { deviceId, pairingId } = fixture.pairings[0].pairing;
  assert.equal(
    fixture.pairingCode,
    `devventory-pair:1:${deviceId}:${pairingId}:${fixture.pairingSecret}`,
  );
});

test('requests accept only shutdown, a two-minute life, and canonical fields', () => {
  const { request } = fixture.requests[0];
  for (const change of [
    { action: 'restart' },
    { mode: 'silent' },
    { command: 'shutdown /s' },
    { expiresAt: request.expiresAt + 1 },
    { requestId: 'ABCDEFAB-4444-4444-8444-444444444444' },
    { signature: `${request.signature}=` },
    { issuedAt: String(request.issuedAt) },
  ])
    assert.equal(
      shutdownRequestSchema.safeParse({ ...request, ...change }).success,
      false,
      JSON.stringify(change),
    );
});

test('phone names cannot add lines to the pairing proof', () => {
  const { phone } = fixture.pairings[0];
  for (const phoneName of ['', ' ', 'Phone\nother', 'a'.repeat(65)])
    assert.equal(
      phoneKeySchema.safeParse({ ...phone, phoneName }).success,
      false,
    );
});

test('laptop messages carry a reason only for rejections', () => {
  const message = {
    type: 'state',
    requestId: fixture.requests[0].request.requestId,
    state: 'rejected',
    testMode: true,
    reason: 'invalid_signature',
  };
  assert.equal(laptopMessageSchema.safeParse(message).success, true);
  assert.equal(
    laptopMessageSchema.safeParse({ ...message, state: 'countdown' }).success,
    false,
  );
  assert.equal(
    laptopMessageSchema.safeParse({ ...message, state: 'waiting' }).success,
    false,
  );
});

test('laptop messages say that the laptop is locked only when blocked', () => {
  const accepts = (state, reason) =>
    laptopMessageSchema.safeParse({
      type: 'state',
      requestId: fixture.requests[0].request.requestId,
      state,
      testMode: false,
      reason,
    }).success;
  assert.equal(accepts('blocked', undefined), true);
  assert.equal(accepts('blocked', 'locked'), true);
  assert.equal(accepts('blocked', 'busy'), false);
  assert.equal(accepts('rejected', 'locked'), false);
});

test('laptop messages carry the time left only for a countdown', () => {
  const accepts = (state, millisecondsLeft) =>
    laptopMessageSchema.safeParse({
      type: 'state',
      requestId: fixture.requests[0].request.requestId,
      state,
      testMode: true,
      millisecondsLeft,
    }).success;
  assert.equal(accepts('countdown', undefined), true);
  assert.equal(accepts('countdown', 0), true);
  assert.equal(accepts('countdown', 60_000), true);
  assert.equal(accepts('cancelled', 60_000), false);
  for (const wrong of [-1, 1.5, '60000', null, 90_001])
    assert.equal(accepts('countdown', wrong), false, String(wrong));
});
