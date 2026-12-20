import { expect } from '../../fixtures';
import { test } from '../../fixtures/mock-relay';

test.describe('Create menu @auth', () => {
  test.beforeEach(async ({
    authenticatedPage: page, isMobile, waitForNostrReady: waitForAppReady,
  }) => {
    await page.emulateMedia({ colorScheme: isMobile ? 'dark' : 'light' });
    await page.goto('/');
    await waitForAppReady();
    const create = page.getByRole('button', { name: 'Create new content', exact: true });
    if (isMobile) await create.tap();
    else await create.click();
  });

  for (const [label, selector] of [
    ['Note', 'app-note-editor-dialog .content-textarea'],
    ['Article', '[role="dialog"] h2:text-is("New Article")'],
    ['Media', '[role="dialog"] h2:text-is("Post Media")'],
    ['Message', '[role="dialog"] h2:text-is("Start New Chat")'],
  ]) {
    test(`opens the ${label} editor from the toolbar`, async ({
      authenticatedPage: page, isMobile, saveConsoleLogs,
    }) => {
      const menu = page.locator('app-create-menu, app-create-options-sheet');
      const option = menu.getByText(label, { exact: true });
      if (isMobile) await option.tap();
      else await option.click();
      await expect(menu).toBeHidden();
      await expect(page.locator(selector).first()).toBeVisible();
      await saveConsoleLogs(`create-${label}`);
    });
  }

  test('opens the list editor from the expanded menu', async ({
    authenticatedPage: page, saveConsoleLogs,
  }) => {
    const menu = page.locator('app-create-menu, app-create-options-sheet');
    await menu.locator('.more-toggle').click();
    await menu.getByText('List', { exact: true }).click();
    await expect(menu).toBeHidden();
    await expect(page.locator('app-create-list-dialog input[matInput]')).toBeVisible();
    await saveConsoleLogs('create-list');
  });

  test('recovers after a failed editor download when the user chooses Refresh', async ({
    authenticatedPage: page, waitForNostrReady: waitForAppReady, saveConsoleLogs,
  }) => {
    const menu = page.locator('app-create-menu, app-create-options-sheet');
    await page.route('**/*.js*', route =>
      route.request().resourceType() === 'script' ? route.abort() : route.continue()
    );
    await menu.getByText('Article', { exact: true }).click();
    await expect(menu).toBeHidden();
    const notice = page.locator('mat-snack-bar-container');
    await expect(notice).toContainText('Article');
    const refresh = notice.getByRole('button', { name: 'Refresh' });
    await expect(refresh).toBeVisible();
    await page.unroute('**/*.js*');
    await Promise.all([page.waitForEvent('domcontentloaded'), refresh.click()]);
    await waitForAppReady();
    await page.getByRole('button', { name: 'Create new content', exact: true }).click();
    await menu.getByText('Article', { exact: true }).click();
    await expect(page.locator('[role="dialog"] h2:text-is("New Article")')).toBeVisible();
    await saveConsoleLogs('create-download-error');
  });
});
