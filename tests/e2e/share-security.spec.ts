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

test('share security: invalid invite token is rejected', async ({ browser }) => {
  const ctx = await newLabContext(browser);
  const page = await ctx.newPage();
  await onboard(page, 'Guest');
  await page.goto('/#/join-list/some-list/not-a-valid-token');
  await page.getByTestId('join-list-request').click();
  await expect(page.getByText(/invalid|expired|damaged/i)).toBeVisible({ timeout: 10000 });
  await ctx.close();
});

test('share security: removed member does not receive future updates', async ({ browser }) => {
  test.setTimeout(120000);
  const ownerCtx = await newLabContext(browser);
  const owner = await ownerCtx.newPage();
  await onboard(owner, 'Owner');
  await owner.getByRole('button', { name: '← Back' }).click();
  await owner.getByTestId('new-list-name').fill('Family');
  await owner.getByTestId('create-list').click();
  await owner.getByTestId('item-name-input').fill('Milk');
  await owner.getByTestId('add-item').click();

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
  await guest.getByTestId('list-card').filter({ hasText: 'Family' }).click();
  await expect(guest.getByTestId('item-row')).toContainText('Milk');

  // Remove member
  await owner.getByRole('button', { name: /Remove / }).click();
  await expect(owner.getByText('Member removed.')).toBeVisible({ timeout: 10000 });

  // Owner adds new item after removal
  await owner.getByTestId('item-name-input').fill('Secret after removal');
  await owner.getByTestId('add-item').click();
  await expect(owner.getByTestId('item-row').filter({ hasText: 'Secret after removal' })).toBeVisible();

  // Owner shares again; guest should not receive new item
  await owner.getByTestId('share-list').click();
  const shareUrl2 = await owner.locator('[data-testid="share-panel"] input').inputValue();
  await guest.goto(shareUrl2);
  await guest.getByTestId('join-list-request').click();
  // No approval should happen for removed member; guest should not see new item
  await guest.waitForTimeout(4000);
  await guest.goto('/#/');
  await guest.getByTestId('list-card').filter({ hasText: 'Family' }).click();
  await expect(guest.getByTestId('item-row').filter({ hasText: 'Secret after removal' })).toHaveCount(0);

  await guestCtx.close();
  await ownerCtx.close();
});

test.fixme('share security: revoked device is wiped on reconnect', async ({ browser }) => {
  // Requires live revocation propagation.
});
