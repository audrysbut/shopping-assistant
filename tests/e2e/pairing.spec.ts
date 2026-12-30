import { expect, test } from '@playwright/test';
import { newLabContext } from './helpers';

async function onboard(page: any, name: string) {
  await page.goto('/#/');
  await page.getByTestId('onboarding').waitFor();
  await page.getByTestId('device-name-input').fill(name);
  await page.getByTestId('confirm-phrase').check();
  await page.getByTestId('create-account').click();
  await page.getByTestId('settings-screen').waitFor({ timeout: 15000 });
}

test('device pairing: new device joins account', async ({ browser }) => {
  test.setTimeout(90000);
  const ownerCtx = await newLabContext(browser);
  const owner = await ownerCtx.newPage();
  await onboard(owner, 'Owner laptop');
  await owner.getByRole('button', { name: 'Add device (pairing code)' }).click();
  const url = await owner.locator('[data-testid="pair-host-panel"] input').inputValue();

  const joinCtx = await newLabContext(browser);
  const joiner = await joinCtx.newPage();
  await joiner.goto(url);
  await joiner.getByRole('button', { name: 'Request pairing' }).click();
  await expect(owner.getByText('Pairing request received.')).toBeVisible({ timeout: 20000 });
  await owner.getByRole('button', { name: 'Approve pairing' }).click();
  await expect(joiner.getByText('Shopping lists')).toBeVisible({ timeout: 20000 });
  await ownerCtx.close(); await joinCtx.close();
});

test('revoked device is wiped on reconnect', async ({ browser }) => {
  test.setTimeout(120000);
  const ownerCtx = await newLabContext(browser);
  const owner = await ownerCtx.newPage();
  await onboard(owner, 'Owner laptop');
  await owner.getByRole('button', { name: 'Add device (pairing code)' }).click();
  const url = await owner.locator('[data-testid="pair-host-panel"] input').inputValue();

  const joinCtx = await newLabContext(browser);
  const joiner = await joinCtx.newPage();
  await joiner.goto(url);
  await joiner.getByRole('button', { name: 'Request pairing' }).click();
  await expect(owner.getByText('Pairing request received.')).toBeVisible({ timeout: 20000 });
  await owner.getByRole('button', { name: 'Approve pairing' }).click();
  await expect(joiner.getByText('Shopping lists')).toBeVisible({ timeout: 20000 });

  // Owner removes the joined device
  owner.once('dialog', d => d.accept());
  await expect(owner.getByRole('button', { name: 'Remove', exact: true })).toBeVisible({ timeout: 10000 });
  await owner.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(owner.getByText('Device "New device" removed.')).toBeVisible({ timeout: 10000 });

  // Joiner syncs and should be wiped
  await joiner.goto('/#/settings');
  await joiner.getByTestId('sync-create-invite').click();
  const joinerInvite = await joiner.getByTestId('sync-invite-url').inputValue();
  await owner.getByTestId('sync-join-input').fill(joinerInvite);
  await owner.getByTestId('sync-join').click();
  await expect(joiner.getByTestId('onboarding')).toBeVisible({ timeout: 30000 });

  await ownerCtx.close(); await joinCtx.close();
});
