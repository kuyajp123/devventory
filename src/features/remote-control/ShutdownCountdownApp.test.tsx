import { onlineManager } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ShutdownCountdownApp } from '@/features/remote-control/ShutdownCountdownApp';
import type { ShutdownCountdown } from '@/features/remote-control/models/remote-control';
import { remoteControlGateway } from '@/features/remote-control/services/remote-control.gateway';

const close = vi.hoisted(() => vi.fn());
const listeners = vi.hoisted(() => new Map<string, () => void>());
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ close }),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, listener: () => void) => {
    listeners.set(event, listener);
    return () => listeners.delete(event);
  }),
}));
vi.mock('@/features/remote-control/services/remote-control.gateway', () => ({
  remoteControlGateway: { countdown: vi.fn(), cancelCountdown: vi.fn() },
}));
const gateway = vi.mocked(remoteControlGateway);
const START = 1_798_000_000_000;
const counting: ShutdownCountdown = {
  phoneName: 'Pixel 8',
  mode: 'normal',
  state: 'countdown',
  refusal: null,
  endsAt: START + 60_000,
  testMode: true,
};
async function change(countdown: ShutdownCountdown) {
  gateway.countdown.mockResolvedValue(countdown);
  await act(async () => listeners.get('remote-control://changed')?.());
}

describe('Shutdown countdown window', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ now: START, shouldAdvanceTime: true });
    gateway.countdown.mockResolvedValue(counting);
    gateway.cancelCountdown.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    onlineManager.setOnline(true);
  });

  it('counts down, names the phone and says that it is a test', async () => {
    render(<ShutdownCountdownApp />);
    expect(await screen.findByRole('timer')).toHaveTextContent(/^60$|^59$/);
    expect(screen.getByText(/Pixel 8/)).toBeInTheDocument();
    expect(
      screen.getByText('Test mode: nothing will be shut down'),
    ).toBeInTheDocument();
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(screen.getByRole('timer')).toHaveTextContent(/^30$|^29$/);
    await act(async () => vi.advanceTimersByTime(90_000));
    expect(screen.getByRole('timer')).toHaveTextContent(/^0$/);
  });

  it.each(['light', 'dark'])(
    'follows the %s theme of the main window',
    async (theme) => {
      localStorage.setItem('heroui-theme', theme);
      render(<ShutdownCountdownApp />);
      await screen.findByRole('timer');
      expect(document.documentElement).toHaveAttribute('data-theme', theme);
    },
  );

  it('warns that a forced shutdown loses unsaved work', async () => {
    gateway.countdown.mockResolvedValue({ ...counting, mode: 'force' });
    render(<ShutdownCountdownApp />);
    expect(
      await screen.findByText(/unsaved work will be lost/i),
    ).toBeInTheDocument();
  });

  it('cancels with one press', async () => {
    render(<ShutdownCountdownApp />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Cancel shutdown' }),
    );
    expect(gateway.cancelCountdown).toHaveBeenCalledOnce();
    await change({ ...counting, state: 'cancelled' });
    expect(await screen.findByText('Shutdown cancelled')).toBeInTheDocument();
    expect(screen.queryByRole('timer')).toBeNull();
  });

  it('still opens and cancels without an internet connection', async () => {
    onlineManager.setOnline(false);
    render(<ShutdownCountdownApp />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Cancel shutdown' }),
    );
    expect(gateway.cancelCountdown).toHaveBeenCalledOnce();
  });

  it('says what to do if cancelling fails', async () => {
    gateway.cancelCountdown.mockRejectedValue(new Error('failed'));
    render(<ShutdownCountdownApp />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Cancel shutdown' }),
    );
    expect(await screen.findByText(/Close this window/)).toHaveRole('alert');
  });

  it('says why Windows refused instead of guessing', async () => {
    render(<ShutdownCountdownApp />);
    await screen.findByRole('timer');
    await change({
      ...counting,
      state: 'blocked',
      testMode: false,
      refusal: 'this computer is locked',
    });
    expect(
      await screen.findByText(
        'Windows did not shut down: this computer is locked.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/unsaved work/)).toBeNull();
  });

  it('never says that a real shutdown is a test', async () => {
    gateway.countdown.mockResolvedValue({ ...counting, testMode: false });
    render(<ShutdownCountdownApp />);
    await screen.findByRole('timer');
    expect(screen.queryByText(/test/i)).toBeNull();
  });

  it.each([
    [
      'shutting_down',
      true,
      'Windows would shut down now. Nothing was shut down.',
    ],
    ['shutting_down', false, 'Windows is closing your apps.'],
    [
      'blocked',
      true,
      'This computer is still on. An app may have unsaved work.',
    ],
    [
      'blocked',
      false,
      'This computer is still on. An app may have unsaved work.',
    ],
  ] as const)('explains %s (test: %s)', async (state, testMode, text) => {
    render(<ShutdownCountdownApp />);
    await screen.findByRole('timer');
    await change({ ...counting, state, testMode });
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Cancel shutdown' }),
    ).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(close).toHaveBeenCalledOnce();
  });
});
