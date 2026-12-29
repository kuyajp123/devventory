import { onlineManager } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteControlSettingsSection } from '@/features/remote-control/components/RemoteControlSettingsSection';
import type { RemoteControlStatus } from '@/features/remote-control/models/remote-control';
import { remoteControlGateway } from '@/features/remote-control/services/remote-control.gateway';
import { TauriCommandError } from '@/shared/infrastructure/tauri/tauri-error';
import { renderWithProviders } from '@/test/render';

const listeners = vi.hoisted(() => new Map<string, () => void>());
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, listener: () => void) => {
    listeners.set(event, listener);
    return () => listeners.delete(event);
  }),
}));
vi.mock('@/features/remote-control/services/remote-control.gateway', () => ({
  remoteControlGateway: {
    status: vi.fn(),
    setEnabled: vi.fn(),
    startPairing: vi.fn(),
    answerPairing: vi.fn(),
    removePhone: vi.fn(),
    setTestMode: vi.fn(),
    setTestBlock: vi.fn(),
  },
}));
const gateway = vi.mocked(remoteControlGateway);
const phone = {
  id: '33333333-3333-4333-8333-333333333333',
  name: 'Pixel 8',
  pairedAt: 1_798_000_000,
};
const ready: RemoteControlStatus = {
  enabled: true,
  testMode: true,
  testModeAvailable: true,
  connection: 'connected',
  phones: [phone],
  pairing: null,
  testBlock: false,
  activity: [],
};
const waiting: RemoteControlStatus['pairing'] = {
  state: 'waiting',
  qrCode: '<svg xmlns="http://www.w3.org/2000/svg"/>',
  expiresAt: 1_798_000_300,
  phoneName: null,
};
function show(status: RemoteControlStatus) {
  gateway.status.mockResolvedValue(status);
  renderWithProviders(
    <MemoryRouter>
      <RemoteControlSettingsSection />
    </MemoryRouter>,
  );
}

describe('Remote shutdown settings', () => {
  beforeEach(() => vi.clearAllMocks());

  it('says that nothing is shut down in test mode', async () => {
    show(ready);
    expect(await screen.findByText('Test mode')).toBeInTheDocument();
    expect(
      screen.getByText(/nothing is shut down in test mode/i),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('switch', { name: 'Real shutdown' }),
    ).not.toBeChecked();
  });

  it('turns on real shutdown only after a confirmation', async () => {
    gateway.setTestMode.mockResolvedValue({ ...ready, testMode: false });
    show(ready);
    const real = await screen.findByRole('switch', { name: 'Real shutdown' });
    await userEvent.click(real);
    let dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Turn on real shutdown?');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' }),
    );
    expect(gateway.setTestMode).not.toHaveBeenCalled();
    expect(screen.getByText('Test mode')).toBeInTheDocument();

    await userEvent.click(real);
    dialog = await screen.findByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Confirm' }),
    );
    expect(gateway.setTestMode).toHaveBeenCalledExactlyOnceWith(false);
    expect(await screen.findByText('Real shutdown is on')).toBeInTheDocument();
    expect(screen.queryByText('Test mode')).toBeNull();
  });

  it('returns to test mode at once and hides what only works there', async () => {
    gateway.setTestMode.mockResolvedValue(ready);
    show({
      ...ready,
      testMode: false,
      activity: [
        { id: 1, at: 1_798_000_000, message: 'Shutdown cancelled: test' },
      ],
    });
    expect(await screen.findByText('Real shutdown is on')).toBeInTheDocument();
    expect(
      within(screen.getByRole('list', { name: 'Activity log' })).getByText(
        'Shutdown cancelled: test',
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('switch', {
        name: 'Pretend an app blocks the shutdown',
      }),
    ).toBeNull();
    await userEvent.click(
      screen.getByRole('switch', { name: 'Real shutdown' }),
    );
    expect(gateway.setTestMode).toHaveBeenCalledExactlyOnceWith(true);
    expect(await screen.findByText('Test mode')).toBeInTheDocument();
  });

  it('is off until the user turns it on', async () => {
    gateway.setEnabled.mockResolvedValue({ ...ready, connection: 'noPhones' });
    show({ ...ready, enabled: false, connection: 'off', phones: [] });
    expect(
      await screen.findByText('Remote shutdown is off'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pair a phone' })).toBeNull();

    await userEvent.click(
      screen.getByRole('switch', { name: 'Allow remote shutdown' }),
    );
    expect(gateway.setEnabled).toHaveBeenCalledWith(true);
    expect(
      await screen.findByRole('button', { name: 'Pair a phone' }),
    ).toBeInTheDocument();
  });

  it('has no test options in the installed app', async () => {
    show({ ...ready, testMode: false, testModeAvailable: false });
    expect(
      await screen.findByRole('switch', { name: 'Allow remote shutdown' }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('switch')).toHaveLength(1);
    expect(screen.queryByText(/test|real/i)).toBeNull();
    expect(screen.getByText('Activity log')).toBeInTheDocument();
  });

  it('confirms before a phone can really shut down the laptop', async () => {
    const off = {
      ...ready,
      enabled: false,
      testMode: false,
      testModeAvailable: false,
      connection: 'off',
      phones: [],
    } as const satisfies RemoteControlStatus;
    gateway.setEnabled.mockResolvedValue({
      ...off,
      enabled: true,
      connection: 'noPhones',
    });
    show(off);
    const allow = await screen.findByRole('switch', {
      name: 'Allow remote shutdown',
    });
    await userEvent.click(allow);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Allow remote shutdown?');
    expect(gateway.setEnabled).not.toHaveBeenCalled();
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Confirm' }),
    );
    expect(gateway.setEnabled).toHaveBeenCalledExactlyOnceWith(true);

    gateway.setEnabled.mockResolvedValue(off);
    await screen.findByRole('button', { name: 'Pair a phone' });
    await userEvent.click(allow);
    expect(gateway.setEnabled).toHaveBeenLastCalledWith(false);
  });

  it.each(['setupRequired', 'signInRequired'] as const)(
    'links to Cloud Sync when the account is not ready (%s)',
    async (connection) => {
      show({ ...ready, connection });
      expect(
        await screen.findByRole('link', { name: 'Open Cloud Sync' }),
      ).toHaveAttribute('href', '/settings/cloud-sync');
    },
  );

  it('shows a QR code and asks before trusting the phone', async () => {
    gateway.startPairing.mockResolvedValue({ ...ready, pairing: waiting });
    gateway.answerPairing.mockResolvedValue(ready);
    show(ready);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Pair a phone' }),
    );
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByRole('img', { name: 'Pairing QR code' }),
    ).toHaveAttribute('src', expect.stringMatching(/^data:image\/svg\+xml,/));
    expect(within(dialog).queryByRole('button', { name: 'Allow' })).toBeNull();

    gateway.status.mockResolvedValue({
      ...ready,
      pairing: { ...waiting, state: 'confirm', phoneName: 'New phone' },
    });
    listeners.get('remote-control://changed')?.();
    expect(await within(dialog).findByText(/New phone/)).toBeInTheDocument();
    expect(within(dialog).queryByRole('img')).toBeNull();
    gateway.status.mockResolvedValue(ready);
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Allow' }),
    );
    expect(gateway.answerPairing).toHaveBeenCalledExactlyOnceWith(true);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it.each([
    ['confirm', "Don't allow"],
    ['waiting', 'Cancel'],
  ] as const)('refuses the phone when %s is dismissed', async (state, name) => {
    gateway.answerPairing.mockResolvedValue(ready);
    show({ ...ready, pairing: { ...waiting, state, phoneName: 'Other' } });
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name }));
    expect(gateway.answerPairing).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each(['failed', 'expired'] as const)(
    'offers a new code after the old one %s',
    async (state) => {
      gateway.startPairing.mockResolvedValue({ ...ready, pairing: waiting });
      show({ ...ready, pairing: { ...waiting, state } });
      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).queryByRole('img')).toBeNull();
      await userEvent.click(
        within(dialog).getByRole('button', { name: 'Show a new code' }),
      );
      expect(gateway.startPairing).toHaveBeenCalledOnce();
    },
  );

  it('explains why a phone could not be paired', async () => {
    gateway.startPairing.mockRejectedValue(
      new TauriCommandError('start_phone_pairing', {
        code: 'REMOTE_CONTROL_OFFLINE',
        message: 'The server is unreachable.',
      }),
    );
    show(ready);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Pair a phone' }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The server is unreachable.',
    );
  });

  it('removes a phone only after a confirmation', async () => {
    gateway.removePhone.mockResolvedValue({ ...ready, phones: [] });
    show(ready);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Remove Pixel 8' }),
    );
    expect(gateway.removePhone).not.toHaveBeenCalled();
    await userEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', {
        name: 'Confirm',
      }),
    );
    expect(gateway.removePhone).toHaveBeenCalledExactlyOnceWith(phone.id);
    expect(
      await screen.findByText('No phones are paired.'),
    ).toBeInTheDocument();
  });

  it('can be turned off without an internet connection', async () => {
    gateway.setEnabled.mockResolvedValue({ ...ready, enabled: false });
    onlineManager.setOnline(false);
    try {
      show(ready);
      await userEvent.click(
        await screen.findByRole('switch', { name: 'Allow remote shutdown' }),
      );
      expect(gateway.setEnabled).toHaveBeenCalledExactlyOnceWith(false);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('shows the test log and can pretend that an app blocks the shutdown', async () => {
    gateway.setTestBlock.mockResolvedValue({ ...ready, testBlock: true });
    show({
      ...ready,
      activity: [
        {
          id: 1,
          at: 1_798_000_000,
          message:
            '[TEST MODE] Countdown finished. Windows would shut down now. Nothing was shut down.',
        },
      ],
    });
    expect(
      within(await screen.findByRole('list', { name: 'Test log' })).getByText(
        /Nothing was shut down/,
      ),
    ).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole('switch', {
        name: 'Pretend an app blocks the shutdown',
      }),
    );
    expect(gateway.setTestBlock).toHaveBeenCalledExactlyOnceWith(true);
  });
});
