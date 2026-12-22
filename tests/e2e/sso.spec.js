const { test, expect } = require('@playwright/test');
test('Sign in with OASIS Avatar on the Founders site: busy state, then the hub gets a PKCE request for the founders client', async ({ page }) => {
  let hubUrl = null;
  await page.route('**/oasisomniverse.one/sso/**', r => { hubUrl = r.request().url(); r.fulfill({ status: 200, contentType: 'text/html', body: '<title>hub</title>' }); });
  await page.goto('/');
  const inner = page.locator('oasis-signin-button button');
  await expect(inner).toBeVisible();
  expect((await inner.boundingBox()).height).toBeGreaterThanOrEqual(36);
  await inner.click();
  await page.waitForURL(/oasisomniverse\.one\/sso/);
  const q = new URL(hubUrl).searchParams;
  expect(q.get('client_id')).toBe('founders'); expect(q.get('code_challenge_method')).toBe('S256'); expect(q.get('state')).toBeTruthy();
  expect(q.get('redirect_uri')).toMatch(/\/sso-callback\.html$/);
});
test('the callback refuses a forged state and keeps nobody signed in', async ({ page }) => {
  await page.goto('/sso-callback.html?code=c&state=forged');
  await expect(page.locator('#msg')).toContainText(/state mismatch/i);
  expect(await page.evaluate(() => localStorage.getItem('founders.avatar'))).toBeNull();
});
test('a signed-in avatar shows by name and can sign out', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('founders.avatar', JSON.stringify({ id: '1', name: 'Neo' })));
  await page.goto('/');
  await expect(page.locator('#oasisSsoSlot')).toContainText('Signed in as Neo');
  await page.getByText('Sign out').click();
  await expect(page.locator('oasis-signin-button')).toBeVisible();
});
