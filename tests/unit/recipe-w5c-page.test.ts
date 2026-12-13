import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { serverTimestamp } from 'firebase/firestore';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { plannedMealCount } from '../../src/features/meal-planning/lib/cook-day.ts';
import type { MealPlan } from '../../src/features/meal-planning/planService.ts';
import type { ImportCard } from '../../src/features/recipes/import/cardCheck.ts';
import { compareRecipeCard } from '../../src/features/recipes/import/cardComparer.ts';
import { mapRecipeCard } from '../../src/features/recipes/import/cardMapper.ts';
import type { Ingredient, Recipe } from '../../src/features/recipes/recipeService.ts';
import { addDays, formatDateKey, getStartOfWeek, toLocalDateKey } from '../../src/shared/date-utils.ts';

const require = createRequire(import.meta.url);
function sourceModule(path: string): string {
    const absolute = resolve(path);
    const code = ts.transpileModule(readFileSync(absolute, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
    }).outputText.replace(/from\s+(['"])([^'"]+)\1/g, (_all, _quote, specifier: string) => {
        if (!specifier.startsWith('.')) return 'from ' + JSON.stringify(pathToFileURL(require.resolve(specifier)).href);
        const target = resolve(dirname(absolute), specifier);
        const file = ['', '.ts', '.tsx'].map(ext => target + ext).find(existsSync);
        assert.ok(file, 'missing source import ' + target);
        return 'from ' + JSON.stringify(sourceModule(file));
    });
    return 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
}

const { default: Detail } = await import(sourceModule('src/features/recipes/components/RecipeDetail.tsx'));
const { default: Guided } = await import(sourceModule('src/features/recipes/components/GuidedCooking.tsx'));

function fixture(id: string): ImportCard {
    return JSON.parse(readFileSync(new URL(`../fixtures/recipe-cards/${id}.card.json`, import.meta.url), 'utf8'));
}

function recipeFromCard(card: ImportCard): Recipe {
    const { title, description, mealType, tags, servings, ingredients, instructions } = card;
    const { calories, protein, carbs, fat } = card.nutritionPerServing;
    return {
        card, title, description, mealType, tags, servings, ingredients, instructions,
        cookTime: card.times.cookMinutes, calories, protein, carbs, fat,
        id: 'card-' + card.id,
        source: 'imported',
        imageUrl: '',
        folders: [],
    };
}

const fixed = fixture('MOCK-E');
const scalable = fixture('MOCK-A');

function detail(recipe: Recipe, plannedMeals?: number, plannedWeekStart?: string) {
    return renderToStaticMarkup(createElement(Detail, { recipe, plannedMeals, plannedWeekStart, onClose() {}, onStartCooking() {} }));
}

function guided(recipe: Recipe, plannedMeals?: number, plannedWeekStart?: string) {
    return renderToStaticMarkup(createElement(Guided, { recipe, plannedMeals, plannedWeekStart, onExit() {} }));
}

test('W5c-A U1 places ingredient blocks by first appearance in both views', () => {
    const line = (item: string, group?: string): Ingredient => ({ item, group, quantity: '1', unit: 'tsp.' });
    const cases = [
        {
            ingredients: [line('base oats', 'Base'), line('base flakes', 'Base'), line('top crumbs', 'Top'), line('finishing spice')],
            expected: ['Base', 'base oats', 'base flakes', 'Top', 'top crumbs', 'finishing spice'],
        },
        {
            ingredients: [line('base oats', 'Base'), line('top crumbs', 'Top'), line('base flakes', 'Base')],
            expected: ['Base', 'base oats', 'base flakes', 'Top', 'top crumbs'],
        },
        {
            ingredients: [line('base oats', 'Base'), line('finishing spice'), line('top crumbs', 'Top'), line('finishing herbs')],
            expected: ['Base', 'base oats', 'finishing spice', 'finishing herbs', 'Top', 'top crumbs'],
        },
    ];
    const tokens = /(?<=>)(Base|Top)(?=<\/h4>)|base oats|base flakes|top crumbs|finishing spice|finishing herbs/g;
    const results = cases.map(({ ingredients }) => {
        const recipe = recipeFromCard({ ...scalable, ingredients });
        return { detail: detail(recipe).match(tokens), guided: guided(recipe).match(tokens) };
    });
    assert.deepEqual(results, cases.map(({ expected }) => ({ detail: expected, guided: expected })), 'Both views place each group at its first appearance');
});

test('W5c-A U2 counts only days with meal arrays and renders a recipe detail', () => {
    const recipe = recipeFromCard(fixed);
    const meal = { recipeId: recipe.id };
    const saved = { days: [{ meals: [meal, meal] }, {}, { meals: null }, { meals: {} }] } as unknown as MealPlan;
    let count: number | undefined;
    let html = '';
    assert.doesNotThrow(() => {
        if (recipe.id) count = plannedMealCount(saved, recipe.id);
        html = detail(recipe, count);
    }, 'Missing or non-array meals must not prevent Recipe Library from opening detail');
    assert.equal(count, 2);
    assert.match(html, /aria-label="Close recipe details"/);
});

test('W5c-A U3 preserves saved micronutrients without preview or read-back differences', () => {
    const now = serverTimestamp();
    const previous = { ...mapRecipeCard(fixed, now), micronutrients: { iron: 3 } };
    const mapped = mapRecipeCard(fixed, now, previous);
    const previewFields = [...new Set(compareRecipeCard(fixed, previous).map(path => path.split(/[.[]/, 1)[0]))];
    assert.deepEqual({
        micronutrients: Reflect.get(mapped, 'micronutrients'),
        previewFields,
        readBackFields: compareRecipeCard(fixed, mapped),
    }, {
        micronutrients: { iron: 3 },
        previewFields: [],
        readBackFields: [],
    }, 'An app-entered iron value survives re-import without a card difference');
});

test('W5c-A U4 shows No cooking only for zero cook time', () => {
    const positive = { ...fixed, times: { ...fixed.times, cookMinutes: 25 } };
    const durations = /<dd>(No cooking|\d+ min)<\/dd>/g;
    const cookText = (card: ImportCard) => Array.from(detail(recipeFromCard(card)).matchAll(durations), ([, value]) => value);
    assert.deepEqual(cookText(positive), ['25 min']);
    assert.deepEqual(cookText(fixed), ['No cooking'], 'Zero cook time should read No cooking');
});

const plannedLine = /\d+ meals of this recipe are planned [^<]+/g;
const nextWeekStart = toLocalDateKey(addDays(getStartOfWeek(), 7));
const nextWeekLabel = formatDateKey(nextWeekStart, { month: 'short', day: 'numeric' }, 'en-US');

test('W5c-A U5 names the displayed week in fixed and scaling recipe notices', () => {
    const recipe = recipeFromCard(fixed);
    const batchLine = '6 meals of this recipe are planned this week. It makes 4 servings: make it 2 times.';
    assert.deepEqual(detail(recipe, 6).match(plannedLine), [batchLine]);
    assert.deepEqual(detail(recipe, 6, toLocalDateKey(getStartOfWeek())).match(plannedLine), [batchLine]);
    assert.deepEqual([
        detail(recipe, 6, nextWeekStart).match(plannedLine),
        guided(recipe, 6, nextWeekStart).match(plannedLine),
        detail(recipeFromCard(scalable), 9, nextWeekStart).match(plannedLine),
    ], [
        [batchLine.replace('this week', 'for the week of ' + nextWeekLabel)],
        [batchLine.replace('this week', 'for the week of ' + nextWeekLabel)],
        [`9 meals of this recipe are planned for the week of ${nextWeekLabel}. The page shows 7 portions at most.`],
    ], 'Recipe detail and guided cooking must name the planner week');
});

test('W5c-A U6 guided cooking announces the cap only when over seven planned meals', () => {
    const recipe = recipeFromCard(scalable);
    assert.equal(guided(recipe, 7).match(plannedLine), null);
    assert.deepEqual([
        guided(recipe, 9).match(plannedLine),
        guided(recipe, 9, nextWeekStart).match(plannedLine),
    ], [
        ['9 meals of this recipe are planned this week. Guided cooking shows 7 portions at most.'],
        [`9 meals of this recipe are planned for the week of ${nextWeekLabel}. Guided cooking shows 7 portions at most.`],
    ], 'Guided cooking must explain when the planned count exceeds seven portions');
});

test('W5c-A U7 guided cooking shows the recipe storage lines in order on the last step', () => {
    const storage = ['Chill the test jars with lids on.', 'Warm the flakes separately before serving.'];
    const last = { step: 'Serve the test flakes.' };
    const notes = { ...scalable.notes, storage };
    const firstStep = recipeFromCard({ ...scalable, notes, instructions: [{ step: 'Prepare the test flakes.' }, last] });
    const finalStep = recipeFromCard({ ...scalable, notes, instructions: [last] });
    const storageText = /Storing and reheating|Chill the test jars with lids on\.|Warm the flakes separately before serving\./g;
    assert.match(guided(firstStep), /Next Step/);
    assert.equal(guided(firstStep).match(storageText), null);
    assert.match(guided(finalStep), /Finish/);
    assert.deepEqual(detail(finalStep).match(storageText), ['Storing and reheating', ...storage]);
    assert.deepEqual(guided(finalStep).match(storageText), ['Storing and reheating', ...storage], 'The final cooking step must show the storage heading and lines');
});

test('W5c-A U8 labels numbered storage notes with the card size in guided cooking', () => {
    const storage = ['Cool 2 jars before storing.', 'Warm the last jar before serving.'];
    const step = { step: 'Serve the test flakes.' };
    const card = { ...scalable, notes: { ...scalable.notes, storage }, instructions: [step] };
    const recipe = recipeFromCard(card);
    const render = (saved: Recipe, servings: number) =>
        renderToStaticMarkup(createElement(Guided, { recipe: saved, servings, onExit() {} }));
    const label = /These notes are written for \d+ portions\./;

    assert.doesNotMatch(render(recipe, card.servings), label);
    assert.doesNotMatch(render({ ...recipe, servings: 5 }, card.servings), label);
    assert.doesNotMatch(render(recipeFromCard({ ...card, notes: { storage: [storage[1]] } }), 1), label);
    assert.doesNotMatch(render(recipeFromCard({ ...card, instructions: [step, step] }), 1), label);

    const offSize = render(recipe, 1);
    const storageText = /Storing and reheating|These notes are written for \d+ portions\.|Cool 2 jars before storing\.|Warm the last jar before serving\./g;
    assert.deepEqual(offSize.match(storageText), [
        'Storing and reheating',
        `These notes are written for ${card.servings} portions.`,
        ...storage,
    ], 'Numbered storage notes should name the card portions directly below their heading');
});

test('W5c-A U10 uses singular serving in the card summary and batch notice', () => {
    const html = detail(recipeFromCard({ ...fixed, servings: 1 }), 3);
    assert.deepEqual(html.match(/>1 servings?<\/span>|It makes 1 servings?: make it 3 times\./g), [
        '>1 serving</span>',
        'It makes 1 serving: make it 3 times.',
    ], 'Both serving labels should use the singular for one');
});
