import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { initializeTestEnvironment, type RulesTestContext } from '@firebase/rules-unit-testing';
import { expect, test as base, type Page } from '@playwright/test';
import { deleteApp, initializeApp } from 'firebase/app';
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from 'firebase/auth';
import { connectFirestoreEmulator, doc, getFirestore, setDoc, Timestamp } from 'firebase/firestore';
import { readEmulatorConfig } from '../../scripts/emulator-config.mjs';
import { qaSeedSettings } from '../../scripts/seed-qa-account.mjs';
import type { GroceryItem } from '../../src/features/groceries/shoppingService';
import type { ImportCard } from '../../src/features/recipes/import/cardCheck';
import { addDays, getStartOfWeek, toLocalDateKey } from '../../src/shared/date-utils';
import { assertNoUnexpectedAiCalls, installAiCallableGuard } from './helpers/mock-ai';

function readCard(id: string) {
    const path = fileURLToPath(new URL(`../fixtures/recipe-cards/${id}.card.json`, import.meta.url));
    const card = JSON.parse(readFileSync(path, 'utf8')) as ImportCard & Required<Pick<ImportCard, 'ingredients'>>;
    return { path, card };
}

const mockA = readCard('MOCK-A');
const mockB = readCard('MOCK-B');
const mockC = readCard('MOCK-C');
const mockE = readCard('MOCK-E');
const password = '123456';
type FixtureDb = ReturnType<RulesTestContext['firestore']>;
type Account = { uid: string; db: FixtureDb };
type GroceryAmount = { quantity: number; unit: string };

const test = base.extend<{ account: Account }>({
    account: [async ({ page }, provide) => {
        const config = readEmulatorConfig();
        const id = randomUUID();
        const email = `qa-recipe-w3-groceries-${id}@example.com`;
        const app = initializeApp(config.firebase, `recipe-w3-groceries-${id}`);
        let uid: string;
        try {
            const auth = getAuth(app);
            connectAuthEmulator(auth, `http://${config.host}:${config.ports.auth}`, { disableWarnings: true });
            const db = getFirestore(app);
            connectFirestoreEmulator(db, config.host, config.ports.firestore);
            const { user } = await createUserWithEmailAndPassword(auth, email, password);
            uid = user.uid;
            await setDoc(doc(db, 'users', uid), { settings: qaSeedSettings(null) });
        } finally {
            await deleteApp(app);
        }

        await installAiCallableGuard(page);
        await page.goto('/auth');
        await page.getByPlaceholder('name@example.com').fill(email);
        await page.locator('input[type="password"]').fill(password);
        await page.getByRole('button', { name: /^Log In$/ }).last().click();
        await page.waitForURL('http://127.0.0.1:5173/');

        const fixtures = await initializeTestEnvironment({
            projectId: config.projectId,
            firestore: { host: config.host, port: config.ports.firestore },
        });
        try {
            await fixtures.withSecurityRulesDisabled(async context => {
                await provide({ uid, db: context.firestore() });
            });
        } finally {
            await fixtures.cleanup();
        }
    }, { auto: true }],
});

function groceryCollection({ uid, db }: Account) {
    return db.collection(`users/${uid}/groceryItems`);
}

async function groceryRows(account: Account) {
    const snapshot = await groceryCollection(account).get();
    return snapshot.docs.map(row => ({ id: row.id, data: row.data() as GroceryItem }));
}

async function groceryAmounts(account: Account, decimalPlaces?: number) {
    return (await groceryRows(account)).map(({ data: { name, quantity, unit } }) => ({
        name, quantity: decimalPlaces === undefined ? quantity : Number(quantity.toFixed(decimalPlaces)), unit,
    })).sort((a, b) => a.name.localeCompare(b.name));
}

function expectAmounts(account: Account, amounts: Record<string, GroceryAmount>, message: string) {
    return expect.poll(() => groceryAmounts(account), message).toEqual(
        Object.entries(amounts).map(([name, amount]) => ({ name, ...amount })).sort((a, b) => a.name.localeCompare(b.name)),
    );
}

async function seedPlan(
    { uid, db }: Account,
    recipe: { id: string; title: string; mealType: ImportCard['mealType'] },
    meals: number,
    monday = getStartOfWeek(),
) {
    const weekStart = toLocalDateKey(monday);
    const macros = { calories: 200, protein: 10, carbs: 20, fat: 5 };
    const createdAt = Timestamp.now();
    await db.doc(`users/${uid}/mealPlans/${weekStart}`).set({
        weekStart, weekEnd: toLocalDateKey(addDays(monday, 6)), goal: 'Synthetic recipe groceries fixture',
        days: Array.from({ length: 7 }, (_, index) => {
            const date = addDays(monday, index);
            return {
                date: toLocalDateKey(date), dayName: date.toLocaleDateString('en-US', { weekday: 'long' }),
                totalCalories: index < meals ? macros.calories : 0,
                meals: index < meals ? [{
                    id: `fixture-meal-${index}`, recipeId: recipe.id, name: recipe.title,
                    type: recipe.mealType, ...macros, isEaten: false,
                }] : [],
            };
        }),
        dailyTargets: { calories: 1850, protein: 140, carbs: 185, fat: 60 },
        isAiGenerated: false, createdAt, updatedAt: createdAt,
    });
    return weekStart;
}

async function seedCardPlan(account: Account, card: ImportCard, meals: number, monday?: Date) {
    return seedPlan(account, { id: `card-${card.id}`, title: card.title, mealType: card.mealType }, meals, monday);
}

async function previewFiles(page: Page, files: string[]) {
    await page.getByRole('button', { name: 'Import recipe files', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Import recipe files' });
    await dialog.getByLabel('Choose recipe files').setInputFiles(files);
    return dialog;
}

async function importCards(page: Page, ...paths: string[]) {
    await page.goto('/recipes');
    const dialog = await previewFiles(page, paths);
    await dialog.getByRole('button', { name: 'Import', exact: true }).click();
    await expect(dialog.getByText(`${paths.length} of ${paths.length} saved`, { exact: true })).toBeVisible();
    await expect(dialog.getByText(`${paths.length} of ${paths.length} match their cards`, { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
}

const addToList = (page: Page) => page.getByRole('button', { name: 'Add to List', exact: true });

async function generateList(page: Page) {
    await addToList(page).click();
    await expect(page.getByRole('alert')).toContainText(/Added \d+ items? to your shopping list\./);
}

const starbeans = 'fresh green starbeans';
const barley = 'pearl barley';
const parsley = 'chopped meadow parsley';
const walnutOil = 'cold-pressed walnut oil';

test.describe('recipe-w3-groceries', () => {
    test.afterEach(async ({ page }) => { assertNoUnexpectedAiCalls(page); });

    for (const width of [1440, 390]) {
        test(`B1 everyday amounts and gram fallback for seven and five dinners at ${width}px`, async ({ page, account }) => {
            await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
            await importCards(page, mockA.path);
            const monday = getStartOfWeek();
            await seedCardPlan(account, mockA.card, 7, monday);
            await page.goto('/plan');
            await generateList(page);
            await expect.configure({ soft: true }).poll(() => groceryAmounts(account), {
                message: 'Seven dinners must buy exactly four ingredients, including barley and oil in grams',
                timeout: 5000,
            }).toEqual([
                { name: parsley, quantity: 1, unit: 'cups' },
                { name: walnutOil, quantity: 90, unit: 'g' },
                { name: starbeans, quantity: 4, unit: 'lbs' },
                { name: barley, quantity: 95, unit: 'g' },
            ]);

            await seedCardPlan(account, mockA.card, 5, monday);
            await page.reload();
            await generateList(page);
            await expect.poll(async () => (await groceryAmounts(account, 6)).filter(row => (
                row.name === starbeans || row.name === barley
            )), 'Five dinners must scale both pounds and grams to six decimals').toEqual([
                { name: starbeans, quantity: 2.857143, unit: 'lbs' },
                { name: barley, quantity: 67.857143, unit: 'g' },
            ]);
        });
    }

    test('B2 batch, portion and none marks determine what to buy', async ({ page, account }) => {
        await importCards(page, mockC.path);
        await seedCardPlan(account, mockC.card, 3);
        await page.goto('/plan');
        await generateList(page);
        await expectAmounts(account, {
            'frozen cloudberries': { quantity: 2.25, unit: 'cups' },
            'unsweetened oat drink': { quantity: 2.25, unit: 'cups' },
            'plain soy yogurt spoonful': { quantity: 6, unit: 'tbsp' },
        }, 'Three meals must buy six tablespoons of yogurt and no cardamom');
    });

    test('B3 an explicitly fixed recipe rounds up to whole batches', async ({ page, account }) => {
        await importCards(page, mockE.path);
        await seedCardPlan(account, mockE.card, 6);
        await page.goto('/plan');
        await generateList(page);
        const amounts = Object.fromEntries(mockE.card.ingredients.filter(line => line.scale !== 'none').map(line => [
            line.item, { quantity: Number(line.quantity) * (line.scale === 'portion' ? 6 : 2),
                unit: line.unit === 'Tbsp.' ? 'tbsp' : line.unit },
        ]));
        await expectAmounts(account, amounts, 'Six meals must buy two four-serving batches and six toppings');
    });

    test('B4 an unmarked forty-serving card buys one whole batch for three meals', async ({ page, account }) => {
        await importCards(page, mockB.path);
        await seedCardPlan(account, mockB.card, 3);
        await page.goto('/plan');
        await generateList(page);
        await expectAmounts(account, {
            'rolled oat flakes': { quantity: 4, unit: 'cups' },
            'toasted squash seeds': { quantity: 1, unit: 'cups' },
            'clover syrup': { quantity: 0.75, unit: 'cups' },
            'roasted seed paste': { quantity: 0.5, unit: 'cups' },
        }, 'Three snacks from a forty-serving card must buy every line for one whole batch');
    });

    test('B5 a comma in the gram fallback is a thousands separator', async ({ page, account }, testInfo) => {
        const file = testInfo.outputPath('MOCK-A.card.json');
        const card = {
            ...mockA.card,
            ingredients: mockA.card.ingredients.map(line => line.item === starbeans ? { ...line, quantity: 'about 4' } : line),
        };
        await writeFile(file, JSON.stringify(card), 'utf8');
        await importCards(page, file);
        await seedCardPlan(account, card, 7);
        await page.goto('/plan');
        await generateList(page);
        await expect.poll(async () => (await groceryAmounts(account)).find(row => row.name === starbeans),
            'The saved starbeans quantity must be the number 1814 in grams',
        ).toEqual({ name: starbeans, quantity: 1814, unit: 'g' });
    });

    test('B6 the inferred fixed-size note is separate in preview and results', async ({ page }) => {
        await page.goto('/recipes');
        const dialog = await previewFiles(page, [mockB.path, mockA.path]);
        const preview = dialog.getByRole('list', { name: 'Recipe file preview' });
        const note = 'MOCK-B: no batchKind mark and more than 7 servings; treated as fixed size';
        await expect(preview.getByText('MOCK-B: new', { exact: true })).toBeVisible();
        await expect(preview.getByText('MOCK-A: new', { exact: true })).toBeVisible();
        await expect.soft(
            preview.getByRole('listitem').and(preview.getByText(note, { exact: true })),
            'Preview has a separate fixed-size line for MOCK-B',
        ).toHaveCount(1, { timeout: 5000 });
        await expect(preview.getByText(/^MOCK-A: no batchKind mark/)).toHaveCount(0);
        await dialog.getByRole('button', { name: 'Import', exact: true }).click();
        await expect(dialog.getByText('2 of 2 saved', { exact: true })).toBeVisible();
        await expect(dialog.getByText('2 of 2 match their cards', { exact: true })).toBeVisible();
        const results = dialog.getByRole('list', { name: 'Recipe import results' });
        await expect.soft(
            results.getByRole('listitem').and(results.getByText(note, { exact: true })),
            'Results repeat the separate fixed-size line for MOCK-B',
        ).toHaveCount(1, { timeout: 5000 });
        await expect(results.getByText(/^MOCK-A: no batchKind mark/)).toHaveCount(0);
        await dialog.getByRole('button', { name: 'Close', exact: true }).click();
        await expect(dialog).toBeHidden();
        await previewFiles(page, [mockA.path]);
        await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(dialog).toBeHidden();
    });

    test('B7 a recipe without a card keeps its amounts and per-meal skipped count', async ({ page, account }) => {
        const recipe = { id: 'w3-groceries-legacy', title: 'Legacy supper fixture', mealType: 'dinner' as const };
        await account.db.doc(`users/${account.uid}/recipes/${recipe.id}`).set({
            ...recipe, servings: 4, cookTime: 0, calories: 200, protein: 10, carbs: 20, fat: 5,
            tags: [], folders: [], imageUrl: '', createdAt: Timestamp.now(),
            ingredients: [
                { item: 'Fixture rice', quantity: '2', unit: 'cups' },
                { item: 'Fixture eggs', amount: '3 eggs' },
                { item: 'Fixture salt', quantity: '', unit: '' },
            ],
        });
        await seedPlan(account, recipe, 3);
        await page.goto('/plan');
        await generateList(page);
        await expectAmounts(account, {
            'Fixture rice': { quantity: 1.5, unit: 'cups' },
            'Fixture eggs': { quantity: 3, unit: 'eggs' },
        }, 'Recipes without cards must keep the existing grocery amount and rounding rules');
        await expect(page.getByRole('alert')).toContainText('Skipped 3 ingredients that could not be added.');
    });

    test('B8 the saved edits win and changed barley is bought as written, not in its old grams', async ({ page, account }) => {
        await importCards(page, mockA.path);
        await page.getByRole('button', { name: `Edit recipe: ${mockA.card.title}`, exact: true }).click();
        await page.getByRole('button', { name: 'Ingredients 5', exact: true }).click();
        await page.getByLabel('Ingredient 1 quantity', { exact: true }).fill('2');
        await page.getByLabel('Ingredient 2 quantity', { exact: true }).fill('scant 1/3');
        await page.getByRole('button', { name: 'Delete ingredient 5', exact: true }).click();
        await page.getByRole('button', { name: /Save Changes$/ }).click();
        await expect(page.getByRole('heading', { name: 'Edit Recipe', exact: true })).toBeHidden();
        await seedCardPlan(account, mockA.card, 7);
        await page.goto('/plan');
        await generateList(page);
        await expect.poll(async () => (await groceryAmounts(account, 6)).filter(row => row.name === starbeans || row.name === parsley),
            'Edited starbeans must stay at two pounds and deleted parsley must stay absent',
        ).toEqual([{ name: starbeans, quantity: 2, unit: 'lbs' }]);
        await expect.poll(async () => ({
            barley: (await groceryAmounts(account, 6)).filter(row => row.name === barley),
            skipped: (await page.getByRole('alert').innerText()).match(/Skipped (\d+) ingredients?/)?.[1],
        }), 'Changed barley must be bought in cups and only the blank salt is skipped').toEqual({
            barley: [{ name: barley, quantity: 0.333333, unit: 'cups' }], skipped: '1',
        });
    });

    test('B9 cancelling another week’s replacement preserves the generated list and the manual item', async ({ page, account }) => {
        await importCards(page, mockA.path, mockB.path);
        const monday = getStartOfWeek();
        const thisWeek = await seedCardPlan(account, mockA.card, 1, monday);
        const nextWeek = await seedCardPlan(account, mockB.card, 1, addDays(monday, 7));
        const manual = {
            name: 'Fixture manual apples', quantity: 2, unit: 'pcs', aisle: 'Produce',
            isChecked: true, source: 'manual', createdAt: Timestamp.now(),
        };
        await groceryCollection(account).doc('manual-apples').set(manual);

        await page.goto('/plan');
        await expect(page.getByText(mockA.card.title, { exact: true }).first()).toBeVisible();
        await page.getByRole('button', { name: 'Next week', exact: true }).click();
        await expect(page.getByText(mockB.card.title, { exact: true }).first()).toBeVisible();
        await generateList(page);
        const planIds = async () => [...new Set((await groceryRows(account)).filter(
            row => row.data.source === 'generated',
        ).map(row => row.data.mealPlanId))];
        await expect.poll(planIds).toEqual([nextWeek]);
        const before = await groceryRows(account);
        await expect.poll(async () => (await groceryRows(account)).find(row => row.id === 'manual-apples')?.data).toEqual(manual);

        await page.getByRole('button', { name: 'Previous week', exact: true }).click();
        await expect(page.getByText(mockA.card.title, { exact: true }).first()).toBeVisible();
        const questions: string[] = [];
        let accept = false;
        page.on('dialog', async dialog => {
            questions.push(dialog.message());
            if (accept) await dialog.accept();
            else await dialog.dismiss();
        });
        await addToList(page).click();
        const question = /^Replace your shopping list with the week of .+\? The items from another week's plan will be removed\.$/;
        await expect.poll(() => questions).toEqual([expect.stringMatching(question)]);
        await expect(page.getByRole('alert')).toHaveCount(0);
        await expect(addToList(page)).toBeEnabled();
        await expect.poll(() => groceryRows(account)).toEqual(before);

        accept = true;
        await generateList(page);
        await expect.poll(planIds).toEqual([thisWeek]);
        await expect.poll(async () => (await groceryRows(account)).find(row => row.id === 'manual-apples')?.data).toEqual(manual);
    });

    test('B10 a failed card save leaves its fixed-size note in preview only', async ({ page }, testInfo) => {
        await page.goto('/recipes');
        const fixedCardPath = testInfo.outputPath('MOCK-A.card.json');
        await writeFile(fixedCardPath, JSON.stringify({ ...mockA.card, servings: 8 }), 'utf8');
        const dialog = await previewFiles(page, [mockB.path, fixedCardPath]);
        const note = 'MOCK-B: no batchKind mark and more than 7 servings; treated as fixed size';
        const savedNote = 'MOCK-A: no batchKind mark and more than 7 servings; treated as fixed size';
        const preview = dialog.getByRole('list', { name: 'Recipe file preview' });
        await expect(preview.getByText(note, { exact: true })).toBeVisible();
        await page.evaluate(() => sessionStorage.setItem('viomacro:e2e:fail:recipeImportSave', 'once'));
        await dialog.getByRole('button', { name: 'Import', exact: true }).click();
        await expect(dialog.getByText('1 of 2 saved', { exact: true })).toBeVisible();
        await expect(dialog.getByText('1 of 1 match their cards', { exact: true })).toBeVisible();
        const results = dialog.getByRole('list', { name: 'Recipe import results' });
        await expect(results.getByText('MOCK-B: save failed', { exact: true })).toBeVisible();
        await expect(preview.getByText(note, { exact: true })).toBeVisible();
        await expect(results.getByText(note, { exact: true }), 'A card whose save failed has no fixed-size note in results').toHaveCount(0);
        await expect(results.getByText(savedNote, { exact: true }), 'A successful card keeps its fixed-size note in mixed results').toHaveCount(1);
    });
});

test.describe('recipe-w3-groceries W5c-B', () => {
    test.afterEach(async ({ page }) => { assertNoUnexpectedAiCalls(page); });

    test('B1 scaled grocery amounts and piece wording at 390px', async ({ page, account }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        const recipe = { id: 'card-w5c-b-groceries', title: 'Fixture drumstick supper', mealType: 'dinner' as const };
        const ingredients = [
            { item: 'chicken drumsticks (about 15 to 17 pieces)', quantity: 'about 4 lb. 3', unit: 'oz.', altQuantity: '1,905', altUnit: 'g' },
            { item: 'fixture golden rice', quantity: '700', unit: 'g' },
        ];
        await account.db.doc(`users/${account.uid}/recipes/${recipe.id}`).set({
            ...recipe, servings: 7, cookTime: 25, calories: 200, protein: 10, carbs: 20, fat: 5,
            tags: [], folders: [], imageUrl: '', createdAt: Timestamp.now(), ingredients,
            card: { id: 'w5c-b-groceries', title: recipe.title, servings: 7, ingredients },
        });
        await seedPlan(account, recipe, 1);
        await page.goto('/plan');
        await generateList(page);
        await page.goto('/grocery');

        const chicken = page.getByRole('heading', { name: /^chicken drumsticks/ });
        await expect(chicken.locator('..').locator('h4, p'), 'The scaled row shows its name and whole grams').toHaveText([
            'chicken drumsticks', '272 g',
        ]);
        await expect(page.getByRole('heading', { name: 'fixture golden rice' }).locator('..').locator('p')).toHaveText('100 g');
    });
});

test.describe('recipe-w3-groceries G37', () => {
    test.afterEach(async ({ page }) => { assertNoUnexpectedAiCalls(page); });

    test('G1 worded amounts changed in the form reach the shopping list at 390px', async ({ page, account }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await importCards(page, mockA.path);
        await page.getByRole('button', { name: `Edit recipe: ${mockA.card.title}`, exact: true }).click();
        await page.getByRole('button', { name: 'Ingredients 5', exact: true }).click();
        await page.getByLabel('Ingredient 2 quantity', { exact: true }).fill('scant 3/4');
        await page.getByLabel('Ingredient 4 quantity', { exact: true }).fill('about 1/2 cup plus 2');
        await page.getByRole('button', { name: /Save Changes$/ }).click();
        await expect(page.getByRole('heading', { name: 'Edit Recipe', exact: true })).toBeHidden();
        await seedCardPlan(account, mockA.card, 7);
        await page.goto('/plan');
        await generateList(page);
        await expectAmounts(account, {
            [parsley]: { quantity: 1, unit: 'cups' }, [starbeans]: { quantity: 4, unit: 'lbs' },
            [barley]: { quantity: 0.75, unit: 'cups' }, [walnutOil]: { quantity: 0.625, unit: 'cups' },
        }, 'Both changed amounts must be on the list as written');
        await expect(page.getByRole('alert')).toContainText('Skipped 1 ingredient that could not be added.');

        await page.goto('/grocery');
        for (const [name, amount] of [[barley, '3/4 cup'], [walnutOil, '5/8 cup']]) {
            await expect(page.getByRole('heading', { name, exact: true }).locator('..').locator('p')).toHaveText(amount);
        }
    });
});
