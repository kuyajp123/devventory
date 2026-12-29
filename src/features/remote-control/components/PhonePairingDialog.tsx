import { Button } from '@heroui/react';
import type { PhonePairing } from '@/features/remote-control/models/remote-control';
import {
  DevventoryDialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
} from '@/shared/ui';

interface PhonePairingDialogProps {
  busy: boolean;
  error: string | null;
  onAnswer: (accepted: boolean) => void;
  onNewCode: () => void;
  pairing: PhonePairing | null;
}

const endedMessages = {
  expired: 'This code expired before a phone used it.',
  failed:
    'A phone tried to pair without scanning this code, so it was refused. Your computer is safe.',
};

export function PhonePairingDialog({
  busy,
  error,
  onAnswer,
  onNewCode,
  pairing,
}: PhonePairingDialogProps) {
  return (
    <DevventoryDialog
      isOpen={pairing !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onAnswer(false);
      }}
      size="sm"
    >
      <DialogHeader
        title={
          pairing?.state === 'confirm' ? 'Allow this phone?' : 'Pair a phone'
        }
      />
      <DialogBody>
        <div aria-live="polite" className="space-y-3 text-sm">
          {pairing?.state === 'waiting' ? (
            <>
              <p>Scan this code with the Devventory app on your phone.</p>
              {/* QR codes need dark squares on white in every theme. */}
              <img
                alt="Pairing QR code"
                className="mx-auto size-60 rounded bg-white p-2"
                src={`data:image/svg+xml,${encodeURIComponent(pairing.qrCode)}`}
              />
              <p className="text-xs text-muted">
                It works once, until{' '}
                {new Date(pairing.expiresAt * 1000).toLocaleTimeString()}. Do
                not share a picture of it.
              </p>
            </>
          ) : null}
          {pairing?.state === 'confirm' ? (
            <p>
              <strong className="break-words">{pairing.phoneName}</strong> will
              be able to shut down this computer. Allow it only if you just
              scanned the code with this phone.
            </p>
          ) : null}
          {pairing?.state === 'failed' || pairing?.state === 'expired' ? (
            <p>{endedMessages[pairing.state]}</p>
          ) : null}
        </div>
        {error ? (
          <p role="alert" className="mt-3 text-sm text-danger">
            {error}
          </p>
        ) : null}
      </DialogBody>
      <DialogFooter>
        <Button
          isDisabled={busy}
          onPress={() => onAnswer(false)}
          size="sm"
          variant="secondary"
        >
          {pairing?.state === 'confirm' ? "Don't allow" : 'Cancel'}
        </Button>
        {pairing?.state === 'confirm' ? (
          <Button isDisabled={busy} onPress={() => onAnswer(true)} size="sm">
            Allow
          </Button>
        ) : null}
        {pairing?.state === 'failed' || pairing?.state === 'expired' ? (
          <Button isDisabled={busy} onPress={onNewCode} size="sm">
            Show a new code
          </Button>
        ) : null}
      </DialogFooter>
    </DevventoryDialog>
  );
}
