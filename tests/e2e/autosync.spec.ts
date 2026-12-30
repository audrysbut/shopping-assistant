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

test('auto sync: item appears on other device without manual sync', async ({ browser }) => {
  test.setTimeout(120000);
  const contextA = await newLabContext(browser);
  const pageA = await contextA.newPage();
  await onboard(pageA, 'Device A');
  await pageA.getByRole('button', { name: '← Back' }).click();
  await pageA.getByTestId('new-list-name').fill('Auto');
  await pageA.getByTestId('create-list').click();
  await pageA.getByTestId('item-name-input').fill('Apples');
  await pageA.getByTestId('add-item').click();

  // Pair device B (different device identity, same account)
  await pageA.getByTestId('open-settings').click();
  await pageA.getByRole('button', { name: 'Add device (pairing code)' }).click();
  const pairUrl = await pageA.locator('[data-testid="pair-host-panel"] input').inputValue();

  const contextB = await newLabContext(browser);
  const pageB = await contextB.newPage();
  await pageB.goto(pairUrl);
  await pageB.getByRole('button', { name: 'Request pairing' }).click();
  await expect(pageA.getByText('Pairing request received.')).toBeVisible({ timeout: 20000 });
  await pageA.getByRole('button', { name: 'Approve pairing', exact: true }).click();
  await expect(pageB.getByText('Shopping lists')).toBeVisible({ timeout: 20000 });

  // no manual sync click - wait for auto sync
  await pageB.goto('/#/');
  await expect(pageB.getByTestId('list-card').filter({ hasText: 'Auto' })).toBeVisible({ timeout: 45000 });

  await contextB.close();
  await contextA.close();
});
