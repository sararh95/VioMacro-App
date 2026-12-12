import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import type { ImportCard } from '../../src/features/recipes/import/cardCheck.ts';
import type { Recipe } from '../../src/features/recipes/recipeService.ts';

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

function savedCard(id: string): Recipe {
    const path = new URL(`../fixtures/recipe-cards/${id}.card.json`, import.meta.url);
    const card = JSON.parse(readFileSync(path, 'utf8')) as ImportCard & Required<Pick<ImportCard, 'instructions'>>;
    const { title, description, mealType, tags, servings, ingredients, instructions } = card;
    const { calories, protein, carbs, fat } = card.nutritionPerServing;
    return {
        card, title, description, mealType, tags, servings, ingredients, instructions,
        cookTime: card.times.cookMinutes, calories, protein, carbs, fat,
        source: 'imported', folders: [], imageUrl: '',
    };
}

const legacy: Recipe = {
    title: 'Old test bowl', mealType: 'dinner', folders: [], tags: [], imageUrl: '', servings: 2,
    cookTime: 0, calories: 200, protein: 10, carbs: 20, fat: 5,
    ingredients: [{ item: 'test oats', quantity: '1/2', unit: 'cup' }],
    instructions: [{ step: 'Toast the test oats for 3 minutes.' }],
};

function renderDetail(recipe: Recipe, plannedMeals?: number) {
    return renderToStaticMarkup(createElement(Detail, { recipe, plannedMeals, onClose() {}, onStartCooking() {} }));
}

function renderGuided(recipe: Recipe, servings: number, plannedMeals?: number) {
    return renderToStaticMarkup(createElement(Guided, { recipe, servings, plannedMeals, onExit() {} }));
}

const noticeStart = 'meals of this recipe are planned this week';
const fixedNotice = '6 meals of this recipe are planned this week. It makes 4 servings: make it 2 times.';

function assertNotice(html: string, expected: string) {
    const paragraphs = Array.from(html.matchAll(/<p\b[^>]*>([^<]+)<\/p>/g), ([, body]) => body);
    assert.deepEqual(paragraphs.filter(body => body.includes(noticeStart)), [expected], 'planned meals notice');
}

test('W5b U1 recipe detail gives the number of whole batches only for fixed-size cards', () => {
    const fixed = savedCard('MOCK-E');
    assertNotice(renderDetail(fixed, 6), fixedNotice);
    assertNotice(renderDetail(fixed, 9), '9 meals of this recipe are planned this week. It makes 4 servings: make it 3 times.');
    for (const meals of [4, 3]) {
        assert.ok(!renderDetail(fixed, meals).includes(noticeStart), `no notice for ${meals} planned meals of MOCK-E`);
    }
    assertNotice(renderDetail(savedCard('MOCK-F'), 9),
        '9 meals of this recipe are planned this week. It makes 8 servings: make it 2 times.');
    assertNotice(renderDetail({ ...fixed, servings: 3 }, 6),
        '6 meals of this recipe are planned this week. It makes 3 servings: make it 2 times.');

    const scalable = renderDetail(savedCard('MOCK-A'), 9);
    assertNotice(scalable, '9 meals of this recipe are planned this week. The page shows 7 portions at most.');
    assert.doesNotMatch(scalable, /make it \d+ times/);
    assert.doesNotMatch(renderDetail(legacy, 9), /meals of this recipe are planned this week|make it \d+ times/);
});

test('W5b U2 guided cooking gives the same batch notice when planned meals are supplied', () => {
    const fixed = savedCard('MOCK-E');
    assertNotice(renderGuided(fixed, 4, 6), fixedNotice);
    assert.ok(!renderGuided(fixed, 4).includes(noticeStart));
});

function groupSections(html: string, groups: string[]) {
    const headings = Array.from(html.matchAll(/<h([1-6])\b[^>]*>([^<]+)<\/h\1>/g));
    return headings.flatMap(([tag, , name], index) => groups.includes(name) ? [{
        name,
        body: html.slice(headings[index].index + tag.length, headings[index + 1]?.index),
    }] : []);
}

function ingredientGroups(html: string, groups: string[], row: 'li' | 'label', items: string[]) {
    return groupSections(html, groups).map(({ name, body }) => ({
        name,
        items: Array.from(body.matchAll(new RegExp(`<${row}\\b[^>]*>(.*?)<\\/${row}>`, 'gs')), ([, line]) => (
            items.find(item => line.includes(item))
        )),
        headingLabel: body.match(/<p\b[^>]*>(This heading is written for \d+ portions)<\/p>/)?.[1],
    }));
}

test('W5b U3 guided cooking matches the recipe page ingredient groups, order and heading labels', () => {
    const mockA = savedCard('MOCK-A');
    const groups = ['Hearth Pot', 'Sauce for 7'];
    const hearth = ['fresh green starbeans', 'pearl barley', 'smoked sea salt'];
    const sauce = ['cold-pressed walnut oil', 'chopped meadow parsley'];
    const items = [...hearth, ...sauce];
    const expected = [
        { name: 'Hearth Pot', items: hearth, headingLabel: undefined },
        { name: 'Sauce for 7', items: sauce, headingLabel: 'This heading is written for 7 portions' },
    ];
    const page = ingredientGroups(renderDetail(mockA, 5), groups, 'label', items);
    assert.deepEqual(page, expected, 'recipe page groups and heading labels at five portions');
    assert.deepEqual(ingredientGroups(renderGuided(mockA, 5), groups, 'li', items), page,
        'guided cooking ingredient headings, rows and labels match the page');
    const original = renderGuided(mockA, 7);
    assert.deepEqual(ingredientGroups(original, groups, 'li', items), expected.map(group => ({ ...group, headingLabel: undefined })));
    assert.doesNotMatch(original, /This heading is written for/);

    const mockC = savedCard('MOCK-C');
    const smoothieGroups = ['Blender Base', 'Per Glass'];
    const smoothieItems = ['frozen cloudberries', 'unsweetened oat drink', 'ground green cardamom', 'plain soy yogurt spoonful'];
    const smoothiePage = ingredientGroups(renderDetail(mockC, 3), smoothieGroups, 'label', smoothieItems);
    assert.deepEqual(ingredientGroups(renderGuided(mockC, 3), smoothieGroups, 'li', smoothieItems), smoothiePage);
    assert.deepEqual(smoothiePage.flatMap(group => group.items), smoothieItems);

    const legacyRows = Array.from(renderGuided(legacy, 2).matchAll(/<li\b[^>]*>(.*?)<\/li>/gs),
        ([, row]) => row);
    assert.equal(legacyRows.length, 1);
    assert.match(legacyRows[0], /^<span\b[^>]*>test oats<\/span><span\b[^>]*>1\/2 cup<\/span>$/);
});
