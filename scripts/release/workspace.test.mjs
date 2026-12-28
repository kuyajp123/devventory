import assert from 'node:assert/strict';
import {
  access,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  applyReleaseVersion,
  createReleaseWorktree,
  getGitValue,
  removeReleaseWorktree,
  runProcess,
} from './workspace.mjs';

test(
  'runs Windows command scripts used by the local release quality gate',
  { skip: process.platform !== 'win32' },
  async () => {
    const result = await runProcess('npm.cmd', ['--version'], {
      capture: true,
    });

    assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+$/);
  },
);

test('synchronizes all build version sources inside an isolated workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'devventory-version-test-'));
  try {
    await mkdir(join(root, 'src-tauri'));
    await writeFile(
      join(root, 'package.json'),
      `${JSON.stringify({ name: 'devventory', version: '0.1.0' }, null, 2)}\n`,
    );
    await writeFile(
      join(root, 'package-lock.json'),
      `${JSON.stringify(
        {
          name: 'devventory',
          version: '0.1.0',
          lockfileVersion: 3,
          packages: { '': { name: 'devventory', version: '0.1.0' } },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      join(root, 'src-tauri', 'Cargo.toml'),
      '[package]\nname = "devventory"\nversion = "0.1.0"\nedition = "2021"\n',
    );
    await writeFile(
      join(root, 'src-tauri', 'Cargo.lock'),
      'version = 4\n\n[[package]]\nname = "devventory"\nversion = "0.1.0"\ndependencies = []\n',
    );

    await applyReleaseVersion(root, '0.2.0');

    const packageJson = JSON.parse(
      await readFile(join(root, 'package.json'), 'utf8'),
    );
    const packageLock = JSON.parse(
      await readFile(join(root, 'package-lock.json'), 'utf8'),
    );
    const cargoToml = await readFile(
      join(root, 'src-tauri', 'Cargo.toml'),
      'utf8',
    );
    const cargoLock = await readFile(
      join(root, 'src-tauri', 'Cargo.lock'),
      'utf8',
    );

    assert.equal(packageJson.version, '0.2.0');
    assert.equal(packageLock.version, '0.2.0');
    assert.equal(packageLock.packages[''].version, '0.2.0');
    assert.match(cargoToml, /name = "devventory"\nversion = "0\.2\.0"/);
    assert.match(cargoLock, /name = "devventory"\nversion = "0\.2\.0"/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rejects a non-SemVer release version before writing files', async () => {
  await assert.rejects(
    applyReleaseVersion('C:\\not-used', 'v0.2'),
    /Release version must be a stable SemVer value/,
  );
});

test('removes a release worktree whose build output exceeds the Windows path limit', async () => {
  const repository = await mkdtemp(join(tmpdir(), 'devventory-cleanup-test-'));
  let workspace;
  try {
    await runProcess('git', ['init', '--quiet'], { cwd: repository });
    await runProcess(
      'git',
      [
        '-c',
        'user.name=Devventory Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--quiet',
        '--allow-empty',
        '--message',
        'initial',
      ],
      { cwd: repository },
    );
    const candidateSha = await getGitValue(repository, ['rev-parse', 'HEAD']);
    workspace = await createReleaseWorktree(repository, candidateSha);
    const buildOutput = join(
      workspace.worktree,
      'src-tauri',
      'target',
      'a'.repeat(100),
      'b'.repeat(100),
    );
    await mkdir(buildOutput, { recursive: true });
    await writeFile(join(buildOutput, 'output.c'), '');

    await removeReleaseWorktree(repository, workspace);

    await assert.rejects(access(workspace.root), { code: 'ENOENT' });
    const worktrees = await getGitValue(repository, [
      'worktree',
      'list',
      '--porcelain',
    ]);
    assert.equal(worktrees.match(/^worktree /gm).length, 1);
  } finally {
    if (workspace) await rm(workspace.root, { recursive: true, force: true });
    await rm(repository, { recursive: true, force: true });
  }
});
