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
