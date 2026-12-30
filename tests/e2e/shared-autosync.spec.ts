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

test('shared list auto syncs between two accounts after approval', async ({ browser }) => {
  test.setTimeout(120000);
  const ownerCtx = await newLabContext(browser);
  const owner = await ownerCtx.newPage();
  await onboard(owner, 'Owner');

  await owner.getByRole('button', { name: '← Back' }).click();
  await owner.getByTestId('new-list-name').fill('Family');
  await owner.getByTestId('create-list').click();
  await owner.getByTestId('item-name-input').fill('Milk');
  await owner.getByTestId('add-item').click();
  await expect(owner.getByTestId('item-row')).toContainText('Milk');

  await owner.getByTestId('share-list').click();
  const shareUrl = await owner.locator('[data-testid="share-panel"] input').inputValue();

  const guestCtx = await newLabContext(browser);
  const guest = await guestCtx.newPage();
  await onboard(guest, 'Guest');
  await guest.goto(shareUrl);
  await guest.getByTestId('join-list-request').click();
  await expect(owner.getByTestId('join-request')).toBeVisible({ timeout: 20000 });
  await owner.getByTestId('approve-join').click();
  await expect(guest.getByText('List shared with you')).toBeVisible({ timeout: 20000 });

  await guest.goto('/#/');
  await expect(guest.getByTestId('list-card').filter({ hasText: 'Family' })).toBeVisible({ timeout: 30000 });
  await guest.getByTestId('list-card').filter({ hasText: 'Family' }).click();
  await expect(guest.getByTestId('item-row').filter({ hasText: 'Milk' })).toBeVisible({ timeout: 30000 });

  // no manual sync - add item on owner, should appear on guest
  await owner.getByTestId('item-name-input').fill('Bread');
  await owner.getByTestId('add-item').click();
  await expect(guest.getByTestId('item-row').filter({ hasText: 'Bread' })).toBeVisible({ timeout: 45000 });

  // reverse direction
  await guest.getByTestId('item-name-input').fill('Eggs');
  await guest.getByTestId('add-item').click();
  await expect(owner.getByTestId('item-row').filter({ hasText: 'Eggs' })).toBeVisible({ timeout: 45000 });

  await guestCtx.close();
  await ownerCtx.close();
});
