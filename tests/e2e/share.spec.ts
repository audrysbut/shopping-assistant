import { expect, test } from '@playwright/test';
import { collectPageErrors, newLabContext } from './helpers';

async function onboard(page: any, name: string) {
  await page.goto('/#/');
  await page.getByTestId('onboarding').waitFor();
  await page.getByTestId('device-name-input').fill(name);
  await page.getByTestId('confirm-phrase').check();
  await page.getByTestId('create-account').click();
  await page.getByTestId('settings-screen').waitFor({ timeout: 15000 });
}

test('share list: owner approves join request and recipient receives list', async ({ browser }) => {
  test.setTimeout(90000);
  const ownerCtx = await newLabContext(browser);
  const owner = await ownerCtx.newPage();
  const ownerErrors = collectPageErrors(owner);

  await onboard(owner, 'Owner');
  await owner.getByRole('button', { name: '← Back' }).click();
  await owner.getByTestId('new-list-name').fill('Family');
  await owner.getByTestId('create-list').click();
  await owner.getByTestId('item-name-input').fill('Milk');
  await owner.getByTestId('add-item').click();
  await expect(owner.getByTestId('item-row')).toContainText('Milk');

  await owner.getByTestId('share-list').click();
  await expect(owner.getByTestId('share-panel')).toBeVisible();
  const shareUrl = await owner.locator('[data-testid="share-panel"] input').inputValue();
  expect(shareUrl).toContain('#/join-list/');

  const guestCtx = await newLabContext(browser);
  const guest = await guestCtx.newPage();
  await onboard(guest, 'Guest');
  await guest.goto(shareUrl);
  await expect(guest.getByTestId('join-list-screen')).toBeVisible();
  await guest.getByTestId('join-list-request').click();

  await expect(owner.getByTestId('join-request')).toBeVisible({ timeout: 20000 });
  await owner.getByTestId('approve-join').click();

  await expect(guest.getByText('List shared with you')).toBeVisible({ timeout: 20000 });
  await guest.goto('/#/');
  await expect(guest.getByTestId('list-card').filter({ hasText: 'Family' })).toBeVisible({ timeout: 15000 });
  await guest.getByTestId('list-card').filter({ hasText: 'Family' }).click();
  await expect(guest.getByTestId('item-row')).toContainText('Milk');

  expect(ownerErrors.filter(e => !e.includes('RxDB')).length).toBeLessThan(5);
  await guestCtx.close();
  await ownerCtx.close();
});

test('owner can remove shared member', async ({ browser }) => {
  test.setTimeout(90000);
  const ownerCtx = await newLabContext(browser);
  const owner = await ownerCtx.newPage();
  await onboard(owner, 'Owner');
  await owner.getByRole('button', { name: '← Back' }).click();
  await owner.getByTestId('new-list-name').fill('Shared');
  await owner.getByTestId('create-list').click();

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

  // owner removes member
  await owner.getByRole('button', { name: /Remove / }).click();
  await expect(owner.getByText('Member removed.')).toBeVisible({ timeout: 10000 });

  await guestCtx.close();
  await ownerCtx.close();
});

test('owner can deny share join request', async ({ browser }) => {
  test.setTimeout(90000);
  const ownerCtx = await newLabContext(browser);
  const owner = await ownerCtx.newPage();
  await onboard(owner, 'Owner');
  await owner.getByRole('button', { name: '← Back' }).click();
  await owner.getByTestId('new-list-name').fill('Private');
  await owner.getByTestId('create-list').click();
  await owner.getByTestId('share-list').click();
  const shareUrl = await owner.locator('[data-testid="share-panel"] input').inputValue();

  const guestCtx = await newLabContext(browser);
  const guest = await guestCtx.newPage();
  await onboard(guest, 'Guest');
  await guest.goto(shareUrl);
  await guest.getByTestId('join-list-request').click();
  await expect(owner.getByTestId('join-request')).toBeVisible({ timeout: 20000 });
  await owner.getByTestId('deny-join').click();
  await expect(guest.getByText('Join request was denied.')).toBeVisible({ timeout: 20000 });
  await guestCtx.close();
  await ownerCtx.close();
});

test('share join rejects invalid invite token', async ({ browser }) => {
  const ctx = await newLabContext(browser);
  const page = await ctx.newPage();
  await onboard(page, 'Guest');
  await page.goto('/#/join-list/some-list/not-a-valid-token');
  await expect(page.getByTestId('join-list-screen')).toBeVisible();
  await page.getByTestId('join-list-request').click();
  await expect(page.getByText(/invalid|expired|damaged/i)).toBeVisible({ timeout: 10000 });
  await ctx.close();
});
