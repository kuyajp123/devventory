// A disposable Worker and sign-in service for the desktop's Rust tests.
import { createServer } from 'node:http';
import { startRemote, token } from './remote-harness.mjs';

let stop;
const remote = await startRemote({ after: (dispose) => (stop = dispose) });
const refreshes = new Map();
const users = {
  // Renewal starts 45 seconds before expiry, so this one renews after 3 seconds.
  lifetime: (uid) => (uid.startsWith('short') ? 48 : 3600),
  profile: (uid) => ({
    localId: uid,
    email: `${uid}@example.com`,
    emailVerified: true,
  }),
};
const signIn = createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  const { pathname, searchParams } = new URL(request.url, 'http://localhost');
  const answer = () => {
    if (pathname === '/test/refreshes')
      return { count: refreshes.get(searchParams.get('uid')) ?? 0 };
    if (pathname === '/v1/token') {
      const uid = new URLSearchParams(body).get('refresh_token');
      refreshes.set(uid, (refreshes.get(uid) ?? 0) + 1);
      return {
        user_id: uid,
        project_id: 'synthetic-project',
        id_token: token(uid, users.lifetime(uid)),
        refresh_token: uid,
        expires_in: String(users.lifetime(uid)),
      };
    }
    const input = JSON.parse(body);
    if (pathname.endsWith(':lookup')) {
      const { sub } = JSON.parse(
        Buffer.from(input.idToken.split('.')[1], 'base64').toString(),
      );
      return { users: [users.profile(sub)] };
    }
    const uid = input.email.split('@')[0];
    return {
      localId: uid,
      idToken: token(uid, users.lifetime(uid)),
      refreshToken: uid,
      expiresIn: String(users.lifetime(uid)),
    };
  };
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(answer()));
});
await new Promise((resolve) => signIn.listen(0, '127.0.0.1', resolve));
console.log(
  JSON.stringify({
    url: remote.url,
    signInUrl: `http://127.0.0.1:${signIn.address().port}`,
  }),
);
process.stdin.resume();
process.stdin.on('end', () => void stop().then(() => process.exit(0)));
