import type { FirebaseIdentity } from './firebase-auth.ts';
import { ApiError, json } from './http.ts';
import {
  pairingResultSchema,
  pairingSchema,
  phoneKeySchema,
  shutdownRequestSchema,
} from './remote-contracts.ts';
import type { LaptopConnection, RemoteCommand } from './remote-control.ts';
import type { Env } from './worker.ts';
import { authorizeRemote } from './workspace-auth.ts';

type Role = 'laptop' | 'phone';
type Body = () => Promise<unknown>;
interface Route {
  method: string;
  path: RegExp;
  role: Role;
  command(id: string, body: Body): Promise<RemoteCommand>;
}
async function parsed<T>(
  schema: { safeParse(value: unknown): { success: boolean; data?: T } },
  body: Body,
) {
  const result = schema.safeParse(await body());
  if (!result.success) throw new ApiError(422, 'INVALID_INPUT');
  return result.data as T;
}
const routes: Route[] = [
  {
    method: 'POST',
    path: /^\/v1\/remote\/pairings$/,
    role: 'laptop',
    command: async (_id, body) => ({
      type: 'openPairing',
      ...(await parsed(pairingSchema, body)),
    }),
  },
  {
    method: 'GET',
    path: /^\/v1\/remote\/pairings\/([a-f0-9-]{36})$/,
    role: 'phone',
    command: async (pairingId) => ({ type: 'readPairing', pairingId }),
  },
  {
    method: 'POST',
    path: /^\/v1\/remote\/pairings\/([a-f0-9-]{36})\/phone$/,
    role: 'phone',
    command: async (pairingId, body) => ({
      type: 'submitPhone',
      pairingId,
      phone: await parsed(phoneKeySchema, body),
    }),
  },
  {
    method: 'POST',
    path: /^\/v1\/remote\/pairings\/([a-f0-9-]{36})\/result$/,
    role: 'laptop',
    command: async (pairingId, body) => ({
      type: 'resolvePairing',
      pairingId,
      ...(await parsed(pairingResultSchema, body)),
    }),
  },
  {
    method: 'DELETE',
    path: /^\/v1\/remote\/phones\/([a-f0-9-]{36})$/,
    role: 'laptop',
    command: async (phoneId) => ({ type: 'removePhone', phoneId }),
  },
  {
    method: 'GET',
    path: /^\/v1\/remote\/phones\/([a-f0-9-]{36})$/,
    role: 'phone',
    command: async (phoneId) => ({ type: 'readPhone', phoneId }),
  },
  {
    method: 'POST',
    path: /^\/v1\/remote\/requests$/,
    role: 'phone',
    command: async (_id, body) => ({
      type: 'createRequest',
      request: await parsed(shutdownRequestSchema, body),
    }),
  },
  {
    method: 'GET',
    path: /^\/v1\/remote\/requests\/([a-f0-9-]{36})$/,
    role: 'phone',
    command: async (requestId) => ({ type: 'readRequest', requestId }),
  },
  {
    method: 'POST',
    path: /^\/v1\/remote\/requests\/([a-f0-9-]{36})\/cancel$/,
    role: 'phone',
    // Not signed, because it can only keep the laptop on.
    command: async (requestId) => ({ type: 'cancelRequest', requestId }),
  },
];

export async function handleRemoteRequest(
  request: Request,
  env: Env,
  identity: FirebaseIdentity,
  path: string,
  body: Body,
): Promise<Response> {
  if (!env.REMOTE_CONTROL) throw new ApiError(503, 'NOT_CONFIGURED');
  const connecting = request.method === 'GET' && path === '/v1/remote/connect';
  const route = routes.find(
    (item) => item.method === request.method && item.path.test(path),
  );
  if (!connecting && !route) throw new ApiError(404, 'NOT_FOUND');
  const { workspaceId, laptop } = await authorizeRemote(
    request,
    env,
    identity,
    connecting ? 'laptop' : route!.role,
  );
  const object = env.REMOTE_CONTROL.get(
    env.REMOTE_CONTROL.idFromName(workspaceId),
  );
  // Build new requests so no credential or caller header reaches the object.
  if (connecting) {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket')
      throw new ApiError(426, 'WEBSOCKET_REQUIRED');
    const connection: LaptopConnection = {
      ...laptop,
      expiresAt: identity.expiresAt,
    };
    return object.fetch('https://remote-control/', {
      headers: {
        Upgrade: 'websocket',
        'X-Remote-Connection': JSON.stringify(connection),
      },
    });
  }
  const command = await route!.command(route!.path.exec(path)![1], body);
  const response = await object.fetch('https://remote-control/', {
    method: 'POST',
    body: JSON.stringify({ laptop, command }),
  });
  const value = await response.json<{ error: string }>();
  if (!response.ok) throw new ApiError(response.status, value.error);
  return json(value);
}
