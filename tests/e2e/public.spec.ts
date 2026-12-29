import { expect, test, type Page } from '@playwright/test';

function collectConsoleFailures(page: Page) {
  const failures: string[] = [];

  page.on('console', (message) => {
    if (message.type() === 'error') {
      const text = message.text();
      if (
        !text.includes("Framing 'https://www.google.com/' violates the following report-only Content Security Policy directive") &&
        !text.startsWith('Failed to load resource:')
      ) {
        failures.push(text);
      }
    }
  });

  page.on('pageerror', (error) => {
    failures.push(error.message);
  });

  return failures;
}

test.describe('public smoke', () => {
  test('auth page renders and login/signup controls respond', async ({ page }) => {
    const failures = collectConsoleFailures(page);
    const fontHostRequests: string[] = [];
    page.on('request', (req) => {
      try {
        // Ignore third-party requests from the reCAPTCHA iframe (which loads Roboto from Google).
        if (req.frame() !== page.mainFrame()) return;
        const host = new URL(req.url()).hostname.toLowerCase();
        if (host === 'fonts.googleapis.com' || host === 'fonts.gstatic.com') {
          fontHostRequests.push(req.url());
        }
      } catch {
        // Ignore detached-frame requests or non-URL schemes such as data: or blob:
      }
    });

    await page.goto('/auth');

    await expect(page).toHaveTitle(/VioMacro/);
    await expect(page.getByRole('heading', { name: 'Welcome Back' })).toBeVisible();
    await expect(page.getByPlaceholder('name@example.com')).toBeVisible();
    await expect(page.locator('input[type="password"]')).toBeVisible();
    await expect(page.getByRole('button', { name: /^Log In$/ }).last()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Google Sign-In Coming Soon' })).toBeDisabled();
    await expect(page.getByText('Join 25,000+ users')).toHaveCount(0);
    await expect(page.getByText('Private alpha access')).toHaveCount(1);

    const fontCheck = await page.evaluate(async () => {
      await document.fonts.ready;
      const loaded = [...document.fonts]
        .filter((f) => f.status === 'loaded')
        .map((f) => f.family.replace(/['"]/g, ''));
      const icons = [...document.querySelectorAll('.material-symbols-outlined')] as HTMLElement[];
      const visible = icons.find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      const style = visible ? window.getComputedStyle(visible) : null;
      const rect = visible ? visible.getBoundingClientRect() : null;
      return {
        loaded: [...new Set(loaded)],
        hasVisibleIcon: Boolean(visible),
        iconFontFamily: style?.fontFamily ?? '',
        iconFontSize: style ? parseFloat(style.fontSize) : 0,
        iconLineHeight: style ? parseFloat(style.lineHeight) : 0,
        iconWidth: rect?.width ?? 0,
      };
    });
    expect(fontHostRequests).toEqual([]);
    expect(fontCheck.loaded).toContain('Inter');
    expect(fontCheck.loaded).toContain('Material Symbols Outlined');
    expect(fontCheck.hasVisibleIcon).toBe(true);
    expect(fontCheck.iconFontFamily).toContain('Material Symbols Outlined');
    expect(fontCheck.iconFontSize).toBeGreaterThan(0);
    expect(fontCheck.iconLineHeight).toBeCloseTo(fontCheck.iconFontSize, 1);
    // A ligature icon collapses to ~1em wide; raw fallback text ("bolt", "lock") would be much wider.
    expect(fontCheck.iconWidth).toBeLessThanOrEqual(fontCheck.iconFontSize * 1.5);

    await page.getByRole('button', { name: 'Create Account' }).first().click();
    await expect(page.getByRole('heading', { name: 'Create Account' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Create Account$/ }).last()).toBeVisible();

    expect(failures).toEqual([]);
  });

  for (const route of ['/', '/plan', '/recipes', '/recipes/import', '/pantry', '/grocery', '/progress', '/settings']) {
    test(`protected route ${route} redirects to auth when signed out`, async ({ page }) => {
      const failures = collectConsoleFailures(page);

      await page.goto(route);

      await expect(page).toHaveURL(/\/auth$/);
      await expect(page.getByRole('heading', { name: 'Welcome Back' })).toBeVisible();
      expect(failures).toEqual([]);
    });
  }
});
