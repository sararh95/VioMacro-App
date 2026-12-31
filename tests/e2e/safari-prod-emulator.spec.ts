// The daily steps on Safari's engine at phone size, with the built app. Few and simple on purpose:
// the full tests run in Chromium. These show what only Safari's engine breaks. The limit is short, because
// Safari 26.4 and later can hold back the last database answer for 30 seconds (firebase-js-sdk issue 9789).
import { expect, test, type Page } from '@playwright/test';
import { initializeApp } from 'firebase/app';
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from 'firebase/auth';
import { addDoc, collection, connectFirestoreEmulator, doc, getDocFromServer, getDocs, getFirestore, setDoc, Timestamp } from 'firebase/firestore';
import { readEmulatorConfig } from '../../scripts/emulator-config.mjs';
import { assertNoUnexpectedAiCalls, installAiCallableGuard } from './helpers/mock-ai';

const PASSWORD = '123456';
const failures: string[] = [];
let leaving = false;
test.use({ actionTimeout: 10_000 });

/** A made-up account with one dinner recipe, signed in on the page. */
async function openWithRecipe(page: Page) {
  const config = readEmulatorConfig();
  const app = initializeApp(config.firebase, `safari-${Date.now()}-${Math.random()}`);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${config.host}:${config.ports.auth}`, { disableWarnings: true });
  const db = getFirestore(app);
  connectFirestoreEmulator(db, config.host, config.ports.firestore);
  const email = `qa-safari-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
  const { user } = await createUserWithEmailAndPassword(auth, email, PASSWORD);
  const me = doc(db, 'users', user.uid);
  await setDoc(me, { settings: {
    onboardingCompleted: true, measurementUnit: 'imperial', dailyCalorieTarget: 2000, phase: 'maintenance',
    macroSplit: { protein: 30, carbs: 40, fat: 30 }, dietaryTags: [], allergies: [],
  } });
  await addDoc(collection(me, 'recipes'), {
    title: 'Safari Chicken', mealType: 'dinner', folders: ['dinner'], tags: [], description: '', imageUrl: '', cookTime: 30, servings: 4,
    ingredients: [{ item: 'Chicken breast', quantity: '2', unit: 'lb', amount: '', swaps: [] }, { item: 'Rice', quantity: '1', unit: 'cup', amount: '', swaps: [] }],
    instructions: [{ step: 'Bake the chicken.', timer: 1200 }, { step: 'Cook the rice.', timer: 0 }],
    calories: 520, protein: 42, carbs: 55, fat: 14, isFavorite: false, source: 'created', createdAt: Timestamp.now(), updatedAt: Timestamp.now(),
  });
  await page.goto('/auth');
  await page.getByPlaceholder('name@example.com').fill(email);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.getByRole('button', { name: /^Log In$/ }).last().click();
  await expect(page.getByRole('heading', { name: 'Hydration', exact: true })).toBeVisible();
  return me;
}

/** Safari's engine reports the open database connection as an error when the page is left. Only then it is allowed. */
async function leave(page: Page, go: () => Promise<unknown>) {
  leaving = true;
  await go().finally(() => { leaving = false; });
  // An error while the new page loads must still fail the test.
  await page.waitForLoadState('load');
}

async function openFromMenu(page: Page, route: string) {
  await page.getByRole('button', { name: 'Open navigation menu', exact: true }).click();
  await page.locator(`#mobile-navigation-drawer a[href="${route}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`${route}$`));
}

/** Puts the recipe on Monday and saves the week. Returns the saved week. */
async function planMonday(page: Page, me: Awaited<ReturnType<typeof openWithRecipe>>) {
  await openFromMenu(page, '/plan');
  await page.getByRole('button', { name: 'Open Plan Wizard' }).click();
  await page.getByRole('button', { name: 'Start from Scratch (Empty Grid)' }).click();
  await page.getByText('Add Dinner', { exact: true }).first().click();
  await page.getByRole('heading', { name: 'Safari Chicken', exact: true }).last().click();
  await page.getByRole('button', { name: /Confirm Plan/ }).first().click();
  await expect(page.getByText('Not saved yet', { exact: true })).toBeHidden();
  return async () => (await getDocs(collection(me, 'mealPlans'))).docs[0].data();
}

test.beforeEach(async ({ page }) => {
  failures.length = 0;
  leaving = false;
  page.on('pageerror', error => {
    if (!(leaving && /google\.firestore\.v1\.Firestore.*due to access control checks/.test(error.message))) failures.push(error.message);
  });
  await installAiCallableGuard(page);
});
test.afterEach(async ({ page }) => {
  assertNoUnexpectedAiCalls(page);
  expect(failures).toEqual([]);
});

test('Safari: sign in, open a recipe, and stay signed in after a reload', async ({ page }) => {
  await openWithRecipe(page);
  await openFromMenu(page, '/recipes');
  await page.getByRole('heading', { name: 'Safari Chicken', exact: true }).click();
  await expect(page.getByText('Chicken breast').first()).toBeVisible();
  await expect(page.getByText('Bake the chicken.').first()).toBeVisible();
  await leave(page, () => page.goto('/recipes', { waitUntil: 'commit' }));
  await expect(page.getByRole('heading', { name: 'Safari Chicken', exact: true })).toBeVisible();
});

test('Safari: plan a dinner, save the week, and tick it', async ({ page }) => {
  const me = await openWithRecipe(page);
  const week = await planMonday(page, me);
  expect((await week()).days[0].meals.map((meal: { name: string }) => meal.name)).toEqual(['Safari Chicken']);
  await page.getByRole('button', { name: 'Mark as eaten: Safari Chicken', exact: true }).click();
  await expect.poll(async () => Object.values((await week()).mealStatus)).toEqual([true]);
  await leave(page, () => page.reload({ waitUntil: 'commit' }));
  await expect(page.getByRole('button', { name: 'Mark as not eaten: Safari Chicken', exact: true })).toBeVisible();
});

test('Safari: make the grocery list of the week and check an item', async ({ page }) => {
  const me = await openWithRecipe(page);
  await planMonday(page, me);
  await page.getByRole('button', { name: 'Add to List', exact: true }).first().click();
  await expect.poll(async () => (await getDocs(collection(me, 'groceryItems'))).size).toBe(2);
  await openFromMenu(page, '/grocery');
  await page.getByRole('button', { name: /^Mark as purchased: .*chicken/i }).click();
  await expect.poll(async () => (await getDocs(collection(me, 'groceryItems'))).docs.filter(item => item.data().isChecked).length).toBe(1);
});

test('Safari: a new goal in Settings is saved and shown on the Dashboard', async ({ page }) => {
  const me = await openWithRecipe(page);
  await openFromMenu(page, '/settings');
  await page.getByLabel('Daily Calorie Target', { exact: true }).fill('2150');
  await page.getByRole('button', { name: 'Confirm Targets', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Discard', exact: true })).toBeHidden();
  expect((await getDocFromServer(me)).data()!.settings.dailyCalorieTarget).toBe(2150);
  await leave(page, () => page.goto('/', { waitUntil: 'commit' }));
  await expect(page.getByText('Daily Calories', { exact: true }).locator('../..')).toContainText(/2150\s*kcal/);
});
