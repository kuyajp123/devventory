import { invokeCommand } from '@/shared/infrastructure/tauri/invoke-client';
import {
  remoteControlStatusSchema,
  shutdownCountdownSchema,
} from '@/features/remote-control/models/remote-control';

async function command(name: string, args?: Record<string, unknown>) {
  return remoteControlStatusSchema.parse(
    await invokeCommand<unknown>(name, args),
  );
}
export const remoteControlGateway = {
  status: () => command('get_remote_control_status'),
  setEnabled: (enabled: boolean) =>
    command('set_remote_control_enabled', { enabled }),
  startPairing: () => command('start_phone_pairing'),
  answerPairing: (accepted: boolean) =>
    command('answer_phone_pairing', { accepted }),
  removePhone: (id: string) => command('remove_paired_phone', { id }),
  setTestMode: (enabled: boolean) =>
    command('set_remote_control_test_mode', { enabled }),
  setTestBlock: (blocked: boolean) =>
    command('set_remote_control_test_block', { blocked }),
  countdown: async () =>
    shutdownCountdownSchema
      .nullable()
      .parse(await invokeCommand<unknown>('get_shutdown_countdown')),
  cancelCountdown: () => invokeCommand<void>('cancel_shutdown_countdown'),
};
