import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { initializeTestEnvironment, type RulesTestContext } from '@firebase/rules-unit-testing';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { deleteApp, initializeApp } from 'firebase/app';
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from 'firebase/auth';
import { connectFirestoreEmulator, doc, getFirestore, setDoc, serverTimestamp, Timestamp } from 'firebase/firestore';
import { readEmulatorConfig } from '../../scripts/emulator-config.mjs';
import { qaSeedSettings } from '../../scripts/seed-qa-account.mjs';
import type { MealPlanMeal } from '../../src/features/meal-planning/planService';
import type { ImportCard } from '../../src/features/recipes/import/cardCheck';
import { mapRecipeCard } from '../../src/features/recipes/import/cardMapper';
import { addDays, formatDateKey, getStartOfWeek, toLocalDateKey } from '../../src/shared/date-utils';
import { assertNoUnexpectedAiCalls, installAiCallableGuard } from './helpers/mock-ai';

function fixture(id: string) {
    const path = fileURLToPath(new URL('../fixtures/recipe-cards/' + id + '.card.json', import.meta.url));
    return { path, card: JSON.parse(readFileSync(path, 'utf8')) as ImportCard };
}

const batch = fixture('MOCK-A');
const bites = fixture('MOCK-B');
const broth = fixture('MOCK-F');
const legacyId = 'legacy-test-dinner';
const legacyTitle = 'Old-shape test dinner';
const note = 'Freeze on cook day';
const plannedNotice = '9 meals of this recipe are planned this week. The page shows 7 portions at most.';
const dayNames = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const macros = { calories: 200, protein: 10, carbs: 20, fat: 5 };

async function login(page: Page, width = 1440) {
    const config = readEmulatorConfig();
    const id = randomUUID();
    const email = 'qa-recipe-w3-planner-' + id + '@example.com';
    const password = '123456';
    const app = initializeApp(config.firebase, 'recipe-w3-planner-' + id);
    let uid: string;
    try {
        const auth = getAuth(app);
        connectAuthEmulator(auth, 'http://' + config.host + ':' + config.ports.auth, { disableWarnings: true });
        const db = getFirestore(app);
        connectFirestoreEmulator(db, config.host, config.ports.firestore);
        const { user } = await createUserWithEmailAndPassword(auth, email, password);
        uid = user.uid;
        await setDoc(doc(db, 'users', uid), { settings: qaSeedSettings(null) });
    } finally {
        await deleteApp(app);
    }

    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    await page.goto('/auth');
    await page.getByPlaceholder('name@example.com').fill(email);
    await page.locator('input[type="password"]').fill(password);
    await page.getByRole('button', { name: /^Log In$/ }).last().click();
    await page.waitForURL('http://127.0.0.1:5173/');
    return uid;
}

async function withFixtures(run: (context: RulesTestContext) => Promise<void>) {
    const { projectId, host, ports } = readEmulatorConfig();
    const env = await initializeTestEnvironment({ projectId, firestore: { host, port: ports.firestore } });
    try {
        await env.withSecurityRulesDisabled(run);
    } finally {
        await env.cleanup();
    }
}

async function importCards(page: Page) {
    await page.goto('/recipes');
    await page.getByRole('button', { name: 'Import recipe files', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Import recipe files' });
    await dialog.getByLabel('Choose recipe files').setInputFiles([batch.path, bites.path, broth.path]);
    await dialog.getByRole('button', { name: 'Import', exact: true }).click();
    await expect(dialog.getByText('3 of 3 saved', { exact: true })).toBeVisible();
    await expect(dialog.getByText('3 of 3 match their cards', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
}

async function seedPlan(
    uid: string, week: Date, { cookDate, lunches = 0, legacy = false }: {
        cookDate?: string; lunches?: number; legacy?: boolean;
    } = {},
) {
    await withFixtures(async context => {
        const db = context.firestore();
        const now = Timestamp.now();
        await db.doc('users/' + uid + '/recipes/card-MOCK-A').set(mapRecipeCard(batch.card, serverTimestamp()));
        await db.doc('users/' + uid + '/recipes/card-MOCK-B').set(mapRecipeCard(bites.card, serverTimestamp()));
        await db.doc('users/' + uid + '/recipes/' + legacyId).set({
            title: legacyTitle, mealType: 'dinner', folders: [], imageUrl: '',
            servings: 2, cookTime: 0, ...macros, createdAt: now, tags: [],
        });
        const days = dayNames.map((dayName, day) => {
            const dinner = {
                id: 'dinner-' + day, recipeId: legacy ? legacyId : 'card-MOCK-A',
                name: legacy ? legacyTitle : batch.card.title, type: 'dinner', ...macros,
                ...(cookDate && { cookDate }),
            };
            const meals = legacy && day > 0 ? [] : [dinner];
            if (day < lunches) meals.push({ ...dinner, id: 'lunch-' + day, type: 'lunch' });
            return {
                date: toLocalDateKey(addDays(week, day)), dayName,
                totalCalories: meals.length * macros.calories, meals,
            };
        });
        const weekStart = toLocalDateKey(week);
        await db.doc('users/' + uid + '/mealPlans/' + weekStart).set({
            weekStart, weekEnd: toLocalDateKey(addDays(week, 6)), goal: 'Recipe planner fixture', days,
            dailyTargets: { calories: 1850, protein: 140, carbs: 185, fat: 60 },
            isAiGenerated: false, createdAt: now, updatedAt: now,
        });
    });
}

function dayColumn(page: Page, week: Date, day: number) {
    const date = toLocalDateKey(addDays(week, day));
    const heading = formatDateKey(date, { month: 'short', day: 'numeric' }, 'en-US');
    return page.getByRole('heading', { name: heading, exact: true, level: 3 }).locator('../../..');
}

function mealHeading(column: Locator, title: string) {
    return column.getByRole('heading', { name: title, exact: true });
}

function picker(page: Page, title: string) {
    return page.getByRole('heading', { name: title, exact: true }).locator('../../..');
}

async function openBatchPicker(page: Page, type: 'Dinner' | 'Snack') {
    await page.getByRole('button', { name: /Batch Cook/ }).click();
    await page.getByRole('button', { name: 'Select Meal', exact: true }).click();
    const chooser = page.getByRole('heading', { name: 'Batch Cook Which Meal?', exact: true }).locator('..');
    await chooser.getByText(type.toLowerCase(), { exact: true }).click();
    return picker(page, 'Select Batch ' + type + ' for the Week');
}

async function startEmptyWeek(page: Page) {
    await page.goto('/plan');
    await page.getByRole('button', { name: /Open Plan Wizard/ }).click();
    await page.getByRole('button', { name: /Start from Scratch/ }).click();
}

async function confirmPlan(page: Page) {
    await page.getByRole('button', { name: /Confirm Plan/ }).click();
    await expect(page.getByRole('button', { name: /Saved!/ })).toBeVisible();
}

async function swapDinner(page: Page, week: Date, day: number) {
    const column = dayColumn(page, week, day);
    const heading = mealHeading(column, batch.card.title);
    await heading.hover();
    await column.getByRole('button', { name: 'Swap ' + batch.card.title, exact: true }).click();
    await mealHeading(picker(page, 'Select Dinner'), legacyTitle).click();
    await expect(mealHeading(column, legacyTitle)).toBeVisible();
}

async function expectSavedMeals(
    uid: string, week: Date, type: 'dinner' | 'snack', name: string, cookDate?: string, soft = false,
) {
    await withFixtures(async context => {
        const plans = context.firestore().collection('users/' + uid + '/mealPlans');
        const weekStart = toLocalDateKey(week);
        await expect.configure({ soft }).poll(async () => {
            const saved = await plans.where('weekStart', '==', weekStart).get();
            return saved.docs.flatMap(plan => {
                const days = plan.data().days as { date: string; meals: (MealPlanMeal & { cookDate?: string })[] }[];
                return days.flatMap(day => day.meals.filter(meal => meal.type === type).map(meal => ({
                    date: day.date, name: meal.name,
                    ...(Object.hasOwn(meal, 'cookDate') && { cookDate: meal.cookDate }),
                })));
            });
        }, { message: 'seven saved ' + type + ' meals with the expected cookDate fields' }).toEqual(
            dayNames.map((_, day) => ({
                date: toLocalDateKey(addDays(week, day)), name, ...(cookDate && { cookDate }),
            })),
        );
    });
}

async function expectFreezeNotes(page: Page, week: Date, counts: number[], message: string) {
    for (let day = 0; day < dayNames.length; day++) {
        await expect(dayColumn(page, week, day)).toHaveCount(1);
    }
    await expect.poll(() => Promise.all(dayNames.map((_, day) =>
        dayColumn(page, week, day).getByText(note, { exact: true }).count(),
    )), { message }).toEqual(counts);
}

const closeDetail = (page: Page) => page.getByRole('button', { name: 'Close recipe details', exact: true });
const servings = (detail: Locator) => detail.getByText(/^\d+ servings?$/);

async function openBatchDetail(page: Page, week: Date) {
    await mealHeading(dayColumn(page, week, 0), batch.card.title).click();
    await expect(closeDetail(page)).toBeVisible();
    return closeDetail(page).locator('..');
}

const expectedLines = [
    ['fresh green starbeans', 'about 1 3/4 lb. (777 g without shells) fresh green starbeans'],
    ['pearl barley', '41 g (card: scant 1/2 cup for 7) pearl barley'],
    ['cold-pressed walnut oil', '39 g (card: about 1/3 cup plus 1 Tbsp. for 7) cold-pressed walnut oil'],
    ['chopped meadow parsley', '19 g (card: 1 cup for 7) chopped meadow parsley'],
];

async function expectThreePortionIngredients(rows: Locator) {
    for (const [item, line] of expectedLines) {
        await expect(rows.filter({ hasText: item })).toContainText(line);
    }
}

test.describe('recipe-w3-planner', () => {
    test.beforeEach(async ({ page }) => {
        await installAiCallableGuard(page);
    });

    test.afterEach(({ page }) => {
        assertNoUnexpectedAiCalls(page);
    });

    test('B1 Batch Cook saves seven cook dates and reloads four freeze notes', async ({ page }) => {
        const week = getStartOfWeek();
        const uid = await login(page);
        await importCards(page);
        await startEmptyWeek(page);
        const recipes = await openBatchPicker(page, 'Dinner');
        await mealHeading(recipes, batch.card.title).click();
        await confirmPlan(page);

        await page.reload();
        await expect(mealHeading(dayColumn(page, week, 6), batch.card.title)).toBeVisible();
        await Promise.all([
            expectSavedMeals(uid, week, 'dinner', batch.card.title, toLocalDateKey(addDays(week, -1)), true),
            expectFreezeNotes(page, week, [0, 0, 0, 1, 1, 1, 1], 'reloaded notes start on Thursday'),
        ]);
    });

    test('B2 swapping Thursday clears only its freeze note before and after save', async ({ page }) => {
        const week = getStartOfWeek();
        const uid = await login(page);
        await seedPlan(uid, week, { cookDate: toLocalDateKey(addDays(week, -1)) });
        await page.goto('/plan');
        await swapDinner(page, week, 3);
        await expectFreezeNotes(page, week, [0, 0, 0, 0, 1, 1, 1], 'only Friday through Sunday have freeze notes after swapping Thursday');
        await confirmPlan(page);
        await page.reload();
        await expect(mealHeading(dayColumn(page, week, 3), legacyTitle)).toBeVisible();
        await expectFreezeNotes(page, week, [0, 0, 0, 0, 1, 1, 1], 'reload preserves the swapped week’s freeze notes');
    });

    test('B3 four swaps leave three servings in the draft recipe and Guided Cooking', async ({ page }) => {
        const week = getStartOfWeek();
        const uid = await login(page);
        await seedPlan(uid, week, { cookDate: toLocalDateKey(addDays(week, -1)) });
        await page.goto('/plan');
        for (let day = 3; day < 7; day++) await swapDinner(page, week, day);

        const detail = await openBatchDetail(page, week);
        await expect(servings(detail), 'four swaps leave three planned servings').toHaveText('3 servings');
        const ingredients = detail.locator('section').filter({ has: page.getByRole('heading', { name: 'Ingredients', exact: true }) });
        await expectThreePortionIngredients(ingredients.locator('label'));
        await detail.getByRole('button', { name: /Start Guided Cooking/ }).click();
        await expectThreePortionIngredients(page.getByRole('listitem'));
    });

    test('B4 nine planned meals give a notice and open at seven servings', async ({ page }) => {
        const week = getStartOfWeek();
        const uid = await login(page);
        await seedPlan(uid, week, { lunches: 2 });
        await page.goto('/plan');

        const wednesday = dayColumn(page, week, 2);
        await mealHeading(wednesday, batch.card.title).click();
        const detail = closeDetail(page).locator('..');
        await expect(servings(detail)).toHaveText('7 servings');
        await expect(detail.getByText(plannedNotice, { exact: true }), 'nine planned meals are acknowledged').toHaveCount(1);
    });

    test('B5 Batch Cook hides base recipes and Add Dinner still offers them', async ({ page }) => {
        await login(page);
        await importCards(page);
        await startEmptyWeek(page);
        const batchPicker = await openBatchPicker(page, 'Dinner');
        await expect(mealHeading(batchPicker, batch.card.title)).toBeVisible();
        await expect.soft(mealHeading(batchPicker, broth.card.title), 'base recipe is hidden in Batch Cook').toHaveCount(0);
        await page.getByRole('button', { name: 'Close recipe picker', exact: true }).click();
        await expect(batchPicker).toBeHidden();

        await dayColumn(page, getStartOfWeek(), 0).getByText('Add Dinner', { exact: true }).click();
        const addPicker = picker(page, 'Select Dinner');
        await expect(mealHeading(addPicker, batch.card.title)).toBeVisible();
        await expect(mealHeading(addPicker, broth.card.title)).toBeVisible();
    });

    test('B7 cloning a saved batch shifts the cook date into the selected week', async ({ page }) => {
        const week = getStartOfWeek();
        const uid = await login(page);
        await seedPlan(uid, addDays(week, -7), { cookDate: toLocalDateKey(addDays(week, -8)) });
        await page.goto('/plan');
        await page.getByRole('button', { name: /Clone Last Week/ }).click();
        await expect(page.getByRole('alert')).toContainText('Previous saved plan cloned into this week');
        await confirmPlan(page);
        await Promise.all([
            expectSavedMeals(uid, week, 'dinner', batch.card.title, toLocalDateKey(addDays(week, -1)), true),
            expect(dayColumn(page, week, 3).getByText(note, { exact: true })).toHaveCount(1),
        ]);
    });

    test('B8 old plans, hand-planned meals and a fixed snack batch show no freeze note', async ({ page }) => {
        const week = getStartOfWeek();
        const uid = await login(page);
        await seedPlan(uid, week, { legacy: true });
        await page.goto('/plan');
        await expect(mealHeading(dayColumn(page, week, 0), legacyTitle)).toBeVisible();
        await expect(page.getByText(note, { exact: true })).toHaveCount(0);

        const thursday = dayColumn(page, week, 3);
        await thursday.getByText('Add Dinner', { exact: true }).click();
        await mealHeading(picker(page, 'Select Dinner'), batch.card.title).click();
        await expect(mealHeading(thursday, batch.card.title)).toBeVisible();
        await expect(page.getByText(note, { exact: true })).toHaveCount(0);

        const snackPicker = await openBatchPicker(page, 'Snack');
        await mealHeading(snackPicker, bites.card.title).click();
        await confirmPlan(page);
        await expectSavedMeals(uid, week, 'snack', bites.card.title);
        await page.reload();
        const snack = thursday.getByText(bites.card.title, { exact: true });
        await expect(snack).toBeVisible();
        await expect(page.getByText(note, { exact: true })).toHaveCount(0);
        await snack.click();
        await expect(picker(page, 'Select Snack')).toBeVisible();
        await page.getByRole('button', { name: 'Close recipe picker', exact: true }).click();
        await expect(picker(page, 'Select Snack')).toBeHidden();
    });

    for (const width of [390, 1440]) {
        test('B9 returns at the cooked size and clears it when closed at ' + width + 'px', async ({ page }) => {
            const week = getStartOfWeek();
            const uid = await login(page, width);
            await seedPlan(uid, week);
            await planCompanionRecipe(uid, week, 'lunch', [0, 1]);
            await page.goto('/plan');

            const detail = await openBatchDetail(page, week);
            await expect(servings(detail)).toHaveText('7 servings');
            const decrease = detail.getByRole('button', { name: 'Decrease servings', exact: true });
            await decrease.click();
            await decrease.click();
            await expect(servings(detail)).toHaveText('5 servings');
            await detail.getByRole('button', { name: /Start Guided Cooking/ }).click();
            const returnButton = width === 390 ? 'close Exit' : 'Full Recipe';
            await page.getByRole('button', { name: returnButton, exact: true }).click();
            await expect(servings(detail), 'returning from Guided Cooking keeps five servings').toHaveText('5 servings');

            await closeDetail(page).click();
            await expect(closeDetail(page)).toBeHidden();
            await mealHeading(dayColumn(page, week, 0), companion.card.title).click();
            await expect(servings(closeDetail(page).locator('..')), 'another recipe opens at its two planned servings').toHaveText('2 servings');
            await closeDetail(page).click();
            await expect(closeDetail(page)).toBeHidden();
            const reopened = await openBatchDetail(page, week);
            await expect(servings(reopened), 'reopening uses the week’s planned servings').toHaveText('7 servings');
        });
    }
});

const companion = fixture('MOCK-G');
const companionRecipeId = 'card-' + companion.card.id;
const batchRecipeId = 'card-' + batch.card.id;

async function updateFixtureMeals(
    uid: string, week: Date, update: (meals: MealPlanMeal[], day: number) => MealPlanMeal[],
) {
    await withFixtures(async context => {
        const plan = context.firestore().doc('users/' + uid + '/mealPlans/' + toLocalDateKey(week));
        const saved = (await plan.get()).data();
        const days = saved?.days as import('../../src/features/meal-planning/planService').MealPlanDay[];
        await plan.update({ days: days.map((day, index) => {
            const meals = update(day.meals, index);
            return { ...day, meals, totalCalories: meals.reduce((sum, meal) => sum + meal.calories, 0) };
        }) });
    });
}

async function planCompanionRecipe(uid: string, week: Date, type: 'dinner' | 'lunch', days: number[]) {
    await withFixtures(async context => {
        const recipe = context.firestore().doc('users/' + uid + '/recipes/' + companionRecipeId);
        await recipe.set(mapRecipeCard(companion.card, serverTimestamp()));
    });
    await updateFixtureMeals(uid, week, (meals, day) => {
        if (!days.includes(day)) return meals;
        return [...meals.filter(meal => meal.type !== type), {
            id: 'companion-' + day, recipeId: companionRecipeId, name: companion.card.title, type, ...macros,
        }];
    });
}

async function holdRecipeReads(page: Page) {
    const modulePath = '/src/features/recipes/recipeService.ts';
    await page.addInitScript(() => Reflect.set(window, 'plannerRecipeReadGates', new Map()));
    await page.route(url => url.port === '5173' && url.pathname === modulePath && !url.searchParams.has('planner-read'), route => (
        route.fulfill({
            contentType: 'text/javascript',
            body: `
                export * from "${modulePath}?planner-read";
                import { getRecipe as readRecipe } from "${modulePath}?planner-read";
                export async function getRecipe(userId, recipeId) {
                    const recipe = await readRecipe(userId, recipeId);
                    await new Promise(resolve => window.plannerRecipeReadGates.set(recipeId, resolve));
                    return recipe;
                }
            `,
        })
    ));
}

async function releaseRecipeRead(page: Page, recipeId: string) {
    await expect.poll(() => page.evaluate(id => {
        const gates = Reflect.get(window, 'plannerRecipeReadGates') as Map<string, () => void>;
        return gates.has(id);
    }, recipeId), 'the recipe read is held after Firestore responds').toBe(true);
    await page.evaluate(id => {
        const gates = Reflect.get(window, 'plannerRecipeReadGates') as Map<string, () => void>;
        gates.get(id)?.();
        gates.delete(id);
        // Give React a paint between the two releases so they cannot batch into one render.
        return new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }, recipeId);
}

test.describe('recipe-w3-planner fix round', () => {
    test.beforeEach(async ({ page }) => {
        await installAiCallableGuard(page);
    });

    test.afterEach(({ page }) => {
        assertNoUnexpectedAiCalls(page);
    });

    test('B10 rapid recipe taps use the newest recipe and its own planned servings', async ({ page }) => {
        const week = getStartOfWeek();
        const uid = await login(page);
        await seedPlan(uid, week);
        await planCompanionRecipe(uid, week, 'dinner', [1, 2, 3, 4, 5, 6]);
        await holdRecipeReads(page);
        await page.goto('/plan');

        const first = mealHeading(dayColumn(page, week, 0), batch.card.title);
        const second = mealHeading(dayColumn(page, week, 1), companion.card.title);
        const close = closeDetail(page);
        const detail = close.locator('..');
        const secondTitle = detail.getByRole('heading', { name: companion.card.title, exact: true });

        await first.click();
        await second.click();
        await releaseRecipeRead(page, batchRecipeId);
        await releaseRecipeRead(page, companionRecipeId);
        await expect(secondTitle).toBeVisible();
        await expect(servings(detail), 'the second recipe uses its six planned servings').toHaveText('6 servings');
        await detail.getByRole('button', { name: /Start Guided Cooking/ }).click();
        await expect(page.getByRole('listitem').filter({ hasText: 'sliced amber plums' })).toContainText('257 g');
        await page.getByRole('button', { name: 'Full Recipe', exact: true }).click();
        await close.click();
        await expect(close).toBeHidden();

        await first.click();
        await second.click();
        await releaseRecipeRead(page, companionRecipeId);
        await expect(secondTitle).toBeVisible();
        await releaseRecipeRead(page, batchRecipeId);
        await expect(secondTitle, 'the older response cannot replace the newest recipe').toBeVisible();
        await close.click();
        await expect(close).toBeHidden();

        await first.click();
        await releaseRecipeRead(page, batchRecipeId);
        await expect(servings(detail)).toHaveText('1 serving');
        await close.click();
        await expect(close).toBeHidden();
        await second.click();
        await releaseRecipeRead(page, companionRecipeId);
        await expect(secondTitle).toBeVisible();
        await expect(servings(detail)).toHaveText('6 servings');
    });

    test('B11 scalable snacks show freeze notes Thursday through Sunday', async ({ page }) => {
        const week = getStartOfWeek();
        const uid = await login(page);
        await seedPlan(uid, week, { cookDate: toLocalDateKey(addDays(week, -1)) });
        await updateFixtureMeals(uid, week, meals => meals.map(meal => ({ ...meal, type: 'snack' })));
        await page.goto('/plan');

        for (let day = 0; day < dayNames.length; day++) {
            await expect(dayColumn(page, week, day).getByText(batch.card.title, { exact: true })).toBeVisible();
        }
        await expectFreezeNotes(page, week, [0, 0, 0, 1, 1, 1, 1], 'scalable snack notes start on Thursday');
    });
});

test.describe('1.0 G36 Batch Cook keeps eaten meals', () => {
    async function readWeek(uid: string, week: Date) {
        let plan: { days: { meals: MealPlanMeal[] }[]; mealStatus?: Record<string, boolean> } | undefined;
        await withFixtures(async context => {
            const saved = await context.firestore().doc('users/' + uid + '/mealPlans/' + toLocalDateKey(week)).get();
            plan = saved.data() as typeof plan;
        });
        return {
            meals: plan!.days.map(day => day.meals.map(meal => meal.type + ': ' + meal.name)),
            eaten: Object.entries(plan!.mealStatus ?? {}).filter(([, eaten]) => eaten).map(([id]) => id).sort(),
        };
    }

    test('G36 a dinner ticked as eaten stays with its tick and the other six days are filled', async ({ page }) => {
        await installAiCallableGuard(page);
        const uid = await login(page, 390);
        const week = getStartOfWeek(new Date());
        await seedPlan(uid, week);
        await page.goto('/plan');
        await page.getByRole('button', { name: 'Mark as eaten: ' + batch.card.title, exact: true }).first().click();
        await expect.poll(async () => (await readWeek(uid, week)).eaten, { message: 'the tick is saved first' }).toEqual(['dinner-0']);

        await mealHeading(await openBatchPicker(page, 'Dinner'), legacyTitle).click();
        await confirmPlan(page);

        const saved = await readWeek(uid, week);
        expect.soft(saved.eaten, 'the eaten dinner keeps its tick').toEqual(['dinner-0']);
        expect.soft(saved.meals, 'only the days not eaten yet get the batch dinner').toEqual(
            dayNames.map((_, day) => ['dinner: ' + (day === 0 ? batch.card.title : legacyTitle)]));
        assertNoUnexpectedAiCalls(page);
    });

    test('G36 a day with an eaten snack in the old saved shape stays exactly as it is', async ({ page }) => {
        await installAiCallableGuard(page);
        const uid = await login(page);
        const week = getStartOfWeek(new Date());
        await seedPlan(uid, week);
        await withFixtures(async context => {
            const ref = context.firestore().doc('users/' + uid + '/mealPlans/' + toLocalDateKey(week));
            const days = (await ref.get()).data()!.days as { meals: MealPlanMeal[] }[];
            days[0].meals.push(
                { id: 'snack-eaten', name: 'Eaten snack', type: 'snack', ...macros, isEaten: true },
                { id: 'snack-open', name: 'Open snack', type: 'snack', ...macros, isEaten: false },
            );
            days[1].meals.push({ id: 'snack-tuesday', name: 'Tuesday snack', type: 'snack', ...macros, isEaten: false });
            await ref.update({ days });
        });
        await page.goto('/plan');
        await mealHeading(await openBatchPicker(page, 'Snack'), bites.card.title).click();
        await confirmPlan(page);

        const saved = await readWeek(uid, week);
        const dinner = 'dinner: ' + batch.card.title;
        expect.soft(saved.eaten, 'the eaten snack keeps its tick').toEqual(['snack-eaten']);
        expect.soft(saved.meals, 'Monday keeps both snacks and the other days get the batch snack').toEqual(
            dayNames.map((_, day) => day === 0
                ? [dinner, 'snack: Eaten snack', 'snack: Open snack'] : [dinner, 'snack: ' + bites.card.title]));
        assertNoUnexpectedAiCalls(page);
    });
});
