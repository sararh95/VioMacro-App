import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { extname } from 'node:path';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import ts from 'typescript';
import { aggregateIngredients, formatGroceryAmount, formatSizedIngredientName, guessAisle } from '../../src/shared/ingredients.ts';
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
const { formatCardIngredientLine: cardIngredientParts } = await import('../../src/features/recipes/card-view/portions.ts');
const formatCardIngredientLine = (...line: Parameters<typeof cardIngredientParts>) => cardIngredientParts(...line).filter(Boolean).join(' ');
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
        lines: ['2 1/3 tbsp coarse kosher salt'], skippedCount: 0,
    });
    assert.deepEqual(groceryText({ ...recipe, ingredients: [renamed, salt] }, 4), {
        lines: ['1 1/3 tbsp coarse kosher salt', '18 g kosher salt'], skippedCount: 0,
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
    assert.equal(groceryText(recipe, 7).lines[0], '1905 g chicken drumsticks');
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

test('W5c-B U9 grocery kitchen amounts round up to fractions', () => {
    assert.deepEqual([
        formatGroceryAmount(0.16, 'tsp'), formatGroceryAmount(0.07, 'cup'), formatGroceryAmount(0.29, 'tsp'),
        formatGroceryAmount(1.14, 'tsp'), formatGroceryAmount(2.48, 'cups'), formatGroceryAmount(2.5, 'cups'),
        formatGroceryAmount(0.5, 'cups'), formatGroceryAmount(0.99, 'cups'),
        formatGroceryAmount(10 / 3, 'tsp'), formatGroceryAmount(Number.MIN_VALUE, 'tsp'),
    ], ['1/4 tsp', '1/8 cup', '1/3 tsp', '1 1/4 tsp', '2 1/2 cups', '2 1/2 cups', '1/2 cup', '1 cup', '3 1/3 tsp', '1/8 tsp']);
});

test('W5c-B U10 grocery aisles distinguish fresh herbs, pantry goods, produce and dairy', () => {
    assert.equal(guessAisle('fresh thyme sauce'), 'Produce', 'Fresh herbs take precedence over sauce');
    const aisles = {
        Produce: [
            'fresh thyme', 'fresh oregano', 'fresh rosemary', 'fresh basil', 'fresh parsley', 'fresh cilantro',
            'fresh mint', 'fresh dill', 'fresh sage', 'fresh chives', 'fresh ginger', 'garlic', 'celery', 'mushrooms',
            'romaine', 'kiwi', 'scallions', 'raw pineapple chunks', 'cucumbers', 'zucchini', 'cabbage', 'broccoli',
            'cauliflower', 'kale', 'mango', 'peaches', 'pears', 'grapes', 'ginger',
        ],
        Pantry: [
            'garlic powder', 'avocado oil', 'apple cider vinegar', 'tomato paste', 'monk fruit sweetener',
            'unsalted chicken broth', 'vegetable stock', 'vanilla extract', 'soy sauce', 'fine salt', 'potato starch',
            'cornstarch', 'unflavored powdered gelatin', 'mild Dijon mustard', 'Maria cookies', 'crackers', 'pure allulose',
            'food-grade sodium citrate', 'ground cumin', 'coriander', 'turmeric', 'sweet paprika', 'achiote', 'cinnamon',
            'nutmeg', 'cardamom', 'cayenne', 'allspice', 'dried thyme leaves', 'dried bay, whole', 'dried oregano leaves',
            'ground ginger',
        ],
        Proteins: ['ground beef', 'ground turkey', 'chicken thighs'],
        Dairy: ['salted butter', 'whole milk', 'Parmesan', 'cotija', 'low-moisture mozzarella', 'ghee',
            'feta', 'ricotta', 'cheddar', 'kefir'],
    };
    const expected = Object.entries(aisles).flatMap(([aisle, names]) => names.map(name => [name, aisle]));
    assert.deepEqual(expected.map(([name]) => [name, guessAisle(name)]), expected);
});

function plannedRecipes(...recipes: Recipe[]): MealPlan {
    const date = '2026-12-07';
    return {
        weekStart: date, weekEnd: '2026-12-13', goal: 'Grocery fixture',
        days: [{ date, dayName: 'Monday', totalCalories: 0, meals: recipes.map(recipe => ({
            id: recipe.id!, recipeId: recipe.id, name: recipe.title, type: recipe.mealType,
            calories: 0, protein: 0, carbs: 0, fat: 0,
        })) }],
    };
}

test('W5c-B U11 card grocery piece counts leave stable names at every size', () => {
    const recipe = cardRecipe('piece-count', 7, [
        line('chicken drumsticks (about 15 to 17 pieces)', '70', 'g'),
        line('chocolate (4 pieces, dark)', '35', 'g'),
        line('chocolate (4 pieces, white)', '35', 'g'),
        line('pastry (2–3 pieces) (20 cm)', '70', 'g'),
        line('fruit (2-3 pieces)', '70', 'g'),
    ]);
    const expected = ['chicken drumsticks', 'chocolate (4 pieces, dark)', 'chocolate (4 pieces, white)',
        'pastry (20 cm)', 'fruit'];
    assert.deepEqual([6, 7].map(meals => (
        aggregateIngredients(cardGroceryEntries(recipe, meals).entries).items.map(item => item.name)
    )), [expected, expected]);
});

test('W5c-B U12 only plain metric alternates combine across grocery units', async () => {
    const gramEggs = cardRecipe('weight-eggs', 1, [line('eggs', '100', 'g')]);
    for (const unit of ['g each', 'g without shells', 'g flesh', 'g.']) {
        const countedEggs = cardRecipe('counted-eggs', 1, [line('eggs', '2', 'large', '50', unit)]);
        state.recipes = [countedEggs, gramEggs];
        await generateGroceryList('synthetic-user', plannedRecipes(countedEggs, gramEggs));
        assert.deepEqual(state.items.map(({ name, quantity, unit }) => [name, quantity, unit]), unit === 'g.'
            ? [['eggs', 150, 'g']]
            : [['eggs', 2, 'large'], ['eggs', 100, 'g']], unit);
    }

    const compound = cardRecipe('compound-eggs', 1, [line('eggs', '1 plus 1', 'large', '50', 'g without shells')]);
    assert.deepEqual(groceryText(compound, 1), { lines: ['50 g eggs'], skippedCount: 0 });
});

test('W5c-B U13 small positive metric amounts remain visible', () => {
    assert.deepEqual([
        formatGroceryAmount(0.03, 'g'), formatGroceryAmount(0.04213, 'ml'), formatGroceryAmount(0.004, 'kg'),
        formatGroceryAmount(0.004, 'l'), formatGroceryAmount(8.5, 'g'),
    ], ['0.03 g', '0.042 ml', '0.004 kg', '0.004 l', '8.5 g']);
    assert.doesNotMatch(formatGroceryAmount(0.0001, 'l'), /^0 l$/);
});

test('W5c-B U14 kitchen rounding ignores floating-point noise near fractions', () => {
    assert.deepEqual([
        formatGroceryAmount(0.7500000000000001, 'cup'), formatGroceryAmount(3.0000000000000004, 'cups'),
        formatGroceryAmount(0.6666666666666667, 'cup'), formatGroceryAmount(1.5000000000000002, 'tsp'),
    ], ['3/4 cup', '3 cups', '2/3 cup', '1 1/2 tsp']);
});

test('W5c-B U15 numbered size units retain the card wording when scaled', () => {
    const numbered = line('eggs', '2', 'large (100 g total without shells)', '100');
    assert.equal(formatCardIngredientLine(numbered, numbered, 0.5, 2, 2),
        '50 g (card: 2 large (100 g total without shells) for 2) eggs');

    const plain = line('eggs', '2', 'large (shelled)', '100');
    assert.equal(formatCardIngredientLine(plain, plain, 0.5, 2, 2), '1 large (shelled) (50 g) egg');
});

test('W5c-B U16 sized food nouns agree with the displayed grocery amount', () => {
    assert.deepEqual([
        formatGroceryAmount(1.004, 'jumbo'), formatSizedIngredientName(1.004, 'jumbo', 'egg'),
        formatSizedIngredientName(1, 'large', 'flour tortillas'), formatSizedIngredientName(2, 'large', 'tortilla'),
    ], ['1 1/8 jumbo', 'eggs', 'flour tortilla', 'tortillas']);
});

test('W5c-B U17 aisle priority respects food names before staple words', () => {
    assert.equal(guessAisle('salt pork'), 'Proteins', 'Proteins take precedence over staple words');
    const examples = [
        ['mustard greens', 'Produce'], ['fresh coriander leaves', 'Produce'], ['peach yogurt', 'Dairy'],
        ['mango kefir', 'Dairy'], ['cream of mushroom soup', 'Pantry'], ['celery seed', 'Pantry'],
        ['crushed tomatoes', 'Pantry'], ['coconut milk', 'Pantry'], ['ground cloves', 'Pantry'], ['honey', 'Pantry'],
        ['baking soda', 'Pantry'], ['bay leaves', 'Pantry'], ['shrimp', 'Proteins'], ['shallots', 'Produce'],
        ['orange', 'Produce'], ['oranges', 'Produce'], ['thyme', 'Produce'], ['basil', 'Produce'], ['parsley', 'Produce'],
        ['rosemary', 'Produce'], ['oregano', 'Produce'], ['dried thyme leaves', 'Pantry'], ['almonds', 'Pantry'],
    ];
    assert.deepEqual(examples.map(([name]) => [name, guessAisle(name)]), examples);
});

test('W5c-B U18 grocery generation skips days without meal arrays', async () => {
    const recipe = cardRecipe('valid-meal-day', 1, [line('fixture rice', '100', 'g')]);
    state.recipes = [recipe];
    const plan = plannedRecipes(recipe);
    const malformedDays = [{}, { meals: null }, { meals: 'not an array' }] as unknown as MealPlan['days'];
    const generation = generateGroceryList('synthetic-user', { ...plan, days: [...malformedDays, ...plan.days] });
    await assert.doesNotReject(generation);
    assert.deepEqual(await generation, { success: true, count: 1, skippedCount: 0 });
    assert.deepEqual(state.items.map(({ name, quantity, unit }) => [name, quantity, unit]), [['fixture rice', 100, 'g']]);
});

test('G37 U1 a changed worded amount stays on the grocery list', () => {
    const buy = (saved: [string, string], changed: [string, string], meals = 7) => {
        const recipe = cardRecipe('worded', 7, [line('fixture food', ...saved, '1,400')]);
        const edited = { ...recipe.ingredients[0], quantity: changed[0], unit: changed[1] };
        return groceryText({ ...recipe, ingredients: [edited] }, meals);
    };
    const bought = (text: string) => ({ lines: [text + ' fixture food'], skippedCount: 0 });

    assert.deepEqual(buy(['about 3', 'lb.'], ['about 3', 'lb.']), bought('1400 g'), 'an unchanged amount keeps the card grams');
    const examples: [[string, string], [string, string], string][] = [
        [['about 3', 'lb.'], ['about 4', 'lb.'], '4 lbs'],
        [['About 2', 'lb.'], ['About 2 1/2', 'lb.'], '2 1/2 lbs'],
        [['about 3', 'lb.'], ['about 3 to 4', 'lb.'], '4 lbs'],
        [['scant 1/2', 'cup'], ['scant 3/4', 'cup'], '3/4 cup'],
        [['a generous 1/4', 'tsp.'], ['a generous 1/2', 'tsp.'], '1/2 tsp'],
        [['heaping 3/4', 'cup'], ['heaping 1', 'cup'], '1 cup'],
        [['up to 1 1/4', 'cups'], ['up to 1 1/2', 'cups'], '1 1/2 cups'],
        [['about 8', ''], ['about 10', ''], '10 pcs'],
        [['about 2', 'loosely filled cups'], ['about 3', 'loosely filled cups'], '3 loosely filled cups'],
        [['about 4 lb. 3', 'oz.'], ['about 5 lb. 4', 'oz.'], '5 1/4 lbs'],
        [['about 1/3 cup plus 1', 'Tbsp.'], ['about 1/2 cup plus 2', 'Tbsp.'], '5/8 cup'],
        [['about 1 Tbsp. plus 2 1/4', 'tsp.'], ['about 2 Tbsp. plus 1 1/2', 'tsp.'], '2 1/2 tbsp'],
        [['about 1/2 cup plus 1 Tbsp. plus 1', 'tsp.'], ['about 1 cup plus 1 Tbsp. plus 3', 'tsp.'], '1 1/8 cups'],
        [['about ¼ cup plus ½', 'Tbsp.'], ['about ½ cup plus 2', 'Tbsp.'], '5/8 cup'],
        [['1 Tbsp. plus 1', 'tsp. lightly packed'], ['2 Tbsp. plus 1 1/2', 'tsp. lightly packed'], '2 1/2 tbsp'],
        [['1/4 tsp. plus 1', 'small pinch'], ['1/2 tsp. plus 1', 'small pinch'], '5/8 tsp'],
        [['2', 'large (100 g total)'], ['3', 'large (100 g total)'], '3 large (100 g total)'],
    ];
    for (const [saved, changed, expected] of examples) {
        assert.deepEqual(buy(saved, changed), bought(expected), changed.join(' '));
    }
    assert.deepEqual(buy(['about 3', 'lb.'], ['about 7', 'lb.'], 2), bought('2 lbs'), 'a changed amount follows the planned meals');
});

test('G37 U2 an amount that cannot be read is skipped and counted, never guessed', () => {
    const recipe = cardRecipe('unread', 4, [line('fixture food', 'about 3', 'lb.', '1,400')]);
    for (const [quantity, unit] of [['a handful', ''], ['about', 'lb.'], ['1 cup minus 1', 'Tbsp.'], ['1 cup plus 2', 'oz.'],
        ['1 cup or 2', 'Tbsp.'], ['1 lb. to 2', 'lb.'], ['1 lb. (about 16', 'oz.)'], ['2 lb., about 32', 'oz.'],
        ['about 2', '1/2 lb packages'], ['about 3', '¼ lb packages'], ['about 2 tbsp', 'cup'], ['1 cup per 2', 'tbsp'],
        ['about 1 lb. 8', 'oz. per person'], ['about 2', 'tbsp per person'], ['about 3', 'oz. each'],
        ['about 2', 'per person'], ['about 2', 'tbsp (per person)'],
        ['about 1/2', 'cup (plus 2 tbsp)'], ['about 1/2', 'cup ( plus 2 tbsp)'],
        ['about 0', 'lb.'], ['', '']]) {
        const edited = { ...recipe.ingredients[0], quantity, unit };
        assert.deepEqual(groceryText({ ...recipe, ingredients: [edited] }, 4), { lines: [], skippedCount: 1 }, `${quantity} ${unit}`);
    }
});

test('G37 U3 a changed amount never takes the grams of another ingredient', () => {
    const salt = line('fine salt', 'about 1 1/4', 'tsp.', '7');
    const garlic = line('garlic powder', 'about 2 1/4', 'tsp.', '7');
    const recipe = cardRecipe('spices', 4, [salt, garlic]);
    assert.deepEqual(groceryText({ ...recipe, ingredients: [
        { ...salt, quantity: 'about 2 1/4' }, { ...garlic, quantity: 'about 3' },
    ] }, 4), { lines: ['2 1/4 tsp fine salt', '3 tsp garlic powder'], skippedCount: 0 });
    assert.deepEqual(groceryText({ ...recipe, ingredients: [{ ...salt, quantity: 'about 2 1/4' }] }, 4),
        { lines: ['2 1/4 tsp fine salt'], skippedCount: 0 }, 'also when the other ingredient was deleted');
    const heaping = { ...garlic, quantity: 'a heaping' };
    assert.deepEqual(groceryText({ ...cardRecipe('unread-spice', 4, [salt, heaping]), ingredients: [{ ...salt, quantity: 'a heaping' }] }, 4),
        { lines: [], skippedCount: 1 }, 'also when the new amount cannot be read');
});

test('G37 U4 a renamed line keeps its grams when another line has the old or the new name', () => {
    const dough = { ...line('salt', 'about 1', 'tsp.', '6'), group: 'Dough' };
    const topping = { ...line('salt', 'a little', '', '3'), group: 'Topping' };
    const recipe = cardRecipe('two-salts', 4, [dough, topping]);
    assert.deepEqual(groceryText({ ...recipe, ingredients: [dough, { ...topping, item: 'flaky salt' }] }, 4),
        { lines: ['6 g salt', '3 g flaky salt'], skippedCount: 0 });
    const flaky = { ...line('flaky salt', 'about 1/2', 'tsp.', '2'), group: 'Topping' };
    assert.deepEqual(groceryText({ ...cardRecipe('to-salt', 4, [dough, flaky]), ingredients: [dough, { ...flaky, item: 'salt' }] }, 4),
        { lines: ['8 g salt'], skippedCount: 0 });
    const dried = { ...line('basil', '1', 'tsp.', '1'), group: 'Sauce' };
    const fresh = { ...line('fresh basil', 'a handful', '', '15'), group: 'Finish' };
    assert.deepEqual(groceryText({ ...cardRecipe('basil', 4, [dried, fresh]), ingredients: [{ ...fresh, item: 'basil' }] }, 4),
        { lines: ['15 g basil'], skippedCount: 0 }, 'also when the line that had the new name was deleted');
});

test('G37 U5 a card line without grams is bought as written', () => {
    const beans = line('fixture beans', 'about 4', 'lb.');
    for (const card of [beans, { ...beans, altQuantity: '0', altUnit: 'g' }]) {
        assert.deepEqual(groceryText(cardRecipe('no-grams', 4, [card]), 2), { lines: ['2 lbs fixture beans'], skippedCount: 0 });
    }
    const each = { ...line('fixture lemons', 'about 2', 'each') };
    assert.deepEqual(groceryText(cardRecipe('each', 4, [each]), 4).skippedCount, 0, '"each" alone is a unit');
});
