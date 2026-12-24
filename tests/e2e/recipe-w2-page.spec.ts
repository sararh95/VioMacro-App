import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { expect, test, type Page } from '@playwright/test';
import { deleteApp, initializeApp } from 'firebase/app';
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from 'firebase/auth';
import { connectFirestoreEmulator, doc, getFirestore, setDoc, Timestamp } from 'firebase/firestore';
import { readEmulatorConfig } from '../../scripts/emulator-config.mjs';
import { qaSeedSettings } from '../../scripts/seed-qa-account.mjs';
import type { ImportCard } from '../../src/features/recipes/import/cardCheck';
import { assertNoUnexpectedAiCalls, installAiCallableGuard } from './helpers/mock-ai';

const password = '123456';
const cards = ['MOCK-A', 'MOCK-B', 'MOCK-C'].map(id => {
    const path = fileURLToPath(new URL(`../fixtures/recipe-cards/${id}.card.json`, import.meta.url));
    const card = JSON.parse(readFileSync(path, 'utf8')) as ImportCard & Required<Pick<ImportCard, 'headnote' | 'instructions'>>;
    return { path, card };
});

async function login(page: Page, width = 1440) {
    const config = readEmulatorConfig();
    const id = randomUUID();
    const email = `qa-recipe-w2-page-${id}@example.com`;
    const app = initializeApp(config.firebase, `recipe-w2-page-${id}`);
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

    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    await page.goto('/auth');
    await page.getByPlaceholder('name@example.com').fill(email);
    await page.locator('input[type="password"]').fill(password);
    await page.getByRole('button', { name: /^Log In$/ }).last().click();
    await page.waitForURL('http://127.0.0.1:5173/');
    return uid;
}

async function importCards(page: Page, files: typeof cards) {
    await page.goto('/recipes');
    await page.getByRole('button', { name: 'Import recipe files', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Import recipe files' });
    await dialog.getByLabel('Choose recipe files').setInputFiles(files.map(({ path }) => path));
    await dialog.getByRole('button', { name: 'Import', exact: true }).click();
    await dialog.getByText(`${files.length} of ${files.length} saved`, { exact: true }).waitFor();
    await dialog.getByText(`${files.length} of ${files.length} match their cards`, { exact: true }).waitFor();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
}

function closeDetail(page: Page) {
    return page.getByRole('button', { name: 'Close recipe details', exact: true });
}

async function openDetail(page: Page, title: string) {
    await page.getByRole('heading', { name: title, exact: true }).click();
    const close = closeDetail(page);
    await close.waitFor();
    return close.locator('..');
}

const omitted = ['id', 'status', 'sourceRecord', 'quantity', 'unit', 'altQuantity', 'altUnit', 'scale'];

function savedStrings(value: unknown, path = ''): { path: string; text: string }[] {
    if (typeof value === 'string') return value ? [{ path, text: value }] : [];
    if (!value || typeof value !== 'object') return [];
    return Object.entries(value).flatMap(([key, field]) => (
        omitted.includes(key) ? [] : savedStrings(field, `${path}.${key}`)
    ));
}

function textWithoutTooltips(element: Element) {
    const clone = element.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('[class~="group/tooltip"] > span').forEach(tooltip => tooltip.remove());
    return clone.innerText.replace(/\s+/g, ' ');
}

async function seedLegacyRecipe(uid: string, title: string) {
    const { projectId, host, ports } = readEmulatorConfig();
    const fixtures = await initializeTestEnvironment({ projectId, firestore: { host, port: ports.firestore } });
    try {
        await fixtures.withSecurityRulesDisabled(async context => {
            const db = context.firestore();
            const recipeId = 'w2-page-legacy';
            const createdAt = Timestamp.now();
            const macros = { calories: 200, protein: 10, carbs: 20, fat: 5 };
            // Current client write rules require tags. Seed the older record exactly,
            // then open its detail via a saved meal in the real planner.
            await db.doc(`users/${uid}/recipes/${recipeId}`).set({
                title, mealType: 'dinner', folders: [], imageUrl: '', servings: 2,
                cookTime: 0, ...macros, createdAt,
            });
            const monday = new Date();
            monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
            const sunday = new Date(monday);
            sunday.setDate(sunday.getDate() + 6);
            const dateKey = (date: Date) => date.toLocaleDateString('sv-SE');
            await db.doc(`users/${uid}/mealPlans/w2-page-plan`).set({
                weekStart: dateKey(monday), weekEnd: dateKey(sunday), goal: 'Legacy recipe detail fixture',
                days: [{
                    date: dateKey(monday), dayName: 'Monday', totalCalories: macros.calories,
                    meals: [{ id: 'w2-page-meal', recipeId, name: title, type: 'dinner', ...macros, isEaten: false }],
                }],
                dailyTargets: { calories: 1850, protein: 140, carbs: 185, fat: 60 },
                isAiGenerated: false, createdAt, updatedAt: createdAt,
            });
        });
    } finally {
        await fixtures.cleanup();
    }
}

test.describe('recipe-w2-page', () => {
    test.beforeEach(async ({ page }) => { await installAiCallableGuard(page); });
    test.afterEach(async ({ page }) => { assertNoUnexpectedAiCalls(page); });

    test('B1 opens all three imported cards and displays each saved string', async ({ page }) => {
        await login(page);
        await importCards(page, cards);
        for (const { card } of cards) {
            const detail = await openDetail(page, card.title);
            await expect(page.getByText(card.headnote, { exact: true })).toHaveCount(1);
            const pageText = (await detail.innerText()).replace(/\s+/g, ' ');
            for (const { path, text } of savedStrings(card)) {
                if (path === '.mealType' || path.startsWith('.instructions.')) continue;
                expect.soft(pageText.includes(text.replace(/\s+/g, ' ')), `${card.id}${path}: ${text}`).toBe(true);
            }
            const mealTypes = await detail.locator('dt:text-is("Meal type") + dd').allTextContents();
            expect.soft(mealTypes, `${card.id} meal type element`).toEqual([card.mealType]);
            const steps = await detail.getByRole('heading', { name: /^Step \d+$/ }).evaluateAll(headings => headings.map(heading => {
                const body = heading.closest('.tick-box')?.querySelector('[data-testid="step-lines"]');
                return {
                    heading: heading.textContent?.trim(),
                    text: body?.textContent?.replace(/\s+/g, ' ').trim(),
                    hasTooltip: !!body?.querySelector('[class~="group/tooltip"], [role="tooltip"], [popover]'),
                };
            }));
            expect(steps, `${card.id} step count`).toHaveLength(card.instructions.length);
            for (const [index, instruction] of card.instructions.entries()) {
                const step = `Step ${index + 1}`;
                expect.soft(steps[index].heading, `${card.id} step number at index ${index}`).toBe(step);
                expect.soft(steps[index].hasTooltip, `${card.id} ${step} has an ingredient tooltip`).toBe(false);
                expect.soft(steps[index].text, `${card.id} ${step} text`).toBe(instruction.step.replace(/\s+/g, ' ').trim());
            }
            for (const internalText of [card.id, card.status, card.sourceRecord]) {
                if (internalText) expect.soft(pageText.includes(internalText), `${internalText} is internal`).toBe(false);
            }
            await closeDetail(page).click();
        }
    });

    test('B2 keeps nutrition unknowns and the one lower bound in their rows', async ({ page }) => {
        await login(page);
        const fixture = cards[2];
        await importCards(page, [fixture]);
        const detail = await openDetail(page, fixture.card.title);
        const nutrients = detail.getByTestId('recipe-card-nutrition');
        await expect(nutrients.getByText('not known yet', { exact: true }), 'Sugars and Sodium should be unknown').toHaveCount(2);
        await expect(nutrients.getByText(/^at least /), 'Only Protein carries a lower bound').toHaveCount(1);
        const sugars = await nutrients.getByText('Sugars', { exact: true }).locator('..').allTextContents();
        expect(sugars).toHaveLength(1);
        expect(sugars[0]).not.toContain('0 g');
    });

    test('B3 keeps both long and short cards inside the 390px viewport', async ({ page }) => {
        await login(page, 390);
        const fixtures = [cards[0], cards[2]];
        await importCards(page, fixtures);
        for (const { card } of fixtures) {
            const detail = await openDetail(page, card.title);
            const fitsWidth = await detail.evaluate(element => (
                document.documentElement.scrollWidth <= document.documentElement.clientWidth &&
                element.scrollWidth <= element.clientWidth
            ));
            expect.soft(fitsWidth, `${card.id} must not scroll horizontally`).toBe(true);
            const besideBack = await detail.getByTestId('step-lines').first().locator('label').first().evaluate(line => {
                const back = document.querySelector('[aria-label="Close recipe details"]')!;
                line.closest('.overflow-y-auto')!.scrollTop += line.getBoundingClientRect().top - 10;
                const { right, top, height } = back.getBoundingClientRect();
                return document.elementFromPoint(right + 12, top + height / 2)?.closest('label')?.textContent ?? '';
            });
            expect(besideBack, 'a line to tick never lies under the back button').toBe('');
            if (card.doAhead?.length) {
                const heading = detail.getByRole('heading', { name: 'Do ahead', exact: true });
                const message = 'Do ahead must be rendered on the long card';
                await expect.soft(heading, message).toHaveCount(1);
                const count = await heading.count();
                expect.soft(count, message).toBe(1);
                if (count === 1) {
                    const bounds = await heading.boundingBox();
                    expect(bounds).not.toBeNull();
                    expect(bounds!.x).toBeGreaterThanOrEqual(0);
                    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
                }
            }
            await closeDetail(page).click();
        }
    });

    test('B4 a legacy recipe with no tags shows no invented copy or bars', async ({ page }) => {
        const uid = await login(page);
        const title = 'Legacy test bowl without tags';
        await seedLegacyRecipe(uid, title);
        await page.goto('/plan');
        const detail = await openDetail(page, title);
        const text = (await detail.innerText()).toLowerCase();
        const invented = ['High Protein', 'Quick Prep', 'Difficulty', 'Medium', 'metabolism', 'Prep Time', '15 Mins'];
        expect(invented.filter(label => text.includes(label.toLowerCase())), 'Legacy recipe shows invented copy').toEqual([]);
        const bars = ['100%', '85%', '30%', '45%'];
        const widths = await detail.locator('[style]').evaluateAll(elements => elements
            .map(element => (element as HTMLElement).style.width)
            .filter(Boolean));
        expect(bars.filter(width => widths.includes(width)), 'Legacy recipe shows invented macro bars').toEqual([]);
    });

    test('B5 starts Guided Cooking with the first step and returns to the recipe', async ({ page }) => {
        await login(page);
        const fixture = cards[0];
        await importCards(page, [fixture]);
        const detail = await openDetail(page, fixture.card.title);
        await detail.getByRole('button', { name: /Start Guided Cooking/ }).click();
        const stepOne = page.getByRole('heading', { name: 'Step 1', exact: true });
        await expect(stepOne).toBeVisible();
        expect(await stepOne.locator('..').evaluate(textWithoutTooltips)).toContain(fixture.card.instructions[0].step);
        await page.getByRole('button', { name: 'Full Recipe', exact: true }).click();
        await expect(closeDetail(page)).toBeVisible();
        await closeDetail(page).click();
        await expect(closeDetail(page)).toBeHidden();

        await page.getByRole('button', { name: 'Import recipe files', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'Import recipe files' });
        await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(dialog).toBeHidden();
    });
});

test.describe('recipe-w2-page edits', () => {
    test.beforeEach(async ({ page }) => { await installAiCallableGuard(page); });
    test.afterEach(async ({ page }) => { assertNoUnexpectedAiCalls(page); });

    for (const width of [390, 1440]) {
        test('B11 saved servings and cook time agree after reload at ' + width + 'px', async ({ page }) => {
            await login(page, width);
            const fixture = cards[0];
            const title = fixture.card.title;
            await importCards(page, [fixture]);

            const edit = page.getByRole('button', { name: 'Edit recipe: ' + title, exact: true });
            const formHeading = page.getByRole('heading', { name: 'Edit Recipe', exact: true });
            const servings = page.getByLabel('Servings', { exact: true });
            const cook = page.getByLabel('Cook Time (minutes)', { exact: true });
            const protein = page.getByLabel('Protein (g)', { exact: true });
            await edit.click();
            await servings.fill('5');
            await cook.fill('12');
            await protein.fill('20');
            await page.getByRole('button', { name: /Save Changes$/ }).click();
            await expect(formHeading).toBeHidden();
            await page.reload();

            const heading = page.getByRole('heading', { name: title, exact: true });
            const tile = heading.locator('..').locator('..').locator('..');
            await expect(tile.getByText('timer', { exact: true }).locator('..')).toHaveText(/12m$/);

            await edit.click();
            await expect(servings).toHaveValue('5');
            await expect(cook).toHaveValue('12');
            await expect(protein).toHaveValue('20');
            await page.getByRole('button', { name: 'Cancel', exact: true }).click();
            await expect(formHeading).toBeHidden();

            const detail = await openDetail(page, title);
            await expect.poll(async () => {
                const [servings, cook] = await Promise.all([
                    detail.getByText(/^\d+ servings$/).allTextContents(),
                    detail.locator('dt:text-is("Cook") + dd').textContent(),
                ]);
                return { servings, cook };
            }, 'detail matches the saved form values').toEqual({ servings: ['5 servings'], cook: '12 min' });
            await expect(detail.getByText('Changed in the app. The card says 7 servings.', { exact: true })).toBeVisible();
            await expect(detail.getByText("Cook time changed in the app. The card says 55 min; the other times are the card's.", { exact: true })).toBeVisible();
            await expect(detail.getByRole('button', { name: 'Increase servings', exact: true })).toHaveCount(1);
            await expect(detail.getByRole('button', { name: 'Decrease servings', exact: true })).toHaveCount(1);
            const nutrition = detail.getByTestId('recipe-card-nutrition');
            await expect(nutrition.locator('dt:text-is("Protein") + dd')).toHaveText('20 g');
            const nutritionNote = "Changed in the app: Protein. The card says 16 g. The notes below are about the card's numbers.";
            const note = nutrition.locator('..').getByText(nutritionNote, { exact: true });
            await expect(note, 'saved protein edit shows a note explaining the original card number').toHaveCount(1);
            await expect(note).toBeVisible();
            await closeDetail(page).click();
            await expect(closeDetail(page)).toBeHidden();
        });
    }
});
