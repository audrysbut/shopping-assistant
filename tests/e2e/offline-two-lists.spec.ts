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

test('offline catchup syncs two lists and their items', async ({ browser }) => {
  test.setTimeout(120000);
  const laptopCtx = await newLabContext(browser);
  const laptop = await laptopCtx.newPage();
  await onboard(laptop, 'Laptop');

  await laptop.getByRole('button', { name: 'Add device (pairing code)' }).click();
  const pairUrl = await laptop.locator('[data-testid="pair-host-panel"] input').inputValue();
  const phoneCtx = await newLabContext(browser);
  const phone = await phoneCtx.newPage();
  await phone.goto(pairUrl);
  await phone.getByRole('button', { name: 'Request pairing' }).click();
  await expect(laptop.getByText('Pairing request received.')).toBeVisible({ timeout: 20000 });
  await laptop.getByRole('button', { name: 'Approve pairing', exact: true }).click();
  await expect(phone.getByText('Shopping lists')).toBeVisible({ timeout: 20000 });
  await expect(phone.getByTestId('autosync-status')).toContainText(/connected|listening/i, { timeout: 30000 });
  await phone.waitForTimeout(2000);

  await phoneCtx.setOffline(true);
  await phone.waitForTimeout(1000);

  await laptop.getByRole('button', { name: '← Back' }).click();
  await laptop.getByTestId('new-list-name').fill('Groceries');
  await laptop.getByTestId('create-list').click();
  await laptop.getByTestId('item-name-input').fill('Milk');
  await laptop.getByTestId('add-item').click();

  await laptop.goto('/#/');
  await laptop.getByTestId('new-list-name').fill('Hardware');
  await laptop.getByTestId('create-list').click();
  await laptop.getByTestId('item-name-input').fill('Nails');
  await laptop.getByTestId('add-item').click();

  await phoneCtx.setOffline(false);
  await phone.goto('/#/');
  await expect(phone.getByTestId('list-card').filter({ hasText: 'Groceries' })).toBeVisible({ timeout: 45000 });
  await expect(phone.getByTestId('list-card').filter({ hasText: 'Hardware' })).toBeVisible({ timeout: 45000 });

  await phone.getByTestId('list-card').filter({ hasText: 'Groceries' }).click();
  await expect(phone.getByTestId('item-row').filter({ hasText: 'Milk' })).toBeVisible({ timeout: 45000 });
  await phone.goto('/#/');
  await phone.getByTestId('list-card').filter({ hasText: 'Hardware' }).click();
  await expect(phone.getByTestId('item-row').filter({ hasText: 'Nails' })).toBeVisible({ timeout: 45000 });

  await phoneCtx.close();
  await laptopCtx.close();
});
