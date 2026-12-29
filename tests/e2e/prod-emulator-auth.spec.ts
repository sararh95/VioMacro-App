import { installAiCallableGuard, assertNoUnexpectedAiCalls, enableMockAi } from './helpers/mock-ai';
import { expect, test, type Page } from '@playwright/test';

const TEST_EMAIL = 'test@test.com';
const TEST_PASSWORD = '123456';

function collectConsoleFailures(page: Page) {
  const failures: string[] = [];

  page.on('console', (message) => {
    if (message.type() === 'error') {
      const text = message.text();
      if (
        !text.includes("Framing 'https://www.google.com/' violates the following report-only Content Security Policy directive") &&
        !(text.includes('@firebase/firestore') && text.includes('Could not reach Cloud Firestore backend')) &&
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

function collectAppCheckWarnings(page: Page) {
  const warnings: string[] = [];

  page.on('console', (message) => {
    if (message.type() === 'warning' || message.type() === 'warn') {
      const text = message.text();
      if (text.includes('App Check') || text.includes('appCheck/fetch-status-error')) {
        warnings.push(text);
      }
    }
  });

  return warnings;
}

async function signIn(page: Page) {
  await page.goto('/auth');
  await page.getByPlaceholder('name@example.com').fill(TEST_EMAIL);
  await page.locator('input[type="password"]').fill(TEST_PASSWORD);
  await page.getByRole('button', { name: /^Log In$/ }).last().click();
  await expect(page).toHaveURL(new URL('/', test.info().project.use.baseURL).href);
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
}

test.beforeEach(async ({ page }) => { await installAiCallableGuard(page); });
test.afterEach(async ({ page }) => { assertNoUnexpectedAiCalls(page); });

test.describe('production build with Firebase emulators', () => {
  test('authenticated user can load built app, navigate, and open import workflow', async ({ page }) => {
    await enableMockAi(page);
    const failures = collectConsoleFailures(page);

    await signIn(page);

    await page.locator('aside a[href="/recipes"]').first().click();
    await expect(page).toHaveURL(/\/recipes$/);
    await expect(page.getByRole('heading', { name: 'My Kitchen' })).toBeVisible();

    await page.goto('/recipes/import');
    await expect(page).toHaveURL(/\/recipes\/import$/);
    await expect(page.getByRole('heading', { name: 'Start with Magic Import' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'upload_file Choose recipe file' })).toBeVisible();

    expect(failures).toEqual([]);
  });

  test('authenticated direct launch routes render in the built app without App Check token warnings', async ({ page }) => {
    const failures = collectConsoleFailures(page);
    const appCheckWarnings = collectAppCheckWarnings(page);

    await signIn(page);

    const routes = [
      { path: '/', heading: 'Dashboard' },
      { path: '/plan', heading: /Plan/ },
      { path: '/recipes', heading: 'My Kitchen' },
      { path: '/recipes/import', heading: 'Start with Magic Import' },
      { path: '/grocery', heading: 'Smart Grocery List' },
      { path: '/pantry', heading: 'My Pantry' },
      { path: '/progress', heading: 'Plan History' },
      { path: '/settings', heading: /Settings & Preferences/ },
    ];

    for (const route of routes) {
      await page.goto(route.path);
      await expect(page.locator('#root')).not.toBeEmpty();
      await expect(page.getByRole('heading', { name: route.heading }).first()).toBeVisible();
    }

    expect(appCheckWarnings).toEqual([]);
    expect(failures).toEqual([]);
  });

  test('internal dev map route is not exposed in the built private-alpha app', async ({ page }) => {
    const failures = collectConsoleFailures(page);

    await signIn(page);
    await page.goto('/dev/map');

    await expect(page).not.toHaveURL(/\/dev\/map$/);
    await expect(page.getByRole('heading', { name: 'Screen Map / Dev Playground' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();

    expect(failures).toEqual([]);
  });

  test('built pantry and grocery pages do not show stale prototype claims', async ({ page }) => {
    const failures = collectConsoleFailures(page);

    await signIn(page);

    await page.goto('/pantry');
    await expect(page.getByText('Coming Soon').first()).toBeVisible();
    await expect(page.getByRole('button', { name: /Scan Coming Soon/ })).toBeDisabled();
    await expect(page.getByRole('button', { name: /Full Pantry Coming Soon/ })).toBeDisabled();
    await expect(page.getByRole('button', { name: /Shortcut Coming Soon/ })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Previous' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Next' })).toBeDisabled();
    await expect(page.getByPlaceholder(/scan barcode/)).toHaveCount(0);
    await expect(page.getByText('Lemon Herb Chicken Bowl')).toBeHidden();
    await expect(page.getByText('24+')).toBeHidden();

    await page.goto('/grocery');
    // G20: the checkout column is gone. Wait for the page first, so "not there" is not read off a blank page.
    await expect(page.getByRole('heading', { name: 'Smart Grocery List' })).toBeVisible();
    await expect(page.getByText('Checkout Coming Soon')).toHaveCount(0);
    await expect(page.getByText('Store pricing and checkout integrations are coming soon')).toHaveCount(0);
    await expect(page.getByText('Week of Oct 24')).toBeHidden();
    await expect(page.getByText('High-Performance Macro Cycle')).toBeHidden();
    await expect(page.getByText('$Total')).toBeHidden();

    expect(failures).toEqual([]);
  });

  test('dashboard isolates a failed lazy WeightChart load, stays usable while offline, and reloads into the chart once reachable', async ({ page }) => {
    let chartRequests = 0;
    const isWeightChart = (url: URL) => /\/assets\/WeightChart-[^/]+\.js$/.test(url.pathname);
    await page.route(isWeightChart, (route) => {
      chartRequests += 1;
      return route.abort('failed');
    });

    await signIn(page);

    const weightCard = page.locator('div.bg-surface-dark').filter({
      has: page.getByRole('heading', { name: 'Weight History' }),
    }).first();

    await weightCard.getByRole('button', { name: 'Log weight' }).click();
    await page.getByPlaceholder('e.g. 185').fill('175');
    await page.getByRole('button', { name: 'Complete Check-In' }).click();

    await expect(weightCard.getByText('Weight chart could not load right now.')).toBeVisible();
    await expect(weightCard.getByRole('button', { name: 'Reload page' })).toBeVisible();
    expect(chartRequests).toBeGreaterThanOrEqual(1);

    // Dashboard shell and controls remain usable while the chart chunk is unavailable.
    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
    await expect(weightCard.getByRole('button', { name: 'Log weight' })).toBeVisible();
    await expect(weightCard.getByText('175 lbs', { exact: true })).toBeVisible();
    await expect(page.getByText("We couldn't open this page.")).toBeHidden();

    // While the app origin is still unreachable, clicking Reload page must stay on Dashboard
    // instead of replacing it with the browser's offline error page.
    await page.evaluate(() => {
      (window as Window & { __viomacroDocMarker?: string }).__viomacroDocMarker = 'initial-doc';
    });
    const isOriginRoot = (url: URL) => url.pathname === '/';
    await page.route(isOriginRoot, (route) => route.abort('failed'));
    await weightCard.getByRole('button', { name: 'Reload page' }).click();
    await expect(weightCard.getByText('Still no connection. Try again in a moment.')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
    const markerWhileOffline = await page.evaluate(
      () => (window as Window & { __viomacroDocMarker?: string }).__viomacroDocMarker,
    );
    expect(markerWhileOffline).toBe('initial-doc');

    // A stalled reachability probe (>8s timeout) must also recover to enabled Reload page.
    await page.unroute(isOriginRoot);
    let releaseStalledProbe!: () => void;
    const stalledProbeGate = new Promise<void>((resolve) => { releaseStalledProbe = resolve; });
    await page.route(isOriginRoot, async (route) => {
      await stalledProbeGate;
      await route.abort('failed').catch(() => {});
    });
    try {
      await weightCard.getByRole('button', { name: 'Reload page' }).click();
      await expect(weightCard.getByRole('button', { name: 'Checking...' })).toBeDisabled();
      await expect(weightCard.getByRole('button', { name: 'Reload page' })).toBeEnabled({ timeout: 12000 });
      await expect(weightCard.getByText('Still no connection. Try again in a moment.')).toBeVisible();
    } finally {
      releaseStalledProbe();
      await page.unroute(isOriginRoot);
    }

    // Dismissing a beforeunload prompt must return Reload page to an enabled idle state.
    await page.evaluate(() => {
      const guard = (event: BeforeUnloadEvent) => {
        event.preventDefault();
        event.returnValue = '';
      };
      (window as Window & { __viomacroBeforeUnload?: (event: BeforeUnloadEvent) => void }).__viomacroBeforeUnload = guard;
      window.addEventListener('beforeunload', guard);
    });
    const beforeUnloadDialog = page.waitForEvent('dialog');
    await weightCard.getByRole('button', { name: 'Reload page' }).click();
    const dialog = await beforeUnloadDialog;
    expect(dialog.type()).toBe('beforeunload');
    await dialog.dismiss();
    await expect(weightCard.getByRole('button', { name: 'Reload page' })).toBeEnabled();
    const markerAfterCanceledReload = await page.evaluate(() => {
      const w = window as Window & {
        __viomacroDocMarker?: string;
        __viomacroBeforeUnload?: (event: BeforeUnloadEvent) => void;
      };
      if (w.__viomacroBeforeUnload) {
        window.removeEventListener('beforeunload', w.__viomacroBeforeUnload);
        delete w.__viomacroBeforeUnload;
      }
      return w.__viomacroDocMarker;
    });
    expect(markerAfterCanceledReload).toBe('initial-doc');

    // Once reachable again without an active beforeunload block, Reload page reloads into a clean document and renders the real SVG chart.
    const recoveryFailures = collectConsoleFailures(page);
    await page.unroute(isWeightChart);
    await Promise.all([
      page.waitForEvent('load'),
      weightCard.getByRole('button', { name: 'Reload page' }).click(),
    ]);

    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
    const markerAfterReload = await page.evaluate(
      () => (window as Window & { __viomacroDocMarker?: string }).__viomacroDocMarker,
    );
    expect(markerAfterReload).toBeUndefined();

    const reloadedWeightCard = page.locator('div.bg-surface-dark').filter({
      has: page.getByRole('heading', { name: 'Weight History' }),
    }).first();
    await expect(reloadedWeightCard.getByText('175 lbs', { exact: true })).toBeVisible();
    const chartSvg = reloadedWeightCard.locator('svg.recharts-surface').first();
    await expect(chartSvg).toBeVisible();
    const box = await chartSvg.boundingBox();
    expect(box, 'WeightChart SVG should render with non-zero size').not.toBeNull();
    expect(box!.width).toBeGreaterThan(100);
    expect(box!.height).toBeGreaterThan(100);
    await expect(reloadedWeightCard.getByText('Weight chart could not load right now.')).toBeHidden();
    expect(recoveryFailures).toEqual([]);
  });

  test('navigating away while WeightChart reachability probe is pending cancels the delayed reload', async ({ page }) => {
    const isWeightChart = (url: URL) => /\/assets\/WeightChart-[^/]+\.js$/.test(url.pathname);
    await page.route(isWeightChart, (route) => route.abort('failed'));

    await signIn(page);

    const weightCard = page.locator('div.bg-surface-dark').filter({
      has: page.getByRole('heading', { name: 'Weight History' }),
    }).first();
    await expect(weightCard.getByRole('button', { name: 'Log weight' })).toBeVisible();
    if (!(await weightCard.getByRole('button', { name: 'Reload page' }).isVisible())) {
      await weightCard.getByRole('button', { name: 'Log weight' }).click();
      await page.getByPlaceholder('e.g. 185').fill('175');
      await page.getByRole('button', { name: 'Complete Check-In' }).click();
    }
    await expect(weightCard.getByRole('button', { name: 'Reload page' })).toBeVisible();

    await page.evaluate(() => {
      (window as Window & { __viomacroNavMarker?: string }).__viomacroNavMarker = 'kept-doc';
    });

    let probeStarted!: () => void;
    const probeInFlight = new Promise<void>((resolve) => { probeStarted = resolve; });
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });

    const isOriginRoot = (url: URL) => url.pathname === '/';
    await page.route(isOriginRoot, async (route) => {
      probeStarted();
      await probeGate;
      await route.continue().catch(() => {});
    });

    try {
      await weightCard.getByRole('button', { name: 'Reload page' }).click();
      await probeInFlight;

      await page.locator('aside a[href="/recipes"]').nth(1).click();
      await expect(page).toHaveURL(/\/recipes$/);
      await expect(page.getByRole('heading', { name: 'My Kitchen' })).toBeVisible();

      releaseProbe();
      await page.waitForTimeout(300);

      await expect(page).toHaveURL(/\/recipes$/);
      await expect(page.getByRole('heading', { name: 'My Kitchen' })).toBeVisible();
      const markerAfterRelease = await page.evaluate(
        () => (window as Window & { __viomacroNavMarker?: string }).__viomacroNavMarker,
      );
      expect(markerAfterRelease).toBe('kept-doc');
    } finally {
      releaseProbe();
      await page.unroute(isOriginRoot);
      await page.unroute(isWeightChart);
    }
  });

  test('hovering and focusing navigation links never speculatively imports route chunks before click', async ({ page }) => {
    const failures = collectConsoleFailures(page);

    await signIn(page);

    let speculativeRequests = 0;
    const isRecipeLibrary = (url: URL) => /\/assets\/RecipeLibrary-[^/]+\.js$/.test(url.pathname);
    await page.route(isRecipeLibrary, (route) => {
      speculativeRequests += 1;
      return route.abort('failed');
    });

    const createRecipeCta = page.locator('aside a[href="/recipes"]').first();
    const recipesNavLink = page.locator('aside a[href="/recipes"]').nth(1);
    await createRecipeCta.hover();
    await createRecipeCta.focus();
    await recipesNavLink.hover();
    await recipesNavLink.focus();
    await page.waitForTimeout(250);
    expect(speculativeRequests, 'hover/focus must not trigger speculative chunk imports').toBe(0);

    await page.unroute(isRecipeLibrary);
    await recipesNavLink.click();

    await expect(page).toHaveURL(/\/recipes$/);
    await expect(page.getByRole('heading', { name: 'My Kitchen' })).toBeVisible();
    await expect(page.getByText("We couldn't open this page.")).toBeHidden();
    expect(failures).toEqual([]);
  });

  test('active-route preload requests the opened route chunk while saved settings are still loading', async ({ page }) => {
    const failures = collectConsoleFailures(page);

    await signIn(page);

    let releaseFirestore!: () => void;
    const firestoreHeld = new Promise<void>((resolve) => {
      releaseFirestore = resolve;
    });

    const isFirestoreRead = (url: URL) => url.pathname.includes('/google.firestore.v1.Firestore/');
    const isRecipeLibrary = (url: URL) => /\/assets\/RecipeLibrary-[^/]+\.js$/.test(url.pathname);

    let recipeChunkRequestedWhileSettingsLoading = false;
    await page.route(isFirestoreRead, async (route) => {
      await firestoreHeld;
      await route.continue();
    });

    const recipeChunkRequest = page.waitForEvent('request', (req) => isRecipeLibrary(new URL(req.url())));

    try {
      await page.goto('/recipes');
      await expect(page.getByText('Loading your saved data…')).toBeVisible();
      await recipeChunkRequest;
      recipeChunkRequestedWhileSettingsLoading = await page.getByText('Loading your saved data…').isVisible();
    } finally {
      releaseFirestore();
      await page.unroute(isFirestoreRead);
    }

    expect(recipeChunkRequestedWhileSettingsLoading).toBe(true);
    await expect(page.getByRole('heading', { name: 'My Kitchen' })).toBeVisible();
    expect(failures).toEqual([]);
  });
});
