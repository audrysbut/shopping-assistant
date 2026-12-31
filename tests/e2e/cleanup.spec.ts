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

test('cleanup: force delete removes deleted item tombstone', async ({ browser }) => {
  const ctx = await newLabContext(browser);
  const page = await ctx.newPage();
  await onboard(page, 'Laptop');
  await page.getByRole('button', { name: '← Back' }).click();
  await page.getByTestId('new-list-name').fill('Groceries');
  await page.getByTestId('create-list').click();
  await page.getByTestId('item-name-input').fill('Milk');
  await page.getByTestId('add-item').click();
  await page.getByTestId('delete-item').click();
  await expect(page.getByTestId('items-empty')).toBeVisible();

  await page.getByTestId('open-settings').click();
  await expect(page.getByTestId('cleanup-panel')).toContainText('Milk');
  await page.getByTestId('cleanup-force-delete').click();
  await expect(page.getByTestId('cleanup-panel')).toContainText('No pending deleted items');
  await ctx.close();
});

test('cleanup: delete now is disabled when item has no sync ack', async ({ browser }) => {
  const ctx = await newLabContext(browser);
  const page = await ctx.newPage();
  await onboard(page, 'Laptop');
  await page.getByRole('button', { name: '← Back' }).click();
  await page.getByTestId('new-list-name').fill('Groceries');
  await page.getByTestId('create-list').click();
  await page.getByTestId('item-name-input').fill('Milk');
  await page.getByTestId('add-item').click();
  await page.getByTestId('delete-item').click();

  await page.getByTestId('open-settings').click();
  await expect(page.getByTestId('cleanup-panel')).toContainText('Milk');
  await expect(page.getByTestId('cleanup-delete-now')).toBeDisabled();
  await ctx.close();
});

test('cleanup: force delete stays deleted after refresh when other device still has tombstone', async ({ browser }) => {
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

  await laptop.getByRole('button', { name: '← Back' }).click();
  await laptop.getByTestId('new-list-name').fill('Groceries');
  await laptop.getByTestId('create-list').click();
  await laptop.getByTestId('item-name-input').fill('Milk');
  await laptop.getByTestId('add-item').click();
  await expect(phone.getByTestId('list-card').filter({ hasText: 'Groceries' })).toBeVisible({ timeout: 45000 });

  await laptop.getByTestId('delete-item').click();
  await phone.goto('/#/'); // ensure sync
  await phone.getByTestId('list-card').filter({ hasText: 'Groceries' }).click();
  await expect(phone.getByTestId('items-empty')).toBeVisible({ timeout: 45000 });

  await phone.getByTestId('open-settings').click();
  await expect(phone.getByTestId('cleanup-panel')).toContainText('Milk');
  await phone.getByTestId('cleanup-force-delete').click();
  await expect(phone.getByTestId('cleanup-panel')).toContainText('No pending deleted items');

  await phone.reload();
  await phone.getByTestId('open-settings').click();
  await expect(phone.getByTestId('cleanup-panel')).toContainText('No pending deleted items', { timeout: 20000 });

  await phoneCtx.close();
  await laptopCtx.close();
});

test('cleanup: delete now becomes available after other device syncs deletion', async ({ browser }) => {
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

  await laptop.getByRole('button', { name: '← Back' }).click();
  await laptop.getByTestId('new-list-name').fill('Groceries');
  await laptop.getByTestId('create-list').click();
  await laptop.getByTestId('item-name-input').fill('Milk');
  await laptop.getByTestId('add-item').click();
  await expect(phone.getByTestId('list-card').filter({ hasText: 'Groceries' })).toBeVisible({ timeout: 45000 });

  await laptop.getByTestId('delete-item').click();
  await phone.goto('/#/');
  await phone.getByTestId('list-card').filter({ hasText: 'Groceries' }).click();
  await expect(phone.getByTestId('items-empty')).toBeVisible({ timeout: 45000 });

  await laptop.getByTestId('open-settings').click();
  await expect(async () => {
    await laptop.getByRole('button', { name: 'Refresh' }).click();
    await expect(laptop.getByTestId('cleanup-delete-now')).toBeEnabled();
  }).toPass({ timeout: 45000 });
  await laptop.getByTestId('cleanup-delete-now').click();
  await expect(laptop.getByTestId('cleanup-panel')).toContainText('No pending deleted items');

  await phoneCtx.close();
  await laptopCtx.close();
});
