import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { deleteApp, initializeApp } from 'firebase/app';
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from 'firebase/auth';
import { connectFirestoreEmulator, doc, initializeFirestore, serverTimestamp, setDoc, writeBatch } from 'firebase/firestore';
import { readEmulatorConfig } from '../../scripts/emulator-config.mjs';

// The name starts with "safari" so that this file runs in Chrome and also on Safari's engine: each measures the list itself.
const DINNERS = 60;
const title = (n: number) => 'Long list dinner ' + String(n).padStart(2, '0');

test('the meal list stays readable with many recipes, on a phone and on a wide screen', async ({ page }) => {
  const config = readEmulatorConfig();
  const label = 'meal-list-' + randomUUID();
  const email = label + '@example.com';
  const password = '123456';
  const app = initializeApp(config.firebase, label);
  try {
    const auth = getAuth(app);
    connectAuthEmulator(auth, 'http://' + config.host + ':' + config.ports.auth, { disableWarnings: true });
    const db = initializeFirestore(app, {});
    connectFirestoreEmulator(db, config.host, config.ports.firestore);
    const { user } = await createUserWithEmailAndPassword(auth, email, password);
    await setDoc(doc(db, 'users', user.uid), {
      settings: {
        onboardingCompleted: true, measurementUnit: 'metric', dailyCalorieTarget: 2400,
        macroSplit: { protein: 30, carbs: 40, fat: 30 }, dietaryTags: [], allergies: [], phase: 'maintenance',
      },
    });
    const recipes = writeBatch(db);
    for (let n = 1; n <= DINNERS; n++) {
      recipes.set(doc(db, 'users', user.uid, 'recipes', 'long-list-' + n), {
        title: title(n), mealType: 'dinner', folders: [], tags: [], imageUrl: '', servings: 2, cookTime: 10,
        calories: 400 + n, protein: 30, carbs: 40, fat: 10, createdAt: serverTimestamp(),
      });
    }
    await recipes.commit();
  } finally {
    await deleteApp(app);
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/auth');
  await page.getByPlaceholder('name@example.com').fill(email);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole('button', { name: /^Log In$/ }).last().click();
  await expect(page.getByRole('heading', { name: 'Hydration', exact: true })).toBeVisible();

  await page.goto('/plan');
  await page.getByRole('button', { name: /Open Plan Wizard/ }).click();
  await page.getByRole('button', { name: /Start from Scratch/ }).click();
  await page.getByText('Add Dinner', { exact: true }).first().click();

  const dialogTitle = page.getByRole('heading', { name: 'Select Dinner', exact: true });
  await expect(dialogTitle).toBeVisible();
  const list = page.locator('.overflow-y-auto.grid');
  const rows = list.locator('> div');
  await expect(rows).toHaveCount(DINNERS);
  for (const size of [{ width: 390, height: 844 }, { width: 768, height: 1024 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(size);
    // A row holds a 16:9 picture with the title and the macros below it. Nothing of it may be cut off.
    await expect.poll(() => rows.first().evaluate(element => ({
      cutOff: element.scrollHeight - element.clientHeight,
      picture: Math.round(element.firstElementChild!.clientWidth / element.firstElementChild!.clientHeight * 10) / 10,
      textBelowPicture: element.lastElementChild!.clientHeight > 40,
    })), { message: 'row at ' + size.width + ' px' }).toEqual({ cutOff: 0, picture: 1.8, textBelowPicture: true });
    // The test can scroll a box that a person cannot, so the scroll setting is checked too.
    expect(await list.evaluate(element => ({
      scrolls: getComputedStyle(element).overflowY, longer: element.scrollHeight > element.clientHeight,
    }))).toEqual({ scrolls: 'auto', longer: true });
  }

  await page.setViewportSize({ width: 390, height: 844 });
  const last = rows.last();
  const lastTitle = await last.getByRole('heading').innerText();
  await last.scrollIntoViewIfNeeded();
  await expect(last.getByText('40g C', { exact: true })).toBeInViewport();
  await last.click();
  await expect(dialogTitle).toBeHidden();
  await expect(page.getByRole('heading', { name: lastTitle, exact: true })).toBeVisible();
});
