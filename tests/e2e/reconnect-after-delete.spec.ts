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

test('new list syncs after phone refresh and all lists deleted', async ({ browser }) => {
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

  // create and sync a list, then delete it on both sides by delete on one and wait
  await laptop.getByRole('button', { name: '← Back' }).click();
  await laptop.getByTestId('new-list-name').fill('Old');
  await laptop.getByTestId('create-list').click();
  await expect(phone.getByTestId('list-card').filter({ hasText: 'Old' })).toBeVisible({ timeout: 45000 });

  // delete on laptop
  laptop.once('dialog', d => d.accept());
  await laptop.getByTestId('archive-list').click();
  await expect(laptop.getByTestId('list-card').filter({ hasText: 'Old' })).toHaveCount(0, { timeout: 10000 });

  await phone.reload();
  await expect(phone.getByText('Shopping lists')).toBeVisible({ timeout: 20000 });
  await phone.waitForTimeout(6000);

  await laptop.goto('/#/');
  await laptop.getByTestId('new-list-name').fill('After refresh');
  await laptop.getByTestId('create-list').click();
  await expect(phone.getByTestId('list-card').filter({ hasText: 'After refresh' })).toBeVisible({ timeout: 45000 });

  await phoneCtx.close();
  await laptopCtx.close();
});
