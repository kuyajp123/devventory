import { mockIPC } from '@tauri-apps/api/mocks';
import { describe, expect, it } from 'vitest';
import { invokeCommand } from './invoke-client';
import { TauriCommandError } from './tauri-error';

describe('invokeCommand', () => {
  it('returns the typed command response', async () => {
    mockIPC((command) => {
      expect(command).toBe('health_check');
      return 'healthy';
    });

    await expect(invokeCommand<string>('health_check')).resolves.toBe(
      'healthy',
    );
  });

  it('normalizes unknown backend failures without exposing their details', async () => {
    mockIPC(() => {
      throw new Error('sensitive backend path C:\\private\\inventory.db');
    });

    const operation = invokeCommand<string>('health_check');

    await expect(operation).rejects.toBeInstanceOf(TauriCommandError);
    await expect(operation).rejects.toMatchObject({
      command: 'health_check',
      message: 'The desktop operation could not be completed.',
    });
    await expect(operation).rejects.not.toMatchObject({
      message: expect.stringContaining('inventory.db'),
    });
  });

  it('preserves an allowlisted command code with a safe user message', async () => {
    mockIPC(() => {
      throw {
        code: 'PROJECT_ROOT_CONFLICT',
        message: 'untrusted backend details',
        recoverable: true,
      };
    });

    await expect(invokeCommand('create_project')).rejects.toMatchObject({
      code: 'PROJECT_ROOT_CONFLICT',
      message: 'That project folder is already registered.',
      recoverable: true,
    });
  });

  it.each([
    'DISABLED',
    'NOT_DEPLOYED',
    'OFFLINE',
    'PAIRING_ENDED',
    'PHONE_LIMIT',
    'SETUP_REQUIRED',
  ])('explains the remote shutdown problem %s', async (problem) => {
    const code = `REMOTE_CONTROL_${problem}`;
    mockIPC(() => {
      throw { code, message: 'untrusted backend details', recoverable: true };
    });

    await expect(invokeCommand('start_phone_pairing')).rejects.toMatchObject({
      code,
      message: expect.not.stringMatching(/untrusted|could not be completed/),
    });
  });

  it('uses a quota-label-specific safe message for quota conflicts', async () => {
    mockIPC(() => {
      throw {
        code: 'AGENT_USAGE_CONFLICT',
        message: 'untrusted backend details',
        recoverable: true,
      };
    });

    await expect(invokeCommand('save_agent_quota')).rejects.toMatchObject({
      code: 'AGENT_USAGE_CONFLICT',
      message: 'That quota window label is already used for this account.',
      recoverable: true,
    });
  });

  it('shows a clear safe message when the vault password is incorrect', async () => {
    mockIPC(() => {
      throw {
        code: 'CREDENTIAL_VAULT_PASSWORD_INCORRECT',
        message: 'untrusted backend details',
        recoverable: true,
      };
    });

    await expect(
      invokeCommand('unlock_credential_vault'),
    ).rejects.toMatchObject({
      code: 'CREDENTIAL_VAULT_PASSWORD_INCORRECT',
      message: 'The master password is incorrect. Try again.',
      recoverable: true,
    });
  });
});
