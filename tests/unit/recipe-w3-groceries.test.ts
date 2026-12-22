import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { extname } from 'node:path';
import { test } from 'node:test';
import { aggregateIngredients } from '../../src/shared/ingredients.ts';
import type { ImportCard } from '../../src/features/recipes/import/cardCheck.ts';
import type { Recipe } from '../../src/features/recipes/recipeService.ts';

const sourceRoot = new URL('../../src/', import.meta.url).href;
const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
        // Vite resolves extensionless relative imports. Use TypeScript sources in Node too.
        const sourceImport = context.parentURL?.startsWith(sourceRoot) && specifier.startsWith('.') && !extname(specifier);
        return nextResolve(sourceImport ? specifier + '.ts' : specifier, context);
    },
});
const { cardGroceryEntries } = await import('../../src/features/groceries/card-groceries.ts').finally(() => hook.deregister());

function readRecipe(id: string) {
    const path = new URL(`../fixtures/recipe-cards/${id}.card.json`, import.meta.url);
    const card = JSON.parse(readFileSync(path, 'utf8')) as ImportCard & Required<Pick<ImportCard, 'ingredients'>>;
    const { calories, protein, carbs, fat } = card.nutritionPerServing;
    return {
        card, title: card.title, mealType: card.mealType, tags: card.tags, servings: card.servings,
        ingredients: card.ingredients, cookTime: card.times.cookMinutes, calories, protein, carbs, fat,
        folders: [], imageUrl: '',
    } satisfies Recipe;
}

function groceries(recipe: Recipe, meals: number) {
    const { entries, skippedCount } = cardGroceryEntries(recipe, meals);
    const { items, skippedCount: skippedByAggregate } = aggregateIngredients(entries);
    assert.equal(skippedByAggregate, 0);
    return {
        amounts: Object.fromEntries(items.map(({ name, quantity, unit }) => [name, { quantity, unit }])),
        skippedCount,
    };
}

test('U1 card groceries use saved yield, whole batches, line marks and paired grams', () => {
    const original = readRecipe('MOCK-A');
    const [beans, barley, salt, oil] = original.ingredients;
    const beansWithGrams = { ...beans, quantity: 'about 4', altUnit: 'G. without shells' };
    const scales = {
        ...original,
        servings: 6,
        card: { ...original.card, ingredients: [beansWithGrams, ...original.card.ingredients.slice(1)] },
        ingredients: [
            beansWithGrams,
            { ...barley, note: 'Edited preparation note' },
            { ...barley, note: 'Another saved copy' },
            salt,
            { ...oil, quantity: 'about 1/4' },
            { item: 'fixture added oats', quantity: '5', unit: 'cups' },
        ],
    };
    const snapshot = structuredClone(scales);
    // One card line backs one saved line. The second barley and the changed oil are bought as written.
    const { entries, skippedCount } = cardGroceryEntries(scales, 3);
    assert.deepEqual(aggregateIngredients(entries).items.map(({ name, quantity, unit }) => [name, quantity, unit]), [
        [beans.item, 907, 'g'], [barley.item, 47.5, 'g'], [barley.item, 0.25, 'cups'],
        [oil.item, 0.125, 'tbsp'], ['fixture added oats', 2.5, 'cups'],
    ]);
    assert.equal(skippedCount, 1, 'only the salt with no amount is skipped');
    assert.deepEqual(scales, snapshot);

    const fixed = readRecipe('MOCK-E');
    for (const batchKind of ['fixed', 'base'] as const) {
        assert.deepEqual(groceries({ ...fixed, card: { ...fixed.card, batchKind } }, 6), {
            amounts: {
                'frosted pears': { quantity: 4, unit: 'cups' },
                'crisp rice': { quantity: 6, unit: 'tbsp' },
            },
            skippedCount: 0,
        });
    }

    for (const [altUnit, unit] of [['kg.', 'kg'], ['mL chilled', 'ml'], ['L.', 'l'], ['OZ', 'oz'], ['lb', 'lbs'],
        ['lbs', undefined], ['g..', undefined], ['cup', undefined]]) {
        const line = { ...beansWithGrams, altQuantity: '8', altUnit };
        const recipe = { ...original, card: { ...original.card, ingredients: [line] }, ingredients: [line] };
        assert.deepEqual(groceries(recipe, 7), {
            amounts: { [line.item]: unit === undefined ? { quantity: 4, unit: 'lbs' } : { quantity: 8, unit } },
            skippedCount: 0,
        }, altUnit);
    }
});

test('U1 compound card units use grams or count the ingredient as skipped', () => {
    const recipe = readRecipe('MOCK-C');
    const [berries, drink] = recipe.ingredients;
    const ingredients = [
        { ...berries, quantity: '1', unit: 'cup plus 2 tsp.', altQuantity: '124', altUnit: 'g' },
        { ...drink, quantity: '1', unit: 'cup + tsp.', altQuantity: '', altUnit: '' },
    ];
    assert.deepEqual(groceries({ ...recipe, card: { ...recipe.card, ingredients }, ingredients }, 2), {
        amounts: { [berries.item]: { quantity: 62, unit: 'g' } },
        skippedCount: 1,
    });
});

test('U1 card units too long to store use grams or count the ingredient as skipped', () => {
    const recipe = readRecipe('MOCK-C');
    const [berries, drink] = recipe.ingredients;
    const unit = 'measuring vessel kept exclusively beside the mixing bowl';
    const ingredients = [
        { ...berries, quantity: '1', unit, altQuantity: '124', altUnit: 'g' },
        { ...drink, quantity: '1', unit, altQuantity: '', altUnit: '' },
    ];
    const result = cardGroceryEntries({ ...recipe, card: { ...recipe.card, ingredients }, ingredients }, 2);
    const aggregated = aggregateIngredients(result.entries);
    assert.deepEqual({
        amounts: aggregated.items.map(({ name, quantity, unit: savedUnit }) => ({ name, quantity, unit: savedUnit })),
        skippedCount: result.skippedCount + aggregated.skippedCount,
    }, {
        amounts: [{ name: berries.item, quantity: 62, unit: 'g' }],
        skippedCount: 1,
    });
});

test('U1 a missing saved group matches an empty card group for grams', () => {
    const recipe = readRecipe('MOCK-A');
    const barley = recipe.ingredients[1];
    const { item, quantity, unit, altQuantity, altUnit } = barley;
    assert.deepEqual(groceries({
        ...recipe,
        card: { ...recipe.card, ingredients: [{ ...barley, group: '' }] },
        ingredients: [{ item, quantity, unit, altQuantity, altUnit }],
    }, 7), {
        amounts: { [item]: { quantity: 95, unit: 'g' } },
        skippedCount: 0,
    });
});

test('U1 paired card marks supply saved lines with missing portion and none marks', () => {
    const recipe = readRecipe('MOCK-C');
    const [yogurt, cardamom] = recipe.ingredients.filter(line => line.scale === 'portion' || line.scale === 'none');
    const ingredients = [yogurt, cardamom].map(({ item, quantity, unit, group, altQuantity, altUnit, note }) => ({
        item, quantity, unit, group, altQuantity, altUnit, note,
    }));
    assert.deepEqual(groceries({ ...recipe, ingredients }, 3), {
        amounts: { [yogurt.item]: { quantity: 6, unit: 'tbsp' } },
        skippedCount: 0,
    });
});

test('U1 five meals of a four-serving fixed card still buy two whole batches', () => {
    assert.deepEqual(groceries(readRecipe('MOCK-E'), 5), {
        amounts: {
            'frosted pears': { quantity: 4, unit: 'cups' },
            'crisp rice': { quantity: 5, unit: 'tbsp' },
        },
        skippedCount: 0,
    });
});

test('U1 qualitative card amounts stay on the list and word-only compounds use grams', () => {
    const recipe = readRecipe('MOCK-A');
    const ingredients = [
        { item: 'sea salt', quantity: 'to taste', unit: '' },
        { item: 'smoked salt', quantity: '', unit: 'to taste' },
        { item: 'black pepper', quantity: '', unit: 'Pinch' },
        { item: 'walnut oil', quantity: '1', unit: 'cup less a spoonful', altQuantity: '124', altUnit: 'g' },
    ];
    assert.deepEqual(groceries({ ...recipe, servings: 4, card: { ...recipe.card, ingredients }, ingredients }, 2), {
        amounts: {
            'sea salt': { quantity: 1, unit: 'to taste' },
            'smoked salt': { quantity: 1, unit: 'to taste' },
            'black pepper': { quantity: 1, unit: 'pinch' },
            'walnut oil': { quantity: 62, unit: 'g' },
        },
        skippedCount: 0,
    });
});

test('U2 card groceries omit only plain water and do not count it as skipped', () => {
    const recipe = readRecipe('MOCK-A');
    const ingredients = [
        ...['water', 'Cold water', 'water, for rinsing', 'fresh hot water, for loosening',
            'coconut water', 'sparkling water', 'spring water', 'water chestnuts']
            .map(item => ({ item, quantity: '7', unit: 'cups' })),
        { item: 'kosher salt, for the simmering water', quantity: '', unit: '', altQuantity: '18', altUnit: 'g' },
    ];
    assert.deepEqual(groceries({ ...recipe, card: { ...recipe.card, ingredients }, ingredients }, 7), {
        amounts: {
            'coconut water': { quantity: 7, unit: 'cups' },
            'sparkling water': { quantity: 7, unit: 'cups' },
            'spring water': { quantity: 7, unit: 'cups' },
            'water chestnuts': { quantity: 7, unit: 'cups' },
            'kosher salt, for the simmering water': { quantity: 18, unit: 'g' },
        },
        skippedCount: 0,
    });
});
