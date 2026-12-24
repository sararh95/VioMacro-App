import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, type RulesTestContext } from '@firebase/rules-unit-testing';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { deleteApp, initializeApp } from 'firebase/app';
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from 'firebase/auth';
import { serverTimestamp, Timestamp } from 'firebase/firestore';
import { readEmulatorConfig } from '../../scripts/emulator-config.mjs';
import { qaSeedSettings } from '../../scripts/seed-qa-account.mjs';
import type { ImportCard } from '../../src/features/recipes/import/cardCheck';
import { mapRecipeCard } from '../../src/features/recipes/import/cardMapper';
import { addDays, formatDateKey, getStartOfWeek, toLocalDateKey } from '../../src/shared/date-utils';
import { assertNoUnexpectedAiCalls, installAiCallableGuard } from './helpers/mock-ai';

function fixture(id: string) {
    return JSON.parse(readFileSync(new URL(`../fixtures/recipe-cards/${id}.card.json`, import.meta.url), 'utf8')) as ImportCard;
}

const smoothie = fixture('MOCK-E');
const scalable = fixture('MOCK-A');
const notice = '6 meals of this recipe are planned this week. It makes 4 servings: make it 2 times.';

async function seedAccount(week: Date) {
    const config = readEmulatorConfig();
    const id = randomUUID();
    const email = `qa-recipe-w3-batches-${id}@example.com`;
    const password = '123456';
    const app = initializeApp(config.firebase, `recipe-w3-batches-${id}`);
    let uid: string;
    try {
        const auth = getAuth(app);
        connectAuthEmulator(auth, `http://${config.host}:${config.ports.auth}`, { disableWarnings: true });
        const { user } = await createUserWithEmailAndPassword(auth, email, password);
        uid = user.uid;
    } finally {
        await deleteApp(app);
    }

    await withFixtures(async context => {
        const user = context.firestore().doc(`users/${uid}`);
        const now = Timestamp.now();
        const weekStart = toLocalDateKey(week);
        const { calories, protein, carbs, fat } = smoothie.nutritionPerServing;
        const days = Array.from({ length: 7 }, (_, day) => {
            const date = toLocalDateKey(addDays(week, day));
            const meals = day < 6 ? [{
                id: `smoothie-${day}`, recipeId: `card-${smoothie.id}`, name: smoothie.title, type: 'smoothie',
                calories, protein, carbs, fat,
            }] : [];
            return { date, dayName: formatDateKey(date, { weekday: 'long' }, 'en-US'), totalCalories: meals.length * calories, meals };
        });
        await user.set({ settings: qaSeedSettings(null) });
        for (const card of [smoothie, scalable]) {
            await user.collection('recipes').doc(`card-${card.id}`).set(mapRecipeCard(card, serverTimestamp()));
        }
        await user.collection('mealPlans').doc(weekStart).set({
            weekStart, weekEnd: toLocalDateKey(addDays(week, 6)), goal: 'Synthetic fixed-size smoothie plan', days,
            dailyTargets: { calories: 1850, protein: 140, carbs: 185, fat: 60 },
            isAiGenerated: false, createdAt: now, updatedAt: now,
        });
    });
    return { email, password, uid };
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

async function login(page: Page, email: string, password: string) {
    await page.goto('/auth');
    await page.getByPlaceholder('name@example.com').fill(email);
    await page.locator('input[type="password"]').fill(password);
    await page.getByRole('button', { name: /^Log In$/ }).last().click();
    await expect(page).toHaveURL('http://127.0.0.1:5173/');
}

async function expectBatchNotice(scope: Page | Locator, where: string) {
    const line = scope.getByText(notice, { exact: true });
    await expect(line, `${where} has exactly one two-batch notice`).toHaveCount(1);
    await expect(line).toBeVisible();
}

test.describe('recipe-w3-batches', () => {
    test.afterEach(({ page }) => assertNoUnexpectedAiCalls(page));

    for (const width of [390, 1440]) {
        test(`B1 planner, cooking, Recipes and groceries agree for two smoothie batches at ${width}px`, async ({ page }) => {
            const week = getStartOfWeek();
            const { email, password, uid } = await seedAccount(week);
            await installAiCallableGuard(page);
            await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
            await login(page, email, password);

            const recipeHeading = (scope: Page | Locator, name: string) => scope.getByRole('heading', { name, exact: true });
            const close = page.getByRole('button', { name: 'Close recipe details', exact: true });
            const detail = close.locator('..');
            const start = detail.getByRole('button', { name: /Start Guided Cooking/ });
            const back = page.getByRole('button', { name: width === 390 ? 'close Exit' : 'Full Recipe', exact: true });
            const closeDetail = async () => {
                await close.click();
                await expect(close).toBeHidden();
            };

            await page.goto('/plan');
            const monday = page.getByRole('heading', {
                name: formatDateKey(toLocalDateKey(week), { month: 'short', day: 'numeric' }, 'en-US'), exact: true, level: 3,
            }).locator('../../..');
            await recipeHeading(monday, smoothie.title).click();
            await expect(close).toBeVisible();
            await expectBatchNotice(detail, 'planner recipe detail');
            await start.click();
            await expectBatchNotice(page, 'guided cooking from the planner');
            await expect(recipeHeading(page, 'Blend for 4')).toBeVisible();
            await expect(recipeHeading(page, 'Topping')).toBeVisible();
            await back.click();
            await expectBatchNotice(detail, 'planner recipe detail after cooking');
            await closeDetail();

            await page.goto('/recipes');
            await recipeHeading(page, smoothie.title).click();
            await expect(close).toBeVisible();
            await expectBatchNotice(detail, 'Recipes page detail');
            await start.click();
            await expectBatchNotice(page, 'guided cooking from Recipes');
            await back.click();
            await expectBatchNotice(detail, 'Recipes page detail after cooking');
            await closeDetail();
            await recipeHeading(page, scalable.title).click();
            await expect(close).toBeVisible();
            await expect(detail.getByText(/make it \d+ times/)).toHaveCount(0);
            await closeDetail();

            await page.goto('/plan');
            await page.getByRole('button', { name: 'Add to List', exact: true }).click();
            await expect(page.getByRole('alert')).toContainText(/Added \d+ items? to your shopping list\./);
            await withFixtures(async context => {
                const pears = context.firestore().collection(`users/${uid}/groceryItems`).where('name', '==', 'frosted pears');
                await expect.poll(async () => (await pears.get()).docs.map(row => ({
                    quantity: row.get('quantity'), unit: row.get('unit'),
                })), 'grocery list buys four cups of frosted pears for two batches').toEqual([{ quantity: 4, unit: 'cups' }]);
            });
        });
    }
});

test.describe('recipe-w3-batches recipe-w5c-page', () => {
    test.afterEach(({ page }) => assertNoUnexpectedAiCalls(page));

    for (const width of [390, 1440]) {
        test(`W5c-A B1 Recipes reads the plan saved in another tab at ${width}px`, async ({ page, context }) => {
            const week = getStartOfWeek();
            const { email, password, uid } = await seedAccount(week);
            const weekStart = toLocalDateKey(week);
            const planPath = `users/${uid}/mealPlans/${weekStart}`;
            await withFixtures(async fixtureContext => {
                const plan = fixtureContext.firestore().doc(planPath);
                const days = (await plan.get()).get('days') as { meals: unknown[]; totalCalories: number }[];
                await plan.update({
                    days: days.map((day, index) => index < 4 ? day : { ...day, meals: [], totalCalories: 0 }),
                });
            });

            const viewport = { width, height: width === 390 ? 844 : 1000 };
            await installAiCallableGuard(page);
            await page.setViewportSize(viewport);
            await login(page, email, password);
            await page.goto('/recipes');
            const tileHeading = page.getByRole('heading', { name: smoothie.title, exact: true });
            await expect(tileHeading).toBeVisible();

            const planner = await context.newPage();
            await installAiCallableGuard(planner);
            await planner.setViewportSize(viewport);
            await planner.goto('/plan');
            await planner.getByTitle('Toggle Daily Smoothie', { exact: true }).click();
            const picker = planner.getByRole('heading', { name: 'Select Smoothie', exact: true }).locator('../../..');
            for (const day of [4, 5]) {
                const date = toLocalDateKey(addDays(week, day));
                const heading = formatDateKey(date, { month: 'short', day: 'numeric' }, 'en-US');
                const column = planner.getByRole('heading', { name: heading, exact: true, level: 3 }).locator('../../..');
                await column.getByText('Add Smoothie', { exact: true }).click();
                await picker.getByRole('heading', { name: smoothie.title, exact: true }).click();
                await expect(column.getByRole('heading', { name: smoothie.title, exact: true })).toBeVisible();
            }
            await planner.getByRole('button', { name: /Confirm Plan$/ }).click();
            await expect(planner.getByRole('button', { name: /Saved!$/ })).toBeVisible();
            await withFixtures(async fixtureContext => {
                const plan = fixtureContext.firestore().doc(planPath);
                await expect.poll(async () => {
                    const days = (await plan.get()).get('days') as { meals: { recipeId?: string }[] }[];
                    return days.filter(day => day.meals.some(meal => meal.recipeId === `card-${smoothie.id}`)).length;
                }, { message: 'the second tab saved the smoothie on six days' }).toBe(6);
            });
            assertNoUnexpectedAiCalls(planner);

            await tileHeading.click();
            const close = page.getByRole('button', { name: 'Close recipe details', exact: true });
            await expect(close).toBeVisible();
            await expect(close.locator('..'), 'opening the recipe uses the six saved meals').toContainText(notice);
        });
    }

    test('W5c-A B2 zero cook tile and taller scrollable cooking ingredients at 390px', async ({ page }) => {
        const { email, password, uid } = await seedAccount(getStartOfWeek());
        await withFixtures(async fixtureContext => {
            const ingredients = Array.from({ length: 12 }, (_, index) => ({
                group: 'Test mix', item: `test flake ${index + 1}`, quantity: '1', unit: 'tsp.', note: 'crush well',
            }));
            const card = { ...smoothie, ingredients };
            await fixtureContext.firestore().doc(`users/${uid}/recipes/card-${card.id}`).set(mapRecipeCard(card, serverTimestamp()));
        });

        await installAiCallableGuard(page);
        await page.setViewportSize({ width: 390, height: 844 });
        await login(page, email, password);
        await page.goto('/recipes');
        const heading = page.getByRole('heading', { name: smoothie.title, exact: true });
        await expect(heading).toBeVisible();
        await expect.soft(heading.locator('../../..'), 'a zero-minute recipe tile says No cook').toContainText('No cook');
        await heading.click();
        await page.getByRole('button', { name: /Start Guided Cooking/ }).click();
        const lastIngredient = page.getByRole('listitem').filter({ hasText: 'test flake 12' });
        const list = page.getByRole('list').filter({ has: lastIngredient });
        await expect(list.getByRole('listitem')).toHaveCount(12);
        const box = list.locator('../..');
        await expect.poll(() => box.evaluate(element => ({
            tallerThan160: element.clientHeight > 160,
            canScroll: element.scrollHeight > element.clientHeight && getComputedStyle(element).overflowY === 'auto',
        })), { message: 'the guided ingredient box exceeds 160 px and scrolls' }).toEqual({
            tallerThan160: true,
            canScroll: true,
        });
        const emptySpace = await page.getByRole('button', { name: /Next Step|Finish/ }).evaluate(button => {
            const panel = button.closest('section')!;
            return panel.scrollHeight - panel.scrollTop - (button.getBoundingClientRect().bottom - panel.getBoundingClientRect().top);
        });
        expect(emptySpace, 'nothing but the panel edge comes after the last button').toBeLessThan(60);
    });
});

test('recipe-w3-batches W5c-A U9 Recipes tiles show a chip only for valid cook times', async ({ page }) => {
    const { email, password, uid } = await seedAccount(getStartOfWeek());
    const cases = [
        { title: 'Missing test cook time', cookTime: undefined, chip: [] },
        { title: 'Text test cook time', cookTime: '25', chip: [] },
        { title: 'Infinite test cook time', cookTime: Infinity, chip: [] },
        { title: 'Negative test cook time', cookTime: -5, chip: [] },
        { title: 'Zero test cook time', cookTime: 0, chip: ['No cook'] },
        { title: 'Positive test cook time', cookTime: 25, chip: ['25m'] },
    ];
    await withFixtures(async context => {
        const recipes = context.firestore().collection(`users/${uid}/recipes`);
        for (const { title, cookTime } of cases) {
            const record: Record<string, unknown> = { ...mapRecipeCard(smoothie, serverTimestamp()), title };
            if (cookTime === undefined) delete record.cookTime;
            else record.cookTime = cookTime;
            await recipes.doc(title).set(record);
        }
    });

    await installAiCallableGuard(page);
    await login(page, email, password);
    await page.goto('/recipes');
    const chips = [];
    for (const { title } of cases) {
        const heading = page.getByRole('heading', { name: title, exact: true });
        await expect(heading).toBeVisible();
        const time = heading.locator('../../..').getByText('timer', { exact: true }).locator('..');
        chips.push((await time.allTextContents()).map(text => text.replace(/^timer\s*/, '').trim()));
    }
    assertNoUnexpectedAiCalls(page);
    expect(chips, 'Only finite nonnegative cook times should produce a tile chip').toEqual(cases.map(({ chip }) => chip));
});
