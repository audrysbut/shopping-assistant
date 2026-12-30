import { expect, test } from '@playwright/test';
import fs from 'node:fs/promises';
import { collectPageErrors, newLabContext } from './helpers';

test('real app: onboarding, lists/items CRUD, devices, backup export/import', async ({ browser }) => {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const errors = collectPageErrors(page);

  await page.goto('/#/');
  await page.getByTestId('onboarding').waitFor();
  await page.getByTestId('device-name-input').fill('Laptop');
  const phrase = (await page.getByTestId('recovery-phrase').innerText()).trim();
  await page.getByTestId('confirm-phrase').check();
  await page.getByTestId('create-account').click();
  await page.getByTestId('settings-screen').waitFor({ timeout: 15000 });

  await expect(page.getByTestId('device-row')).toHaveCount(1);
  await expect(page.getByTestId('device-row')).toContainText('Laptop');
  await expect(page.getByTestId('device-row')).toContainText('This device');

  // Create list and items
  await page.getByRole('button', { name: '← Back' }).click();
  await page.getByTestId('new-list-name').fill('Groceries');
  await page.getByTestId('create-list').click();
  await expect(page.getByTestId('list-title')).toHaveText('Groceries');

  await page.getByTestId('item-name-input').fill('Milk');
  await page.getByTestId('item-qty-input').fill('2');
  await page.getByTestId('add-item').click();
  await expect(page.getByTestId('item-row')).toHaveCount(1);
  await expect(page.getByTestId('item-row')).toContainText('Milk');

  await page.getByTestId('item-checkbox').click();
  await expect(page.getByTestId('item-row')).toHaveClass(/checked/);

  await page.getByTestId('edit-item').click();
  await page.getByTestId('edit-item-name').fill('Oat milk');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByTestId('item-row')).toContainText('Oat milk');

  await page.getByTestId('delete-item').click();
  await expect(page.getByTestId('items-empty')).toBeVisible();

  await page.getByTestId('item-name-input').fill('Bread');
  await page.getByTestId('add-item').click();
  await expect(page.getByTestId('item-row')).toHaveCount(1);

  // Export backup
  await page.getByTestId('open-settings').click();
  await page.getByTestId('backup-phrase').fill(phrase);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('export-backup').click(),
  ]);
  const backupPath = test.info().outputPath('backup.json');
  await download.saveAs(backupPath);
  const backupText = await fs.readFile(backupPath, 'utf8');
  expect(backupText).toContain('shopping-assistant-encrypted-backup');

  // Import into fresh context
  const context2 = await browser.newContext();
  const page2 = await context2.newPage();
  await page2.goto('/#/settings'); // no profile => onboarding shown
  await page2.goto('/#/');
  await page2.getByTestId('onboarding').waitFor();
  // create temp account then import backup over it
  await page2.getByTestId('device-name-input').fill('Temp');
  const phrase2 = (await page2.getByTestId('recovery-phrase').innerText()).trim();
  await page2.getByTestId('confirm-phrase').check();
  await page2.getByTestId('create-account').click();
  await page2.getByTestId('settings-screen').waitFor({ timeout: 15000 });
  await page2.getByTestId('import-phrase').fill(phrase);
  await page2.getByTestId('import-backup-file').setInputFiles(backupPath);
  await expect(page2.getByText('Backup imported')).toBeVisible({ timeout: 15000 });
  await page2.goto('/#/');
  await expect(page2.getByTestId('list-card')).toHaveCount(1);
  await page2.getByTestId('list-card').click();
  await expect(page2.getByTestId('item-row')).toContainText('Bread');

  expect(errors.filter(e => !e.includes('RxDB')).length).toBeLessThan(5);
  await context2.close();
  await context.close();
});

test('real app: same-account sync merges lists between two devices', async ({ browser }) => {
  test.setTimeout(90000);
  const contextA = await newLabContext(browser, { acceptDownloads: true });
  const pageA = await contextA.newPage();
  await pageA.goto('/#/');
  await pageA.getByTestId('onboarding').waitFor();
  await pageA.getByTestId('device-name-input').fill('Device A');
  const phrase = (await pageA.getByTestId('recovery-phrase').innerText()).trim();
  await pageA.getByTestId('confirm-phrase').check();
  await pageA.getByTestId('create-account').click();
  await pageA.getByTestId('settings-screen').waitFor({ timeout: 15000 });

  // create list on A
  await pageA.getByRole('button', { name: '← Back' }).click();
  await pageA.getByTestId('new-list-name').fill('Shared Groceries');
  await pageA.getByTestId('create-list').click();
  await pageA.getByTestId('item-name-input').fill('Apples');
  await pageA.getByTestId('add-item').click();
  await expect(pageA.getByTestId('item-row')).toContainText('Apples');

  // export backup
  await pageA.getByTestId('open-settings').click();
  await pageA.getByTestId('backup-phrase').fill(phrase);
  const [download] = await Promise.all([pageA.waitForEvent('download'), pageA.getByTestId('export-backup').click()]);
  const backupPath = test.info().outputPath('sync-backup.json');
  await download.saveAs(backupPath);

  // device B imports backup
  const contextB = await newLabContext(browser);
  const pageB = await contextB.newPage();
  await pageB.goto('/#/');
  await pageB.getByTestId('onboarding').waitFor();
  await pageB.getByTestId('device-name-input').fill('Device B');
  await pageB.getByTestId('confirm-phrase').check();
  await pageB.getByTestId('create-account').click();
  await pageB.getByTestId('settings-screen').waitFor({ timeout: 15000 });
  await pageB.getByTestId('import-phrase').fill(phrase);
  await pageB.getByTestId('import-backup-file').setInputFiles(backupPath);
  await expect(pageB.getByText('Backup imported')).toBeVisible({ timeout: 15000 });

  // B adds an item
  await pageB.goto('/#/');
  await pageB.getByTestId('list-card').click();
  await expect(pageB.getByTestId('item-row')).toContainText('Apples');
  await pageB.getByTestId('item-name-input').fill('Bananas');
  await pageB.getByTestId('add-item').click();
  await expect(pageB.getByTestId('item-row')).toHaveCount(2);

  // Sync B -> A
  await pageB.getByTestId('open-settings').click();
  await pageB.getByTestId('sync-create-invite').click();
  await expect(pageB.getByTestId('sync-invite-url')).toBeVisible({ timeout: 15000 });
  const inviteUrl = await pageB.getByTestId('sync-invite-url').inputValue();

  await pageA.getByTestId('sync-join-input').fill(inviteUrl);
  await pageA.getByTestId('sync-join').click();
  await expect(pageA.getByTestId('sync-status')).toContainText('connected', { timeout: 30000 });

  // A should see Bananas after sync
  await pageA.goto('/#/');
  await pageA.getByTestId('list-card').click();
  await expect(pageA.getByTestId('item-row').filter({ hasText: 'Bananas' })).toBeVisible({ timeout: 15000 });

  await contextB.close();
  await contextA.close();
});
