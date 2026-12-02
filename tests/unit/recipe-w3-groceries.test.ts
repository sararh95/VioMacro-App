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
    assert.deepEqual(groceries(scales, 3), {
        amounts: {
            [beans.item]: { quantity: 907, unit: 'g' },
            [barley.item]: { quantity: 47.5, unit: 'g' },
            'fixture added oats': { quantity: 2.5, unit: 'cups' },
        },
        skippedCount: 3,
    });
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
            amounts: unit === undefined ? {} : { [line.item]: { quantity: 8, unit } },
            skippedCount: unit === undefined ? 1 : 0,
        }, altUnit);
    }
});
