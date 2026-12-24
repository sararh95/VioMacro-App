import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { deleteApp, initializeApp } from 'firebase/app';
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from 'firebase/auth';
import { connectFirestoreEmulator, doc, getFirestore, setDoc } from 'firebase/firestore';
import { readEmulatorConfig } from '../../scripts/emulator-config.mjs';
import { qaSeedSettings } from '../../scripts/seed-qa-account.mjs';
import type { ImportCard } from '../../src/features/recipes/import/cardCheck';
import { assertNoUnexpectedAiCalls, installAiCallableGuard } from './helpers/mock-ai';

const fixtures = ['MOCK-A', 'MOCK-B', 'MOCK-C', 'MOCK-E', 'MOCK-F', 'MOCK-G'].map(id => {
    const path = fileURLToPath(new URL('../fixtures/recipe-cards/' + id + '.card.json', import.meta.url));
    return { path, card: JSON.parse(readFileSync(path, 'utf8')) as ImportCard };
});

async function importFixtures(page: Page, width: number) {
    const config = readEmulatorConfig();
    const id = randomUUID();
    const email = 'qa-recipe-w3-page-' + id + '@example.com';
    const password = '123456';
    const app = initializeApp(config.firebase, 'recipe-w3-page-' + id);
    try {
        const auth = getAuth(app);
        connectAuthEmulator(auth, 'http://' + config.host + ':' + config.ports.auth, { disableWarnings: true });
        const db = getFirestore(app);
        connectFirestoreEmulator(db, config.host, config.ports.firestore);
        const { user } = await createUserWithEmailAndPassword(auth, email, password);
        await setDoc(doc(db, 'users', user.uid), { settings: qaSeedSettings(null) });
    } finally {
        await deleteApp(app);
    }

    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    await page.goto('/auth');
    await page.getByPlaceholder('name@example.com').fill(email);
    await page.locator('input[type="password"]').fill(password);
    await page.getByRole('button', { name: /^Log In$/ }).last().click();
    await page.waitForURL('http://127.0.0.1:5173/');
    await page.goto('/recipes');

    await page.getByRole('button', { name: 'Import recipe files', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Import recipe files' });
    await dialog.getByLabel('Choose recipe files').setInputFiles(fixtures.map(({ path }) => path));
    await dialog.getByRole('button', { name: 'Import', exact: true }).click();
    await expect(dialog.getByText('6 of 6 saved', { exact: true })).toHaveText('6 of 6 saved');
    await expect(dialog.getByText('6 of 6 match their cards', { exact: true })).toHaveText('6 of 6 match their cards');
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
}

const portions = (detail: Locator, size: number) => detail.getByText(new RegExp('^' + size + ' servings$'));
const decrease = (detail: Locator) => detail.getByRole('button', { name: 'Decrease servings', exact: true });
const increase = (detail: Locator) => detail.getByRole('button', { name: 'Increase servings', exact: true });
const ingredientRows = (detail: Locator) => detail.locator('section')
    .filter({ has: detail.page().getByRole('heading', { name: 'Ingredients', exact: true }) }).locator('label');
const close = (scope: Page | Locator) => scope.getByRole('button', { name: 'Close recipe details', exact: true });

async function openDetail(page: Page, id: string) {
    const fixture = fixtures.find(({ card }) => card.id === id)!;
    await page.getByRole('heading', { name: fixture.card.title, exact: true }).click();
    await expect(close(page)).toHaveCount(1);
    return close(page).locator('..');
}

const expectedLines = [
    ['fresh green starbeans', 'about 2 7/8 lb. (1,296 g without shells) fresh green starbeans – shelled and rinsed before cooking'],
    ['pearl barley', 'about 3/8 cup (68 g) pearl barley – rinsed well in cold water'],
    ['cold-pressed walnut oil', '64 g (card: about 1/3 cup plus 1 Tbsp. for 7) cold-pressed walnut oil – whisked in slowly'],
    ['chopped meadow parsley', 'about 3/4 cup (32 g) chopped meadow parsley – lightly packed'],
    ['smoked sea salt', 'smoked sea salt – to taste at the table'],
];

async function assertIngredientAmounts(rows: Locator) {
    for (const [item, line] of expectedLines) {
        await expect(rows.filter({ hasText: item })).toHaveText(line);
    }
}

test.describe('recipe-w3-page', () => {
    test.beforeEach(async ({ page }) => {
        await installAiCallableGuard(page);
    });

    test.afterEach(({ page }) => {
        assertNoUnexpectedAiCalls(page);
    });

    for (const width of [1440, 390]) {
        test('B1 scales imported portions on the page and in guided cooking at ' + width + 'px', async ({ page }) => {
            await importFixtures(page, width);
            const detail = await openDetail(page, 'MOCK-A');
            await expect(portions(detail, 7)).toHaveText('7 servings');
            await expect(decrease(detail)).toHaveCount(1, { timeout: 5_000 });
            await decrease(detail).click();
            await decrease(detail).click();
            await expect(portions(detail, 5)).toHaveText('5 servings');
            await increase(detail).click();
            const selectedServings = detail.getByText(/^\d+ servings$/);
            await expect(selectedServings, 'Increase changes the selected size to six').toHaveText('6 servings');
            const starbeans = ingredientRows(detail).filter({ hasText: 'fresh green starbeans' });
            await expect(starbeans).toHaveText('about 3 3/8 lb. (1,555 g without shells) fresh green starbeans – shelled and rinsed before cooking');
            await decrease(detail).click();
            await expect(portions(detail, 5)).toHaveText('5 servings');
            await assertIngredientAmounts(ingredientRows(detail));

            const marker = 'This step is written for 7 portions';
            const firstStep = page.getByRole('heading', { name: 'Step 1', exact: true });
            await expect(detail.locator('.tick-box').filter({ has: firstStep }).getByText(marker, { exact: true })).toHaveCount(1);
            await detail.getByRole('button', { name: /Start Guided Cooking/ }).click();
            await expect(firstStep.locator('..').getByText(marker, { exact: true })).toHaveCount(1);
            await expect(page.getByText('Recipe Ingredients', { exact: true })).toHaveCount(1);
            await assertIngredientAmounts(page.getByRole('listitem'));
            const returnToRecipe = width === 390 ? 'close Exit' : 'Full Recipe';
            await page.getByRole('button', { name: returnToRecipe, exact: true }).click();
            await expect(close(page)).toHaveCount(1);
            await expect(selectedServings, 'Returning from Guided Cooking keeps five servings').toHaveText('5 servings');
            await expect(detail.getByText(/meals of this recipe are planned/)).toHaveCount(0);
            await assertIngredientAmounts(ingredientRows(detail));
            await close(page).click();

            const reopened = await openDetail(page, 'MOCK-A');
            await expect(portions(reopened, 7)).toHaveText('7 servings');
            await close(reopened).click();

            for (const [id, size] of [['MOCK-E', 4], ['MOCK-B', 40]] as const) {
                const fixed = await openDetail(page, id);
                await expect(portions(fixed, size)).toHaveText(size + ' servings');
                await expect(decrease(fixed)).toHaveCount(0);
                await expect(increase(fixed)).toHaveCount(0);
                await close(fixed).click();
            }

            const notes = await openDetail(page, 'MOCK-G');
            const noteMarker = 'This note is written for 7 portions';
            const plumLabel = ingredientRows(notes).filter({ hasText: 'sliced amber plums' });
            await expect(portions(notes, 7)).toHaveText('7 servings');
            await expect(plumLabel.getByText(noteMarker, { exact: true })).toHaveCount(0);
            await decrease(notes).click();
            await decrease(notes).click();
            await expect(plumLabel.getByText(noteMarker, { exact: true })).toHaveText(noteMarker);
            await notes.getByRole('button', { name: /Start Guided Cooking/ }).click();
            const guidedPlums = page.getByRole('listitem').filter({ hasText: 'sliced amber plums' });
            await expect(guidedPlums.getByText(noteMarker, { exact: true })).toHaveText(noteMarker);
            await page.getByRole('button', { name: returnToRecipe, exact: true }).click();
            await close(page).click();
        });
    }

    test('B2 keeps three portions inside the 390px viewport', async ({ page }) => {
        await importFixtures(page, 390);
        const detail = await openDetail(page, 'MOCK-A');
        await expect(decrease(detail)).toHaveCount(1, { timeout: 5_000 });
        for (let size = 7; size > 3; size--) {
            await decrease(detail).click();
        }
        await expect(portions(detail, 3)).toHaveText('3 servings');
        await expect.poll(() => detail.evaluate(element => (
            element.scrollWidth <= element.clientWidth
            && document.documentElement.scrollWidth <= document.documentElement.clientWidth
        )), { message: 'the three-portion page must fit the 390px viewport' }).toBe(true);
    });
});
