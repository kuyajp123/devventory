import { invoke } from '@tauri-apps/api/core';
import { TauriCommandError } from './tauri-error';

type CommandArguments = Record<string, unknown>;

export async function invokeCommand<TResponse>(
  command: string,
  args?: CommandArguments,
): Promise<TResponse> {
  try {
    return await invoke<TResponse>(command, args);
  } catch (error) {
    throw normalizeCommandError(command, error);
  }
}

const safeMessages: Record<string, string> = {
  AUTH_INVALID_CREDENTIALS: 'Email or password is incorrect.',
  AUTH_INVALID_INPUT:
    'Check the email address and password requirements. If you already have an account, sign in instead.',
  AUTH_CONFIGURATION:
    'Authentication is not configured. Check the Firebase setup.',
  AUTH_OFFLINE:
    'Authentication is unreachable. Check your connection and retry.',
  AUTH_RATE_LIMITED: 'Too many requests. Wait before retrying.',
  AUTH_SESSION_EXPIRED: 'Sign in again to continue.',
  AUTH_VERIFICATION_REQUIRED: 'Verify your email before using Cloud Sync.',
  AUTH_ACCOUNT_MISMATCH:
    'This local database is linked to a different cloud account. Review the account change before linking it.',
  AUTH_CREDENTIAL_UNAVAILABLE:
    'The session could not be stored securely in Windows Credential Manager.',
  AUTH_INVALID_RESPONSE:
    'The authentication service returned an invalid response. Try again.',
  AUTH_PUBLISHER_EXISTS:
    'Another publishing desktop is registered. Confirm replacement before using this computer.',
  AUTH_LEGACY_CLAIM_REQUIRED:
    'Confirm the protected claim of your existing cloud workspace.',
  CLOUD_SYNC_CONFIGURATION_INVALID:
    'Check the Worker URL, workspace ID, device ID, and publisher token. Production URLs must use HTTPS on workers.dev.',
  CLOUD_SYNC_CREDENTIALS_UNAVAILABLE:
    'The publisher token could not be saved or read in Windows Credential Manager. Enter it again and retry.',
  CLOUD_SYNC_CONNECTION_UNAVAILABLE:
    'The cloud operation could not be completed. Check the connection and Cloud Sync status.',
  AGENT_USAGE_CONFLICT:
    'That Agent Usage account or quota window is already being tracked.',
  ASSET_CONFLICT:
    'A file already exists at that destination. Choose how to continue.',
  CREDENTIAL_VAULT_PASSWORD_INCORRECT:
    'The master password is incorrect. Try again.',
  ENVIRONMENT_CONFLICT: 'That environment configuration already exists.',
  FILESYSTEM_UNAVAILABLE:
    'The selected folder cannot be read. Check its permissions and try again.',
  INVALID_INPUT: 'The request contains invalid data.',
  MANIFEST_CONFLICT:
    'A file already exists at that destination. Confirm replacement to continue.',
  MANIFEST_PATH_INVALID:
    'The manifest destination must stay inside the project root and use existing folders.',
  NOT_FOUND: 'The requested project could not be found.',
  OPERATION_UNAVAILABLE: 'That file action is unavailable on this device.',
  PATH_OUTSIDE_ROOT:
    'Watched locations must stay inside the selected project folder.',
  PROJECT_ROOT_CONFLICT: 'That project folder is already registered.',
  REMOTE_CONTROL_DISABLED: 'Turn on remote shutdown first.',
  REMOTE_CONTROL_NOT_DEPLOYED:
    'The cloud server does not support remote shutdown yet.',
  REMOTE_CONTROL_OFFLINE:
    'The cloud server is unreachable. Check your connection and retry.',
  REMOTE_CONTROL_PAIRING_ENDED:
    'That QR code is no longer valid. Show a new code.',
  REMOTE_CONTROL_PHONE_LIMIT: 'Too many phones are paired. Remove one first.',
  REMOTE_CONTROL_SETUP_REQUIRED:
    'Connect this computer to your account in Cloud Sync first.',
  ROOT_NOT_DIRECTORY: 'The selected project root is not a folder.',
  ROOT_NOT_FOUND: 'The selected project folder does not exist.',
  STORAGE_UNAVAILABLE: 'Local application data is unavailable.',
  WATCHED_LOCATION_INVALID:
    'A watched location is missing, unreadable, or not a folder.',
  VALIDATION_CONFLICT:
    'A rule of that type already exists for this environment key.',
};

const commandSafeMessages: Record<string, Record<string, string>> = {
  save_agent_quota: {
    AGENT_USAGE_CONFLICT:
      'That quota window label is already used for this account.',
  },
};

function normalizeCommandError(
  command: string,
  error: unknown,
): TauriCommandError {
  if (typeof error !== 'object' || error === null) {
    return new TauriCommandError(command);
  }

  const candidate = error as Record<string, unknown>;
  const code = typeof candidate.code === 'string' ? candidate.code : 'UNKNOWN';
  const message = commandSafeMessages[command]?.[code] ?? safeMessages[code];
  if (!message) {
    return new TauriCommandError(command);
  }

  return new TauriCommandError(command, {
    code,
    message,
    recoverable:
      typeof candidate.recoverable === 'boolean' ? candidate.recoverable : true,
  });
}
