import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import type { Recipe } from '../../src/features/recipes/recipeService.ts';

const components = 'src/features/recipes/components';
const require = createRequire(import.meta.url);

function componentSource(name: string) {
    return readFileSync(`${components}/${name}.tsx`, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/(^|[^:])\/\/[^\r\n]*/g, '$1');
}

// Transpile the actual components for server rendering, without replacing their imports.
function sourceModule(file: string): string {
    const absolute = resolve(file);
    const code = ts.transpileModule(readFileSync(absolute, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
    }).outputText.replace(/from\s+(['"])([^'"]+)\1/g, (_all, _quote, specifier: string) => {
        if (!specifier.startsWith('.')) return `from ${JSON.stringify(pathToFileURL(require.resolve(specifier)).href)}`;
        const target = resolve(dirname(absolute), specifier);
        const imported = ['', '.ts', '.tsx'].map(ext => target + ext).find(existsSync);
        assert.ok(imported, `missing source import ${target}`);
        return `from ${JSON.stringify(sourceModule(imported))}`;
    });
    return `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
}

test('U4 recipe form has no invented time or serving fallbacks', () => {
    const source = componentSource('RecipeForm');
    const fallbacks = source.match(/\?\?\s*30\b|\|\|\s*4\b|readRecipeNumber\([^,\n]+,\s*(?:30|4)\s*,/g) ?? [];
    assert.deepEqual(fallbacks, [], 'Cook time and servings must come from the recipe or the user');
});

test('U4 guided cooking has no replay placeholder', () => {
    assert.doesNotMatch(componentSource('GuidedCooking'), /Coming Soon|Replay Video/, 'Guided cooking has no video replay');
});

test('U4 standalone recipe card has no invented meal captions', () => {
    assert.doesNotMatch(componentSource('RecipeCard'), /Quick|Vegan|High Protein|Low Cal/, 'Recipe captions use the meal type alone');
});

test('U5 guided cooking keeps timed steps and hides the timer for zero and omitted durations', async () => {
    const { default: Cooking } = await import(sourceModule(`${components}/GuidedCooking.tsx`));
    const recipe: Recipe = {
        title: 'Synthetic timer recipe', mealType: 'dinner', tags: [], folders: [], ingredients: [],
        imageUrl: '', cookTime: 2, servings: 1, calories: 10, protein: 1, carbs: 1, fat: 0,
    };
    const render = (instruction: NonNullable<Recipe['instructions']>[number]) =>
        renderToStaticMarkup(createElement(Cooking, { recipe: { ...recipe, instructions: [instruction] }, onExit() {} }));

    const timed = render({ step: 'Timed step', timer: 120 });
    assert.match(timed, /02:00/);
    assert.match(timed, /aria-label="Start step timer"/);

    const untimed = [render({ step: 'Zero duration', timer: 0 }), render({ step: 'Omitted duration' })];
    assert.deepEqual(untimed.map(html => html.match(/Step Timer|00:00|Start step timer/g) ?? []), [[], []],
        'Neither zero nor omitted duration renders a timer');
});
