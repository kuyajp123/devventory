// Runs the real Worker and Durable Object in workerd with synthetic identities.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const WebSocket = createRequire(
  new URL('../../node_modules/miniflare/package.json', import.meta.url),
)('ws');
const { build } = createRequire(
  new URL('../../node_modules/wrangler/package.json', import.meta.url),
)('esbuild');
// Firebase cryptography has its own tests. The clock and alarm controls exist
// only in this test entry point, never in the deployed Worker.
const entry = `
import { ApiError } from './http.ts';
import { createWorker, RemoteControl } from './worker.ts';
let offset = 0;
export class TestRemoteControl extends RemoteControl {
  now() { return super.now() + offset; }
  async fetch(request) {
    if (new URL(request.url).pathname !== '/test/alarm') return super.fetch(request);
    await this.alarm();
    return new Response('ok');
  }
}
const worker = createWorker(async (credential) => {
  if (!credential.includes('.')) throw new ApiError(401, 'UNAUTHORIZED');
  const { sub, exp } = JSON.parse(atob(credential.split('.')[1]));
  return { uid: sub, email: 'synthetic@example.com', expiresAt: exp };
});
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/test/clock') {
      offset = Number(url.searchParams.get('seconds'));
      return new Response('ok');
    }
    if (url.pathname === '/test/alarm') {
      const id = env.REMOTE_CONTROL.idFromName(url.searchParams.get('workspace'));
      return env.REMOTE_CONTROL.get(id).fetch(request);
    }
    return worker.fetch(request, env);
  },
};`;
const bundle = await build({
  stdin: {
    contents: entry,
    loader: 'ts',
    resolveDir: fileURLToPath(new URL('../src/', import.meta.url)),
  },
  bundle: true,
  platform: 'neutral',
  format: 'esm',
  write: false,
});
const hash = (value) => createHash('sha256').update(value).digest('hex');
export const privateTokens = {
  publisher: 'a'.repeat(64),
  reader: 'b'.repeat(64),
};
export const now = () => Math.floor(Date.now() / 1000);
export const token = (uid, lifetime) =>
  ['header', JSON.stringify({ sub: uid, exp: now() + lifetime }), 'signature']
    .map((part) => Buffer.from(part).toString('base64'))
    .join('.');

export async function startRemote(t, { limit = 10_000 } = {}) {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      name: 'remote',
      modules: true,
      script: bundle.outputFiles[0].text,
      compatibilityDate: '2026-06-11',
      cf: false,
      d1Databases: ['DB'],
      durableObjects: {
        REMOTE_CONTROL: { className: 'TestRemoteControl', useSQLite: true },
      },
      ratelimits: {
        SYNC_RATE_LIMITER: {
          namespace_id: '1001',
          simple: { limit, period: 60 },
        },
      },
      bindings: {
        FIREBASE_PROJECT_ID: 'synthetic-project',
        SYNC_DEVICE_SIGNING_KEY: 'd'.repeat(64),
        SYNC_WORKSPACE_ID: crypto.randomUUID(),
        SYNC_PUBLISHER_DEVICE_ID: crypto.randomUUID(),
        SYNC_PUBLISHER_TOKEN_HASH: hash(privateTokens.publisher),
        SYNC_READER_TOKEN_HASH: hash(privateTokens.reader),
      },
    }),
  );
  t.after(() => mf.dispose());
  const DB = await mf.getD1Database('DB');
  const directory = new URL('../migrations/', import.meta.url);
  for (const name of (await readdir(directory))
    .filter((name) => name.endsWith('.sql'))
    .sort())
    for (const sql of (await readFile(new URL(name, directory), 'utf8'))
      .split(';')
      .map((value) => value.trim())
      .filter(Boolean))
      await DB.prepare(sql).run();

  async function send(uid, method, path, { body, device, headers } = {}) {
    const response = await mf.dispatchFetch(`https://sync.example${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token(uid, 3600)}`,
        ...(device ? { 'X-Devventory-Device': device } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = await response.json();
    return { status: response.status, code: value.error?.code, ...value };
  }
  async function connect(uid, device, lifetime = 3600) {
    const url = new URL('/v1/remote/connect', await mf.ready);
    url.protocol = 'ws:';
    const socket = new WebSocket(url, {
      headers: {
        Authorization: `Bearer ${token(uid, lifetime)}`,
        ...(device ? { 'X-Devventory-Device': device } : {}),
      },
    });
    const messages = [];
    socket.on('message', (data) => messages.push(JSON.parse(String(data))));
    socket.on('error', () => {});
    const closed = new Promise((resolve) => socket.on('close', resolve));
    const status = await new Promise((resolve) => {
      socket.on('open', () => resolve(101));
      socket.on('unexpected-response', (request, response) => {
        response.on('error', () => {});
        resolve(response.statusCode);
        request.destroy();
      });
    });
    return {
      status,
      messages,
      send: (value) =>
        socket.send(typeof value === 'string' ? value : JSON.stringify(value)),
      isOpen: () => socket.readyState === WebSocket.OPEN,
      drop: () => socket.terminate(),
      // The server's close message arrives before the network connection ends,
      // which the local runtime delays, so end it here to read the code.
      async closeCode() {
        await until(() => socket.readyState !== WebSocket.OPEN);
        socket.terminate();
        return closed;
      },
    };
  }
  async function laptop(uid, replacing) {
    await send(uid, 'POST', '/v1/workspaces', { body: {} });
    const receipt = await send(uid, 'POST', '/v1/devices', {
      body: {
        registrationId: crypto.randomUUID(),
        ...(replacing
          ? { replaceConfirmed: true, expectedDeviceId: replacing.deviceId }
          : {}),
      },
    });
    return { ...receipt, uid, device: receipt.deviceToken };
  }
  return {
    url: (await mf.ready).origin,
    send,
    connect,
    laptop,
    clock: (seconds) =>
      mf.dispatchFetch(`https://sync.example/test/clock?seconds=${seconds}`),
    alarm: (workspace) =>
      mf.dispatchFetch(
        `https://sync.example/test/alarm?workspace=${workspace}`,
      ),
    hibernate: (name) =>
      mf.unsafeEvictDurableObject('remote', 'TestRemoteControl', {
        name,
        webSockets: 'hibernate',
      }),
  };
}
export async function until(check, message = 'Timed out') {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(message);
}
// Messages are ordered, so an answered probe proves nothing earlier is coming.
export async function settled(connection) {
  const before = connection.messages.length;
  connection.send('probe');
  await until(() =>
    connection.messages.slice(before).some(({ type }) => type === 'error'),
  );
  return connection.messages.filter(({ type }) => type !== 'error');
}
