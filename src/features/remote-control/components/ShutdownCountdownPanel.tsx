import { Button, useTheme } from '@heroui/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useEffect, useState } from 'react';
import { useRemoteControlChanges } from '@/features/remote-control/hooks/use-remote-control-changes';
import type { ShutdownCountdown } from '@/features/remote-control/models/remote-control';
import { remoteControlGateway } from '@/features/remote-control/services/remote-control.gateway';
import { SemanticStatusChip } from '@/shared/ui';

const key = ['remote-control', 'countdown'] as const;

const modeMessages = {
  normal:
    'Windows will ask apps to close. An app with unsaved work can stop it.',
  force: 'Apps will be closed at once. Unsaved work will be lost.',
};
function describeEnd({ state, testMode, refusal }: ShutdownCountdown): {
  title: string;
  text: string;
} {
  if (state === 'cancelled')
    return { title: 'Shutdown cancelled', text: 'This computer stays on.' };
  if (state === 'blocked')
    return {
      title: 'Shutdown blocked',
      text: refusal
        ? `Windows did not shut down: ${refusal}.`
        : 'This computer is still on. An app may have unsaved work.',
    };
  return testMode
    ? {
        title: 'Test finished',
        text: 'Windows would shut down now. Nothing was shut down.',
      }
    : { title: 'Shutting down', text: 'Windows is closing your apps.' };
}

function SecondsLeft({ endsAt }: { endsAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(interval);
  }, []);
  return (
    <p
      className="font-mono text-6xl font-bold tabular-nums"
      role="timer"
      aria-label="Seconds left"
    >
      {Math.max(0, Math.ceil((endsAt - now) / 1000))}
    </p>
  );
}

export function ShutdownCountdownPanel() {
  // Applies the theme chosen in the main window.
  useTheme();
  useRemoteControlChanges(key);
  const countdown = useQuery({
    queryKey: key,
    queryFn: remoteControlGateway.countdown,
    networkMode: 'always',
  });
  const cancel = useMutation({
    mutationFn: remoteControlGateway.cancelCountdown,
    // Cancelling must work after the internet connection is lost.
    networkMode: 'always',
  });
  const current = countdown.data;
  const isCounting = current?.state === 'countdown';
  const ended = current && !isCounting ? describeEnd(current) : null;

  return (
    <main className="flex h-screen flex-col items-center justify-center gap-4 bg-background p-6 text-center text-foreground">
      {current?.testMode ? (
        <SemanticStatusChip
          label="Test mode: nothing will be shut down"
          tone="warning"
        />
      ) : null}
      {isCounting ? (
        <>
          <div role="alert" className="space-y-1">
            <h1 className="text-base font-semibold">
              Shutting down this computer
            </h1>
            <p className="line-clamp-2 break-words text-sm">
              Requested from {current.phoneName}
            </p>
          </div>
          <SecondsLeft endsAt={current.endsAt} />
          <p className="text-xs text-muted">{modeMessages[current.mode]}</p>
          <Button
            fullWidth
            isDisabled={cancel.isPending}
            onPress={() => cancel.mutate()}
            size="lg"
            variant="danger"
          >
            Cancel shutdown
          </Button>
          {cancel.isError ? (
            <p role="alert" className="text-sm text-danger">
              That did not work. Close this window to cancel.
            </p>
          ) : null}
        </>
      ) : null}
      {ended ? (
        <>
          <div role="status" className="space-y-1">
            <h1 className="text-base font-semibold">{ended.title}</h1>
            <p className="text-sm">{ended.text}</p>
          </div>
          <Button
            onPress={() => void getCurrentWindow().close()}
            variant="secondary"
          >
            Close
          </Button>
        </>
      ) : null}
      {countdown.isError && !current ? (
        <p role="alert" className="text-sm">
          The countdown could not be loaded. Close this window to cancel the
          shutdown.
        </p>
      ) : null}
    </main>
  );
}
