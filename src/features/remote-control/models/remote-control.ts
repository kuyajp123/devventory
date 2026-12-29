import { z } from 'zod';

export const remoteControlStatusSchema = z.strictObject({
  enabled: z.boolean(),
  testMode: z.boolean(),
  testModeAvailable: z.boolean(),
  connection: z.enum([
    'off',
    'setupRequired',
    'signInRequired',
    'noPhones',
    'connecting',
    'connected',
    'offline',
    'notDeployed',
  ]),
  phones: z.array(
    z.strictObject({
      id: z.uuid(),
      name: z.string(),
      pairedAt: z.number().int(),
    }),
  ),
  pairing: z
    .strictObject({
      state: z.enum(['waiting', 'confirm', 'failed', 'expired']),
      qrCode: z.string(),
      expiresAt: z.number().int(),
      phoneName: z.string().nullable(),
    })
    .nullable(),
  testBlock: z.boolean(),
  activity: z.array(
    z.strictObject({
      id: z.number().int(),
      at: z.number().int(),
      message: z.string(),
    }),
  ),
});
export type RemoteControlStatus = z.infer<typeof remoteControlStatusSchema>;
export type PhonePairing = NonNullable<RemoteControlStatus['pairing']>;

export const shutdownCountdownSchema = z.strictObject({
  phoneName: z.string(),
  mode: z.enum(['normal', 'force']),
  state: z.enum(['countdown', 'cancelled', 'shutting_down', 'blocked']),
  refusal: z.string().nullable(),
  endsAt: z.number().int(),
  testMode: z.boolean(),
});
export type ShutdownCountdown = z.infer<typeof shutdownCountdownSchema>;

export const connectionLabels: Record<
  RemoteControlStatus['connection'],
  string
> = {
  off: 'Remote shutdown is off',
  setupRequired: 'Connect this computer to your account in Cloud Sync first',
  signInRequired: 'Sign in again in Cloud Sync to use remote shutdown',
  noPhones: 'Pair a phone to start',
  connecting: 'Connecting…',
  connected: 'Ready to receive requests from your phone',
  offline: 'Offline. Trying again automatically',
  notDeployed: 'The cloud server does not support remote shutdown yet',
};
