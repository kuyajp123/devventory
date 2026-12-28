import { expect, test } from '@playwright/test';

test('turns on remote shutdown, pairs a phone and removes it', async ({
  page,
}) => {
  await page.goto('/settings/remote-shutdown');
  await expect(page.getByText('Test mode', { exact: true })).toBeVisible();
  await expect(page.getByText('Remote shutdown is off')).toBeVisible();
  await page.getByRole('switch', { name: 'Allow remote shutdown' }).focus();
  await page.keyboard.press('Space');
  await expect(page.getByText('Pair a phone to start')).toBeVisible();

  await page.getByRole('button', { name: 'Pair a phone' }).click();
  const dialog = page.getByRole('dialog');
  const code = dialog.getByRole('img', { name: 'Pairing QR code' });
  await expect(code).toBeVisible();
  expect(
    await code.evaluate((image: HTMLImageElement) => image.naturalWidth),
  ).toBeGreaterThan(0);
  await expect(dialog).toContainText('Allow this phone?', { timeout: 15_000 });
  await dialog.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect(
    page.getByText('Ready to receive requests from your phone'),
  ).toBeVisible();
  await expect(page.getByRole('list', { name: 'Test log' })).toContainText(
    'was paired',
  );

  await page.getByRole('button', { name: 'Remove Pixel 8' }).click();
  await dialog.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.getByText('No phones are paired.')).toBeVisible();
});

test('turns on real shutdown only after a confirmation', async ({ page }) => {
  await page.goto('/settings/remote-shutdown');
  const real = page.getByRole('switch', { name: 'Real shutdown' });
  await expect(real).not.toBeChecked();
  await real.focus();
  await page.keyboard.press('Space');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('really shut down this computer');
  await expect(real).not.toBeChecked();
  await dialog.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.getByText('Real shutdown is on')).toBeVisible();
  await expect(page.getByText('Test mode', { exact: true })).toHaveCount(0);

  await real.focus();
  await page.keyboard.press('Space');
  await expect(page.getByText('Test mode', { exact: true })).toBeVisible();
});

test('the countdown window fits its size and can be cancelled offline', async ({
  context,
  page,
}) => {
  await page.setViewportSize({ width: 420, height: 320 });
  await page.goto('/?window=remote-shutdown');
  await expect(page.getByRole('timer')).toHaveText(/^\d+$/);
  const cancel = page.getByRole('button', { name: 'Cancel shutdown' });
  await expect(cancel).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('Test mode')).toBeInViewport({ ratio: 1 });
  await context.setOffline(true);
  await cancel.click();
});
