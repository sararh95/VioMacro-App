import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test as base, type Page } from '@playwright/test';
import { deleteApp, initializeApp } from 'firebase/app';
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from 'firebase/auth';
import {
  collection, connectFirestoreEmulator, doc, getDocFromServer, getDocsFromServer,
  initializeFirestore, setDoc, Timestamp, type DocumentReference, type Firestore,
} from 'firebase/firestore';
import { readEmulatorConfig } from '../../scripts/emulator-config.mjs';
import type { RecipeCard } from '../../src/features/recipes/recipeService';
import { assertNoUnexpectedAiCalls, installAiCallableGuard } from './helpers/mock-ai';

const fixturePath = (id: string) => 'tests/fixtures/recipe-cards/' + id + '.card.json';
const card = (id: string) => JSON.parse(readFileSync(fixturePath(id), 'utf8')) as RecipeCard;
const cardIds = ['MOCK-A', 'MOCK-B', 'MOCK-C'];

function savedCard(id: string) {
  const original = card(id);
  return {
    card: original,
    title: original.title,
    description: original.description,
    mealType: original.mealType,
    tags: original.tags,
    servings: original.servings,
    ingredients: original.ingredients,
    instructions: original.instructions,
    cookTime: original.times?.cookMinutes,
    calories: original.nutritionPerServing?.calories,
    protein: original.nutritionPerServing?.protein,
    carbs: original.nutritionPerServing?.carbs,
    fat: original.nutritionPerServing?.fat,
    source: 'imported',
    folders: [],
    imageUrl: '',
  };
}

const test = base.extend<{ account: { db: Firestore; uid: string } }>({
  account: async ({ page }, provideAccount) => {
    const config = readEmulatorConfig();
    const label = 'recipe-w2-form-' + randomUUID();
    const app = initializeApp(config.firebase, label);
    try {
      const auth = getAuth(app);
      connectAuthEmulator(auth, 'http://' + config.host + ':' + config.ports.auth, { disableWarnings: true });
      const db = initializeFirestore(app, {});
      connectFirestoreEmulator(db, config.host, config.ports.firestore);
      const email = label + '@example.com';
      const password = '123456';
      const { user } = await createUserWithEmailAndPassword(auth, email, password);
      await setDoc(doc(db, 'users', user.uid), {
        settings: {
          onboardingCompleted: true, measurementUnit: 'imperial', dailyCalorieTarget: 2400,
          macroSplit: { protein: 30, carbs: 40, fat: 30 }, dietaryTags: [], allergies: [], phase: 'maintenance',
        },
      });
      await installAiCallableGuard(page);
      await page.goto('/auth');
      await page.getByPlaceholder('name@example.com').fill(email);
      await page.locator('input[type="password"]').fill(password);
      await page.getByRole('button', { name: /^Log In$/ }).last().click();
      await expect(page).toHaveURL('http://127.0.0.1:5173/');
      await expect(page.getByRole('heading', { name: 'Hydration', exact: true })).toBeVisible();
      await provideAccount({ db, uid: user.uid });
      assertNoUnexpectedAiCalls(page);
    } finally {
      await deleteApp(app);
    }
  },
});

const recipeCollection = ({ db, uid }: { db: Firestore; uid: string }) => collection(db, 'users', uid, 'recipes');
const cardRecord = (account: { db: Firestore; uid: string }, id: string) => doc(recipeCollection(account), 'card-' + id);

async function readRecord(ref: DocumentReference) {
  const snapshot = await getDocFromServer(ref);
  expect(snapshot.exists(), 'Saved recipe ' + ref.id).toBe(true);
  return snapshot.data()!;
}

async function seedCard(account: { db: Firestore; uid: string }, id: string, extra = {}) {
  const now = Timestamp.now();
  await setDoc(cardRecord(account, id), { ...savedCard(id), ...extra, createdAt: now, updatedAt: now });
}

async function openLibrary(page: Page) {
  await page.goto('/recipes');
  await expect(page.getByRole('heading', { name: 'My Kitchen', exact: true })).toBeVisible();
  const create = page.getByRole('button', { name: 'New Recipe', exact: true });
  await expect(create, 'one New Recipe entry point').toHaveCount(1);
}

const titleInput = (page: Page) => page.getByLabel('Recipe Name *', { exact: true });
const numericLabels = ['Cook Time (minutes)', 'Servings', 'Calories', 'Protein (g)', 'Carbs (g)', 'Fat (g)'];
const byLabel = (page: Page, label: string) => page.getByLabel(label, { exact: true });

async function openNewRecipe(page: Page) {
  await page.getByRole('button', { name: 'New Recipe', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'New Recipe', exact: true })).toHaveCount(1);
  const inputs = numericLabels.map(label => byLabel(page, label));
  await expect.poll(
    () => Promise.all(inputs.map(input => input.count())),
    'all six numeric inputs are present once',
  ).toEqual([1, 1, 1, 1, 1, 1]);
  return inputs;
}

async function editRecipe(page: Page, title: string) {
  const edit = page.getByRole('button', { name: 'Edit recipe: ' + title, exact: true });
  await expect(edit, 'one edit entry for ' + title).toHaveCount(1);
  await edit.click();
  await expect(page.getByRole('heading', { name: 'Edit Recipe', exact: true })).toHaveCount(1);
}

async function saveEdit(page: Page) {
  await page.getByRole('button', { name: /Save Changes$/ }).click();
  await expect(page.getByRole('heading', { name: 'Edit Recipe', exact: true })).toHaveCount(0);
}

async function fillNumbers(inputs: Awaited<ReturnType<typeof openNewRecipe>>, values: number[]) {
  for (const [index, value] of values.entries()) await inputs[index].fill(String(value));
}

async function importCards(page: Page) {
  const button = page.getByRole('button', { name: 'Import recipe files', exact: true });
  await expect(button).toHaveCount(1);
  await button.click();
  const panel = page.getByRole('dialog', { name: 'Import recipe files', exact: true });
  await expect(panel).toHaveCount(1);
  await panel.getByLabel('Choose recipe files', { exact: true }).setInputFiles(cardIds.map(fixturePath));
  await panel.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(panel.getByText('3 of 3 saved', { exact: true })).toBeVisible();
  await expect(panel.getByText('3 of 3 match their cards', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(panel).toHaveCount(0);
}

test.describe('recipe-w2-form', () => {
  for (const width of [1440, 390]) {
    test.describe(width + 'px', () => {
      test.use({ viewport: { width, height: width === 390 ? 844 : 1000 } });

      test('B1 requires explicit time and servings and omits blank micronutrients', async ({ page, account }) => {
        await openLibrary(page);
        const inputs = await openNewRecipe(page);
        expect(await Promise.all(inputs.slice(0, 2).map(input => input.inputValue())), 'no default cook time or servings').toEqual(['', '']);
        await titleInput(page).fill('Synthetic required-fields recipe');
        const create = page.getByRole('button', { name: /Create Recipe$/ });
        await create.click();
        await expect(page.getByRole('heading', { name: 'New Recipe', exact: true })).toHaveCount(1);
        expect((await getDocsFromServer(recipeCollection(account))).size).toBe(0);

        await fillNumbers(inputs, [12, 3, 400, 20, 40, 10]);
        await create.click();
        await expect(page.getByRole('heading', { name: 'New Recipe', exact: true })).toHaveCount(0);
        const saved = await getDocsFromServer(recipeCollection(account));
        expect(saved.size).toBe(1);
        const record = saved.docs[0].data();
        expect(record).toMatchObject({ cookTime: 12, servings: 3 });
        expect(Object.hasOwn(record, 'micronutrients'), 'blank micronutrients leave no stored map').toBe(false);
      });

      test('B2 edits the title of an imported recipe without changing any other saved fields', async ({ page, account }) => {
        await openLibrary(page);
        await importCards(page);
        expect((await getDocsFromServer(recipeCollection(account))).docs.map(record => record.id).sort())
          .toEqual(cardIds.map(id => 'card-' + id));
        const pairs = [];
        for (const id of ['MOCK-A', 'MOCK-C']) {
          const reference = cardRecord(account, id);
          const before = await readRecord(reference);
          const title = card(id).title + ' (Edited)';
          expect(before.card).toEqual(card(id));
          await expect(page.getByRole('button', { name: 'Edit recipe: ' + card(id).title, exact: true })).toBeVisible();
          await editRecipe(page, card(id).title);
          await titleInput(page).fill(title);
          await saveEdit(page);
          const after = await readRecord(reference);
          expect(after.updatedAt).toBeInstanceOf(Timestamp);
          const { updatedAt: beforeTime, ...beforeFields } = before;
          const { updatedAt: afterTime, ...afterFields } = after;
          expect(afterTime.toMillis()).toBeGreaterThanOrEqual(beforeTime.toMillis());
          pairs.push({ id, expected: { ...beforeFields, title }, actual: afterFields });
        }
        for (const { id, expected, actual } of pairs) {
          expect.soft(actual, id + ' has the same saved keys and values after a title-only edit').toEqual(expected);
          expect.soft(actual.card).toEqual(card(id));
          expect.soft(actual.ingredients).toEqual(card(id).ingredients);
          expect.soft(actual.instructions).toEqual(card(id).instructions);
          expect.soft(actual).not.toHaveProperty('micronutrients');
        }
        const savedA = pairs[0].actual;
        expect(savedA.servings).toBe(7);
        expect(savedA.ingredients[0]).toMatchObject({ group: 'Hearth Pot', unit: 'lb.', altQuantity: '1,814', altUnit: 'g without shells' });
        expect(savedA.ingredients[3].unit).toBe('Tbsp.');
        expect(savedA.instructions.map((step: { timer?: number }) => step.timer)).toEqual([3300, undefined, 600, undefined]);
        expect(Object.hasOwn(savedA.instructions[1], 'timer')).toBe(false);
      });

      test('B3 first inserted edit dialog selects Smoothie after editing another recipe', async ({ page, account }) => {
        await seedCard(account, 'MOCK-A');
        await seedCard(account, 'MOCK-C');
        await openLibrary(page);
        const dinner = card('MOCK-A').title;
        const smoothie = card('MOCK-C').title;
        await expect(page.getByRole('button', { name: 'Edit recipe: ' + dinner, exact: true })).toBeVisible();
        await editRecipe(page, dinner);
        await page.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'Edit Recipe', exact: true })).toHaveCount(0);
        await page.evaluate(() => {
          const observer = new MutationObserver(records => {
            const heading = [...document.querySelectorAll('h2')].find(element => element.textContent?.trim() === 'Edit Recipe');
            const form = heading?.parentElement?.parentElement?.querySelector('form');
            if (!form) return;
            const buttons = [...form.querySelectorAll('button')];
            // If React also changed a class before observer delivery, the first old value
            // describes the selection as it stood when the form was inserted.
            const firstSelected = buttons.find(button => {
              const firstClassChange = records.find(record => record.type === 'attributes' && record.target === button);
              return (firstClassChange?.oldValue ?? button.className).split(/\s+/).includes('bg-primary');
            });
            document.body.dataset.firstRecipeMealType = firstSelected?.textContent?.trim() ?? '';
            observer.disconnect();
          });
          observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true });
        });
        await editRecipe(page, smoothie);
        expect(await page.locator('body').getAttribute('data-first-recipe-meal-type'), 'first inserted meal type').toBe('Smoothie');
        await titleInput(page).fill(smoothie + ' (Edited)');
        await saveEdit(page);
        expect(await readRecord(cardRecord(account, 'MOCK-C'))).toMatchObject({ title: smoothie + ' (Edited)', mealType: 'smoothie' });
      });

      test('B4 edits old micronutrient maps without reintroducing cleared keys', async ({ page, account }) => {
        const id = 'MOCK-B';
        const micronutrients = { vitaminA: 0, vitaminC: 1, calcium: 2, iron: 3 };
        await seedCard(account, id, { micronutrients });
        await openLibrary(page);
        const originalTitle = card(id).title;
        await expect(page.getByRole('button', { name: 'Edit recipe: ' + originalTitle, exact: true })).toBeVisible();
        await editRecipe(page, originalTitle);
        const title = originalTitle + ' (Edited)';
        await titleInput(page).fill(title);
        await saveEdit(page);
        const reference = cardRecord(account, id);
        expect((await readRecord(reference)).micronutrients).toEqual(micronutrients);

        await editRecipe(page, title);
        await byLabel(page, 'Vit C').fill('');
        await byLabel(page, 'Vit A').fill('0');
        await saveEdit(page);
        expect((await readRecord(reference)).micronutrients, 'only Vitamin C was cleared').toEqual({ vitaminA: 0, calcium: 2, iron: 3 });

        await editRecipe(page, title);
        for (const label of ['Vit A', 'Vit C', 'Calcium', 'Iron']) await byLabel(page, label).fill('');
        await saveEdit(page);
        expect((await readRecord(reference)).micronutrients).toEqual({});
      });

      test('B5 shows a saved cooking duration and hides untimed tools and video replay', async ({ page, account }) => {
        await seedCard(account, 'MOCK-A');
        await openLibrary(page);
        const tile = page.getByRole('heading', { name: card('MOCK-A').title, exact: true });
        await expect(tile).toBeVisible();
        await expect(tile).toHaveCount(1);
        await tile.click();
        await page.getByRole('button', { name: /Start Guided Cooking/ }).click();
        const cooking = page.locator('main').last();
        await expect(cooking.getByText('55:00', { exact: true })).toHaveCount(1);
        await cooking.getByRole('button', { name: 'Start step timer', exact: true }).click();
        await expect(cooking.getByRole('button', { name: 'Pause step timer', exact: true })).toBeVisible();
        await expect(cooking.getByText(/^54:5[0-7]$/)).toBeVisible();
        await cooking.getByRole('button', { name: /Next Step/ }).click();
        await expect(cooking.getByRole('heading', { name: 'Step 2', exact: true })).toHaveCount(1);
        await expect.soft(cooking.getByText('Step Timer', { exact: true }), 'an untimed step has no timer block').toHaveCount(0);
        await expect.soft(cooking.getByText('00:00', { exact: true })).toHaveCount(0);
        await expect.soft(page.getByText(/Replay Video/)).toHaveCount(0);
        await cooking.getByRole('button', { name: /Previous/ }).click();
        // MVP-2: the timer that was started goes on while another step is open.
        expect(await cooking.getByText(/^5\d:\d\d$/).innerText(), 'it did not start again').toMatch(/^54:[0-4]\d$|^54:5[0-7]$/);
        await expect(cooking.getByRole('button', { name: 'Pause step timer', exact: true })).toBeVisible();
      });

      test('B6 recipe tile displays its full title and a single meal type', async ({ page, account }) => {
        await seedCard(account, 'MOCK-A');
        await openLibrary(page);
        const title = card('MOCK-A').title;
        const heading = page.getByRole('heading', { name: title, exact: true });
        await expect(heading).toBeVisible();
        await expect(heading).toHaveCount(1);
        const caption = heading.locator('..').locator('p');
        await expect.soft.poll(() => caption.textContent(), 'matching first tag does not duplicate dinner').toBe('dinner');
        const layout = await heading.evaluate(element => ({
          text: element.textContent, clamp: getComputedStyle(element).webkitLineClamp,
          clipped: element.scrollHeight > element.clientHeight,
        }));
        expect(layout).toEqual({ text: title, clamp: '2', clipped: false });
      });

      test('B7 numbers start empty and explicit zero is stored', async ({ page, account }) => {
        await openLibrary(page);
        const inputs = await openNewRecipe(page);
        expect(await Promise.all(inputs.map(input => input.inputValue())), 'all required numbers begin blank').toEqual(['', '', '', '', '', '']);
        await titleInput(page).fill('Synthetic zero nutrition recipe');
        await fillNumbers(inputs, [0, 1, 0, 0, 0, 0]);
        await page.getByRole('button', { name: /Create Recipe$/ }).click();
        await expect(page.getByRole('heading', { name: 'New Recipe', exact: true })).toHaveCount(0);
        const saved = await getDocsFromServer(recipeCollection(account));
        expect(saved.size).toBe(1);
        expect(saved.docs[0].data()).toMatchObject({ cookTime: 0, servings: 1, calories: 0, protein: 0, carbs: 0, fat: 0 });
      });

      test('B8 custom imported units are selectable and listed units have no extra option', async ({ page, account }) => {
        await seedCard(account, 'MOCK-A');
        await openLibrary(page);
        const title = card('MOCK-A').title;
        await expect(page.getByRole('button', { name: 'Edit recipe: ' + title, exact: true })).toBeVisible();
        await editRecipe(page, title);
        await page.getByRole('button', { name: /^Ingredients/ }).click();
        const custom = byLabel(page, 'Ingredient 1 unit');
        await expect(custom).toHaveCount(1);
        await expect.poll(() => custom.locator('option:checked').textContent(), 'the saved exact unit is selected').toBe('lb.');

        // MOCK-A uses lowercase "cup". Choose the exact listed value for the comparison.
        const listed = byLabel(page, 'Ingredient 2 unit');
        await listed.selectOption('Cup');
        const placeholderOnly = byLabel(page, 'Ingredient 3 unit');
        await expect.poll(() => listed.locator('option:checked').textContent()).toBe('Cup');
        const listedOptions = listed.locator('option');
        const placeholderOptions = placeholderOnly.locator('option');
        await expect.poll(async () => {
          const [listedCount, placeholderCount] = await Promise.all([listedOptions.count(), placeholderOptions.count()]);
          return listedCount > 0 && listedCount === placeholderCount;
        }).toBe(true);
      });
    });
  }
});

test.describe('recipe-w2-form recovered edit', () => {
  for (const width of [1440, 390]) {
    test.describe(width + 'px', () => {
      test.use({ viewport: { width, height: width === 390 ? 844 : 1000 } });

      test('B9 saves the original edits after recovering a rejected recipe update', async ({ page, context, account }) => {
        const id = 'MOCK-A';
        const reference = cardRecord(account, id);
        const originalTitle = card(id).title;
        const rejectedTitle = originalTitle + ' ' + 'x'.repeat(200);
        const recoveredTitle = originalTitle + ' (Recovered)';
        await seedCard(account, id, { calories: 400 });
        const before = await readRecord(reference);
        await openLibrary(page);
        await expect(page.getByRole('button', { name: 'Edit recipe: ' + originalTitle, exact: true })).toBeVisible();
        await editRecipe(page, originalTitle);
        await titleInput(page).fill(rejectedTitle);
        await byLabel(page, 'Calories').fill('500');
        await context.setOffline(true);
        try {
          await saveEdit(page);
          await openNewRecipe(page);
          await titleInput(page).fill('Separate unsaved recipe');
        } finally {
          await context.setOffline(false);
        }

        const rejectedDraft = page.getByRole('alert').filter({ hasText: 'Could not save recipe' });
        await expect(rejectedDraft).toContainText('Your draft is available to recover.');
        await expect(titleInput(page)).toHaveValue('Separate unsaved recipe');
        page.once('dialog', dialog => dialog.accept());
        await page.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(titleInput(page)).toHaveCount(0);

        await rejectedDraft.getByRole('button', { name: /^Recover recipe/ }).click();
        await expect(titleInput(page)).toHaveValue(rejectedTitle);
        await expect(byLabel(page, 'Calories')).toHaveValue('500');
        await titleInput(page).fill(recoveredTitle);
        await saveEdit(page);

        await expect.poll(async () => (await readRecord(reference)).title).toBe(recoveredTitle);
        const after = await readRecord(reference);
        expect(after.calories, 'the original calorie edit persisted after recovery').toBe(500);
        expect(after.updatedAt).toBeInstanceOf(Timestamp);
        expect(after).toEqual({ ...before, title: recoveredTitle, calories: 500, updatedAt: after.updatedAt });
      });
    });
  }
});

test.describe('recipe-w2-form recovery after a newer save', () => {
  for (const width of [1440, 390]) {
    test.describe(width + 'px', () => {
      test.use({ viewport: { width, height: width === 390 ? 844 : 1000 } });

      test('B10 preserves a newer calorie edit when recovering a rejected title', async ({ page, context, account }) => {
        const id = 'MOCK-A';
        const reference = cardRecord(account, id);
        const originalTitle = card(id).title;
        const rejectedTitle = originalTitle + ' ' + 'x'.repeat(200);
        const recoveredTitle = originalTitle + ' (Corrected)';
        await seedCard(account, id, { calories: 400 });
        const before = await readRecord(reference);
        await openLibrary(page);
        await expect(page.getByRole('button', { name: 'Edit recipe: ' + originalTitle, exact: true })).toBeVisible();
        await editRecipe(page, originalTitle);
        await titleInput(page).fill(rejectedTitle);

        await context.setOffline(true);
        try {
          await saveEdit(page);
        } finally {
          await context.setOffline(false);
        }

        const rejectedDraft = page.getByRole('alert').filter({ hasText: 'Could not save recipe' });
        await expect(rejectedDraft).toContainText('Your draft is available to recover.');
        await editRecipe(page, originalTitle);
        await byLabel(page, 'Calories').fill('600');
        await saveEdit(page);
        const tile = page.getByRole('heading', { name: originalTitle, exact: true }).locator('..').locator('..').locator('..');
        await expect(tile.getByText('600', { exact: true })).toBeVisible();
        const newer = await readRecord(reference);
        expect(newer).toEqual({ ...before, calories: 600, updatedAt: newer.updatedAt });

        await rejectedDraft.getByRole('button', { name: /^Recover recipe/ }).click();
        await expect(titleInput(page)).toHaveValue(rejectedTitle);
        await expect(byLabel(page, 'Calories')).toHaveValue('400');
        await titleInput(page).fill(recoveredTitle);
        await saveEdit(page);

        await expect.poll(async () => (await readRecord(reference)).title).toBe(recoveredTitle);
        const after = await readRecord(reference);
        expect(after.calories, 'the newer calorie edit survived title recovery').toBe(600);
        expect(after.updatedAt).toBeInstanceOf(Timestamp);
        expect(after).toEqual({ ...newer, title: recoveredTitle, updatedAt: after.updatedAt });
      });
    });
  }
});

test('recipe-w2-form B12 lists and filters a tagged recipe with no meal type', async ({ page, request, account }) => {
  await seedCard(account, 'MOCK-A');
  await seedCard(account, 'MOCK-B');

  const { projectId, host, ports } = readEmulatorConfig();
  const address = 'http://' + host + ':' + ports.firestore + '/v1/projects/' + projectId
    + '/databases/(default)/documents/users/' + account.uid + '/recipes/card-MOCK-B';
  const result = await request.patch(address + '?updateMask.fieldPaths=mealType', {
    headers: { Authorization: 'Bearer owner' },
    data: { fields: {} },
  });
  expect(result.ok(), await result.text()).toBe(true);

  const legacyTitle = card('MOCK-B').title;
  const legacy = page.getByRole('heading', { name: legacyTitle, exact: true });
  const other = page.getByRole('heading', { name: card('MOCK-A').title, exact: true });
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));

  const crash = page.getByRole('heading', { name: "We couldn't open this page.", exact: true });
  await page.goto('/recipes');
  await expect.poll(async () => (
    await crash.isVisible() || pageErrors.length > 0 || (await legacy.isVisible() && await other.isVisible())
  )).toBe(true);
  expect(await crash.isVisible(), "Recipes fell back to: We couldn't open this page.").toBe(false);
  expect(pageErrors, 'rendering the tagged recipe must not crash the library').toEqual([]);
  await expect(page.getByRole('heading', { name: 'My Kitchen', exact: true })).toBeVisible();
  await expect(legacy).toBeVisible();
  await expect(other).toBeVisible();
  await expect(legacy.locator('..').getByText('snack', { exact: false })).toBeVisible();

  const underThirty = page.getByRole('button', { name: /^Under 30m/ });
  await underThirty.click();
  await expect(legacy).toBeVisible();
  await expect(other).toBeHidden();
  await underThirty.click();

  const search = page.getByPlaceholder('Search recipes, ingredients...');
  await search.fill(legacyTitle);
  await expect(legacy).toBeVisible();
  await expect(other).toBeHidden();
  await search.clear();
  await expect(other).toBeVisible();
  expect(pageErrors, 'search and filters must handle the tagged recipe').toEqual([]);
});
