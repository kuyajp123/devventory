import { Button, Label, Spinner, Switch } from '@heroui/react';
import { IconDeviceMobile, IconPower } from '@tabler/icons-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { PhonePairingDialog } from '@/features/remote-control/components/PhonePairingDialog';
import { useRemoteControl } from '@/features/remote-control/hooks/use-remote-control';
import {
  connectionLabels,
  type RemoteControlStatus,
} from '@/features/remote-control/models/remote-control';
import { ICON_SIZE, ICON_STROKE } from '@/shared/constants/icon.constants';
import { TauriCommandError } from '@/shared/infrastructure/tauri/tauri-error';
import { ConfirmDialog, SemanticStatusChip } from '@/shared/ui';

type Phone = RemoteControlStatus['phones'][number];

interface SettingSwitchProps {
  description: string;
  isDisabled: boolean;
  isSelected: boolean;
  label: string;
  onChange: (selected: boolean) => void;
}

function SettingSwitch({
  description,
  isDisabled,
  isSelected,
  label,
  onChange,
}: SettingSwitchProps) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="space-y-1">
        <span className="text-sm font-medium text-foreground">{label}</span>
        <p className="text-xs text-muted">{description}</p>
      </div>
      <Switch
        isDisabled={isDisabled}
        isSelected={isSelected}
        onChange={onChange}
      >
        <Switch.Content>
          <Switch.Control>
            <Switch.Thumb />
          </Switch.Control>
          <Label className="sr-only">{label}</Label>
        </Switch.Content>
      </Switch>
    </div>
  );
}

export function RemoteControlSettingsSection() {
  const remote = useRemoteControl();
  const [removing, setRemoving] = useState<Phone | null>(null);
  const status = remote.status.data;
  const error = remote.error
    ? remote.error instanceof TauriCommandError
      ? remote.error.message
      : 'Remote shutdown could not be changed. Try again.'
    : null;

  return (
    <div className="space-y-6">
      <header className="space-y-1">
        <div className="flex items-center gap-2">
          <h2 className="flex items-center gap-2 font-mono text-sm font-semibold uppercase tracking-wider">
            <IconPower size={18} aria-hidden="true" />
            Remote Shutdown
          </h2>
          {status?.testMode ? (
            <SemanticStatusChip label="Test mode" tone="warning" />
          ) : null}
        </div>
        <p className="text-xs text-muted">
          Shut down this laptop from your paired phone. A 60-second countdown
          always lets you cancel here first.
        </p>
      </header>
      {status?.testMode ? (
        <p className="rounded-md border border-warning/30 bg-warning/15 p-3 text-xs">
          This version cannot shut down this laptop. Every request only shows
          the countdown and writes to the test log below.
        </p>
      ) : null}
      {remote.status.isLoading ? (
        <p role="status" className="flex items-center gap-2 text-sm text-muted">
          <Spinner size="sm" />
          Loading remote shutdown…
        </p>
      ) : null}
      {remote.status.isError && !status ? (
        <div role="alert" className="space-y-3 text-sm">
          <p>Remote shutdown settings could not be loaded.</p>
          <Button
            variant="secondary"
            onPress={() => void remote.status.refetch()}
          >
            Retry
          </Button>
        </div>
      ) : null}
      {error && !status?.pairing ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      {status ? (
        <>
          <div className="space-y-4 rounded-md border border-divider bg-surface p-4">
            <SettingSwitch
              description="Keeps a connection open while Devventory is running, including in the system tray."
              isDisabled={remote.busy}
              isSelected={status.enabled}
              label="Allow remote shutdown"
              onChange={remote.setEnabled}
            />
            <div className="flex flex-wrap items-center gap-3 border-t border-divider pt-4">
              <p role="status" className="text-sm font-medium">
                {connectionLabels[status.connection]}
              </p>
              {status.connection === 'setupRequired' ||
              status.connection === 'signInRequired' ? (
                <Link
                  className="text-sm text-accent underline"
                  to="/settings/cloud-sync"
                >
                  Open Cloud Sync
                </Link>
              ) : null}
            </div>
          </div>
          <section
            aria-label="Paired phones"
            className="space-y-3 rounded-md border border-divider bg-surface p-4"
          >
            <div className="flex items-center justify-between gap-4">
              <h3 className="text-sm font-medium">Paired phones</h3>
              {status.enabled ? (
                <Button
                  isDisabled={remote.busy}
                  onPress={remote.startPairing}
                  size="sm"
                >
                  Pair a phone
                </Button>
              ) : null}
            </div>
            {status.phones.length === 0 ? (
              <p className="text-xs text-muted">No phones are paired.</p>
            ) : (
              <ul className="divide-y divide-divider">
                {status.phones.map((phone) => (
                  <li
                    className="flex items-center justify-between gap-4 py-2"
                    key={phone.id}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <IconDeviceMobile
                        aria-hidden="true"
                        className="shrink-0 text-muted"
                        size={ICON_SIZE.button}
                        stroke={ICON_STROKE}
                      />
                      <span className="truncate text-sm">{phone.name}</span>
                      <span className="shrink-0 text-xs text-muted">
                        Paired{' '}
                        {new Date(phone.pairedAt * 1000).toLocaleDateString()}
                      </span>
                    </div>
                    <Button
                      aria-label={`Remove ${phone.name}`}
                      isDisabled={remote.busy}
                      onPress={() => setRemoving(phone)}
                      size="sm"
                      variant="secondary"
                    >
                      Remove
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </section>
          {status.testMode ? (
            <section
              aria-label="Testing"
              className="space-y-4 rounded-md border border-divider bg-surface p-4"
            >
              <SettingSwitch
                description="Tests what your phone shows when an app with unsaved work stops the shutdown."
                isDisabled={remote.busy}
                isSelected={status.testBlock}
                label="Pretend an app blocks the shutdown"
                onChange={remote.setTestBlock}
              />
              <div className="space-y-2 border-t border-divider pt-4">
                <h3 className="text-sm font-medium">Test log</h3>
                {status.activity.length === 0 ? (
                  <p className="text-xs text-muted">
                    Nothing yet. Requests from your phone appear here until
                    Devventory restarts.
                  </p>
                ) : (
                  <ul
                    aria-label="Test log"
                    className="max-h-64 space-y-1 overflow-y-auto font-mono text-xs"
                  >
                    {status.activity.map((entry) => (
                      <li className="flex gap-3" key={entry.id}>
                        <time
                          className="shrink-0 text-muted tabular-nums"
                          dateTime={new Date(entry.at * 1000).toISOString()}
                        >
                          {new Date(entry.at * 1000).toLocaleTimeString()}
                        </time>
                        <span className="min-w-0 break-words">
                          {entry.message}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
          ) : null}
          <PhonePairingDialog
            busy={remote.busy}
            error={error}
            onAnswer={remote.answerPairing}
            onNewCode={remote.startPairing}
            pairing={status.pairing}
          />
        </>
      ) : null}
      <ConfirmDialog
        body={`${removing?.name} will no longer be able to shut down this laptop. You can pair it again later.`}
        isOpen={removing !== null}
        onConfirm={() => {
          if (removing) remote.removePhone(removing.id);
        }}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
        title="Remove this phone?"
      />
    </div>
  );
}
