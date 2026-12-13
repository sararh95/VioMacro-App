import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { extname } from 'node:path';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import ts from 'typescript';
import { aggregateIngredients, formatGroceryAmount, guessAisle } from '../../src/shared/ingredients.ts';
import type { GroceryItem } from '../../src/features/groceries/shoppingService.ts';
import type { MealPlan } from '../../src/features/meal-planning/planService.ts';
import type { Ingredient, Recipe } from '../../src/features/recipes/recipeService.ts';

const sourceRoot = new URL('../../src/', import.meta.url).href;
const shoppingListUrl = new URL('features/groceries/ShoppingList.tsx', sourceRoot).href;
const generatorUrl = new URL('features/groceries/shopping-generator.ts', sourceRoot).href;
const fixtureModule = 'data:text/javascript,' + encodeURIComponent(`
    export const state = { recipes: [], items: [] };
    export const getRecipe = async (_user, id) => state.recipes.find(recipe => recipe.id === id) ?? null;
    export const replaceGeneratedGroceryItems = async (_user, items) => { state.items = items; };
    export const useAuth = () => ({ user: { uid: 'synthetic-user' } });
    export const useAppStore = () => ({ groceryItems: state.items, loading: {} });
`);
const fixtureImports = new Set(['../recipes/recipeService', './shoppingService',
    '../../app/providers/auth-context', '../../app/providers/store']);
const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
        if (!context.parentURL?.startsWith(sourceRoot) || !specifier.startsWith('.')) return nextResolve(specifier, context);
        if (fixtureImports.has(specifier)) return nextResolve(fixtureModule, context);
        return nextResolve(extname(specifier) ? specifier : specifier + '.ts', context);
    },
    load(url, context, nextLoad) {
        if (url !== shoppingListUrl && url !== generatorUrl) return nextLoad(url, context);
        // Compile app entry points as the recipe views do, so type-only services are erased.
        return { format: 'module', shortCircuit: true, source: ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
            compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
            fileName: new URL(url).pathname,
        }).outputText };
    },
});
const { state }: { state: { recipes: Recipe[]; items: GroceryItem[] } } = await import(fixtureModule);
const { cardGroceryEntries } = await import('../../src/features/groceries/card-groceries.ts');
const { generateGroceryList } = await import('../../src/features/groceries/shopping-generator.ts');
const { formatCardIngredientLine } = await import('../../src/features/recipes/card-view/portions.ts');
const { default: ShoppingList } = await import(shoppingListUrl);
test.after(() => hook.deregister());

function line(item: string, quantity: string, unit: string, altQuantity?: string, altUnit = 'g'): Ingredient {
    return { item, quantity, unit, ...(altQuantity ? { altQuantity, altUnit } : {}) };
}

function cardRecipe(id: string, servings: number, ingredients: Ingredient[], batchKind?: 'fixed'): Recipe {
    return {
        id, title: 'Grocery fixture', mealType: 'dinner', tags: [], folders: [], imageUrl: '', cookTime: 0,
        calories: 0, protein: 0, carbs: 0, fat: 0, servings, ingredients,
        card: { id, title: 'Grocery fixture', servings, ingredients, batchKind },
    };
}

function groceryText(recipe: Recipe, meals: number) {
    const { entries, skippedCount } = cardGroceryEntries(recipe, meals);
    const result = aggregateIngredients(entries);
    return {
        lines: result.items.map(item => `${formatGroceryAmount(item.quantity, item.unit)} ${item.name}`),
        skippedCount: skippedCount + result.skippedCount,
    };
}

test('W5c-B U1 renamed card ingredients keep their grams', () => {
    const salt = line('kosher salt', '1 Tbsp. plus 1 tsp.', '', '18');
    const recipe = cardRecipe('salt', 4, [salt], 'fixed');
    const renamed = { ...salt, item: 'coarse kosher salt' };
    assert.deepEqual(groceryText({ ...recipe, ingredients: [renamed] }, 4), {
        lines: ['18 g coarse kosher salt'], skippedCount: 0,
    });
    assert.deepEqual(groceryText({ ...recipe, ingredients: [{ ...renamed, quantity: '2 Tbsp. plus 1 tsp.' }] }, 4), {
        lines: [], skippedCount: 1,
    });
    assert.deepEqual(groceryText({ ...recipe, ingredients: [renamed, salt] }, 4), {
        lines: ['18 g kosher salt'], skippedCount: 1,
    });

    const readable = line('kosher salt', '1', 'tbsp', '18');
    const readableRecipe = cardRecipe('spoon-salt', 4, [readable], 'fixed');
    const edited = { ...readableRecipe, ingredients: [{ ...readable, item: 'coarse kosher salt' }] };
    assert.deepEqual(groceryText(edited, 4), { lines: ['1 tbsp coarse kosher salt'], skippedCount: 0 });
    assert.equal(cardGroceryEntries(edited, 4).entries[0].alternate, undefined);
});

test('W5c-B U2 scaled groceries remove the original piece-count bracket', () => {
    const recipe = cardRecipe('drumsticks', 7, [
        line('chicken drumsticks (about 15 to 17 pieces)', 'about 4 lb. 3', 'oz.', '1,905'),
        line('whipping cream (35% milkfat)', '70', 'g'),
        line('fixture pastry (20 cm)', '70', 'g'),
    ]);
    const { entries } = cardGroceryEntries(recipe, 1);
    assert.equal(aggregateIngredients(entries).items[0]?.name, 'chicken drumsticks');
    assert.deepEqual(groceryText(recipe, 1), {
        lines: ['272 g chicken drumsticks', '10 g whipping cream (35% milkfat)', '10 g fixture pastry (20 cm)'],
        skippedCount: 0,
    });
    assert.match(groceryText(recipe, 7).lines[0], /chicken drumsticks \(about 15 to 17 pieces\)$/);
    assert.match(groceryText(recipe, 7).lines[1], /whipping cream \(35% milkfat\)$/);
});

test('W5c-B U3 grocery metric amounts use decimal notation', () => {
    assert.deepEqual([
        formatGroceryAmount(272.142857, 'g'), formatGroceryAmount(8.5, 'g'), formatGroceryAmount(0.5, 'g'),
        formatGroceryAmount(1.25, 'kg'), formatGroceryAmount(8.5, 'ml'), formatGroceryAmount(1.5, 'l'),
    ], ['272 g', '8.5 g', '0.5 g', '1.25 kg', '8.5 ml', '1.5 l']);
});

test('W5c-B U4 kitchen unit words agree with the displayed amount', () => {
    const cup = line('fixture flour', '1 3/4', 'cups', '420');
    const scaled = (ingredient: Ingredient, factor: number) => formatCardIngredientLine(ingredient, ingredient, factor, 7, 7);
    assert.deepEqual([
        scaled(cup, 4 / 7), scaled(line('garlic', '2', 'cloves'), 0.5), scaled(line('bread', '1', 'slice'), 0.75),
        scaled(line('salt', '1', 'small pinch'), 2), scaled(line('syrup', '1', 'Tbsp.'), 2), scaled(cup, 1),
        formatGroceryAmount(2, 'small pinch'), formatGroceryAmount(1, 'cups'),
        formatGroceryAmount(1, 'loosely filled cups'), formatGroceryAmount(1, 'special pieces'),
        formatGroceryAmount(2, 'leaf'), formatGroceryAmount(1, '(14 oz) CANS'),
        formatGroceryAmount(1, 'tsp. lightly packed'),
    ], [
        '1 cup (240 g) fixture flour', '1 clove garlic', '3/4 slice bread', '2 small pinches salt', '2 Tbsp. syrup',
        '1 3/4 cups (420 g) fixture flour', '2 small pinches', '1 cup', '1 loosely filled cup', '1 special pieces',
        '2 leaves', '1 (14 oz) CAN', '1 tsp. lightly packed',
    ]);
});

test('W5c-B U5 size-only units make the food noun agree', () => {
    state.items = [{ id: 'yolk', name: 'egg yolk', quantity: 2, unit: 'large', aisle: 'Proteins', isChecked: false }];
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(ShoppingList)));
    const heading = html.match(/<h4[^>]*>([^<]+)<\/h4>/)?.[1];
    const eggs = line('eggs', '2', 'large');
    const squash = line('squash', '1', 'large');
    assert.deepEqual([
        heading, formatCardIngredientLine(eggs, eggs, 0.5, 4),
        formatCardIngredientLine(squash, squash, 2, 4), state.items[0].name,
    ], ['egg yolks', '1 large egg', '2 large squash', 'egg yolk']);
});

test('W5c-B U6 pantry words take precedence over produce and proteins', () => {
    const pantry = ['garlic powder', 'avocado oil', 'apple cider vinegar', 'tomato paste', 'monk fruit sweetener',
        'chicken broth', 'vanilla extract'];
    assert.deepEqual(pantry.map(guessAisle), pantry.map(() => 'Pantry'));
    assert.deepEqual(['garlic', 'avocado', 'chicken thighs', 'whole milk'].map(guessAisle),
        ['Produce', 'Produce', 'Proteins', 'Dairy']);
});

test('W5c-B U7 groceries combine card units when they share a metric unit', async () => {
    const spoonMilk = cardRecipe('spoons', 2, [line('whole milk', '12', 'Tbsp.', '180')]);
    const gramMilk = cardRecipe('grams', 2, [line('whole milk', '600', 'g')]);
    const plan: MealPlan = {
        weekStart: '2026-12-07', weekEnd: '2026-12-13', goal: 'Grocery fixture',
        days: [{ date: '2026-12-07', dayName: 'Monday', totalCalories: 0,
            meals: [spoonMilk, gramMilk].map(recipe => ({
                id: recipe.id!, recipeId: recipe.id, name: recipe.title, type: recipe.mealType,
                calories: 0, protein: 0, carbs: 0, fat: 0,
            })),
        }],
    };
    state.recipes = [spoonMilk, gramMilk];
    const savedLines = () => state.items.map(item => `${formatGroceryAmount(item.quantity, item.unit)} ${item.name}`);
    await generateGroceryList('synthetic-user', plan);
    assert.deepEqual(savedLines(), ['390 g whole milk']);

    state.recipes = [cardRecipe('spoons', 2, [line('whole milk', '12', 'Tbsp.')]), gramMilk];
    await generateGroceryList('synthetic-user', plan);
    assert.deepEqual(savedLines(), ['6 tbsp whole milk', '300 g whole milk']);
});

test('W5c-B U8 fixed groceries fall back to the card servings', () => {
    const recipe = cardRecipe('fixed', 4, [line('fixture rice', '100', 'g')], 'fixed');
    Reflect.deleteProperty(recipe, 'servings');
    assert.equal(cardGroceryEntries(recipe, 6).entries[0]?.factor, 2);
});
