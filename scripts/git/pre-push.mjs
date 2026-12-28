import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function deletesRemoteMain(input) {
  return input.split(/\r?\n/).some((line) => {
    const [, localObjectId, remoteRef] = line.trim().split(/\s+/);
    return remoteRef === 'refs/heads/main' && /^0+$/.test(localObjectId);
  });
}

// Pushes run no quality checks. The release runs the complete local CI suite.
export function handlePrePush(input, { reportError = console.error } = {}) {
  if (deletesRemoteMain(input)) {
    reportError(
      'Push blocked: deleting the protected remote main branch is not allowed.',
    );
    return 1;
  }
  return 0;
}

async function readStandardInput() {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  return input;
}

async function main() {
  process.exitCode = handlePrePush(await readStandardInput());
}

const isEntrypoint =
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main().catch((error) => {
    console.error(`Push blocked: ${error.message}`);
    process.exitCode = 1;
  });
}
