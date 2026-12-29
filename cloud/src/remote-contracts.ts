import { z } from 'zod';

export const REQUEST_LIFETIME_SECONDS = 120;
export const PAIRING_LIFETIME_SECONDS = 300;
export const CLOCK_SKEW_SECONDS = 30;
// How long a countdown may run before its laptop counts as silent.
export const COUNTDOWN_LIMIT_SECONDS = 90;

// Signed values must have one spelling, so the laptop rebuilds identical text.
const id = z.uuid().lowercase();
const seconds = z.int().min(0);

export const pairingSchema = z.strictObject({ pairingId: id });
export const pairingResultSchema = z.strictObject({ accepted: z.boolean() });
export const phoneKeySchema = z.strictObject({
  phoneId: id,
  phoneName: z
    .string()
    .max(64)
    .regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u)
    .refine((name) => name.trim() === name && name.length > 0),
  // Uncompressed P-256 point (0x04, x, y) in unpadded base64url.
  publicKey: z.string().regex(/^B[A-P][A-Za-z0-9_-]{85}$/),
  proof: z.string().regex(/^[a-f0-9]{64}$/),
});
export const shutdownRequestSchema = z
  .strictObject({
    requestId: id,
    phoneId: id,
    deviceId: id,
    action: z.literal('shutdown'),
    mode: z.enum(['normal', 'force']),
    issuedAt: seconds,
    expiresAt: seconds,
    // ASN.1 DER ECDSA signature in unpadded base64url.
    signature: z.string().regex(/^[A-Za-z0-9_-]{10,96}$/),
  })
  .refine(
    (request) =>
      request.expiresAt === request.issuedAt + REQUEST_LIFETIME_SECONDS,
  );
export const laptopMessageSchema = z
  .strictObject({
    type: z.literal('state'),
    requestId: id,
    state: z.enum([
      'countdown',
      'cancelled',
      'shutting_down',
      'blocked',
      'expired',
      'rejected',
    ]),
    testMode: z.boolean(),
    reason: z
      .enum([
        'invalid_signature',
        'unknown_phone',
        'already_used',
        'clock_skew',
        'busy',
        'disabled',
        // Windows refuses a normal shutdown of a locked laptop.
        'locked',
      ])
      .optional(),
    // Not a time, because the laptop's clock may be wrong. Sending it also
    // means that this laptop understands `cancel`.
    millisecondsLeft: z
      .int()
      .min(0)
      .max(COUNTDOWN_LIMIT_SECONDS * 1000)
      .optional(),
  })
  .refine(
    ({ reason, state }) =>
      !reason || state === (reason === 'locked' ? 'blocked' : 'rejected'),
  )
  .refine(
    (message) =>
      message.millisecondsLeft === undefined || message.state === 'countdown',
  );

export type PhoneKey = z.infer<typeof phoneKeySchema>;
export type ShutdownRequest = z.infer<typeof shutdownRequestSchema>;
export type LaptopMessage = z.infer<typeof laptopMessageSchema>;
export type RequestState = 'waiting' | LaptopMessage['state'];

// The phone signs this text and the laptop verifies it. The Worker cannot.
export function signedRequestText(
  workspaceId: string,
  request: ShutdownRequest,
) {
  return [
    'devventory-remote-v1',
    request.action,
    request.mode,
    workspaceId,
    request.deviceId,
    request.phoneId,
    request.requestId,
    request.issuedAt,
    request.expiresAt,
  ].join('\n');
}
// The proof is HMAC-SHA-256 of this text, keyed by the secret in the QR code.
export function pairingProofText(
  pairing: { workspaceId: string; deviceId: string; pairingId: string },
  phone: PhoneKey,
) {
  return [
    'devventory-pair-v1',
    pairing.workspaceId,
    pairing.deviceId,
    pairing.pairingId,
    phone.phoneId,
    phone.phoneName,
    phone.publicKey,
  ].join('\n');
}
