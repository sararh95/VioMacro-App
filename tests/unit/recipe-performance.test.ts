import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import {
    countRecipesByFolder,
    filterLibraryRecipes,
    filterPickerRecipes,
} from '../../src/features/recipes/lib/recipe-grid-filter.ts';
import type { Recipe } from '../../src/features/recipes/recipeService.ts';

const require = createRequire(import.meta.url);
function sourceModule(relPath: string): string {
    const absolute = resolve(relPath);
    const code = ts.transpileModule(readFileSync(absolute, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
    }).outputText.replace(/from\s+(['"])([^'"]+)\1/g, (_all, _quote, specifier: string) => {
        if (!specifier.startsWith('.')) return `from ${JSON.stringify(pathToFileURL(require.resolve(specifier)).href)}`;
        const target = resolve(dirname(absolute), specifier);
        const file = ['', '.ts', '.tsx'].map(ext => target + ext).find(existsSync);
        assert.ok(file, `missing source import ${target}`);
        return `from ${JSON.stringify(sourceModule(file))}`;
    });
    return `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
}

const { default: RecipeThumb } = await import(sourceModule('src/features/recipes/components/RecipeThumb.tsx'));

function makeRecipe(overrides: Partial<Recipe>): Recipe {
    return {
        id: 'r-1',
        title: 'Grilled Chicken Bowl',
        mealType: 'lunch',
        calories: 500,
        protein: 40,
        carbs: 45,
        fat: 14,
        cookTime: 25,
        servings: 2,
        tags: [],
        folders: [],
        isFavorite: false,
        source: 'created',
        ingredients: [],
        instructions: [],
        ...overrides,
    };
}

test('RecipeThumb keeps eager default, supports opt-in lazy before src, sets decoding=async, and forwards fetchPriority', () => {
    const eagerHtml = renderToStaticMarkup(createElement(RecipeThumb, {
        title: 'Eager Dish',
        imageUrl: '/vite.svg',
        className: 'w-full',
    }));
    assert.match(eagerHtml, /<img\b/);
    assert.ok(eagerHtml.includes('decoding="async"'));
    assert.ok(!eagerHtml.includes('loading='), 'default RecipeThumb must stay eager for RecipeForm and RecipeDetail');
    assert.ok(!eagerHtml.includes('fetchpriority='), 'fetchPriority omitted when unset');

    const lazyHtml = renderToStaticMarkup(createElement(RecipeThumb, {
        title: 'Lazy Dish',
        imageUrl: '/vite.svg',
        lazy: true,
    }));
    const loadingIdx = lazyHtml.indexOf('loading="lazy"');
    const srcIdx = lazyHtml.indexOf('src="/vite.svg"');
    assert.ok(loadingIdx >= 0, 'lazy=true must emit loading="lazy"');
    assert.ok(srcIdx > loadingIdx, 'loading="lazy" must appear before src attribute');
    assert.ok(lazyHtml.includes('decoding="async"'));

    const priorityHtml = renderToStaticMarkup(createElement(RecipeThumb, {
        title: 'Hero Dish',
        imageUrl: '/vite.svg',
        lazy: false,
        fetchPriority: 'high',
    }));
    assert.match(priorityHtml, /fetchpriority="high"/i);
    assert.ok(!priorityHtml.includes('loading='));

    const fallbackHtml = renderToStaticMarkup(createElement(RecipeThumb, {
        title: 'No Photo Dish',
        imageUrl: '',
        lazy: true,
        fetchPriority: 'high',
    }));
    assert.match(fallbackHtml, /role="img"[^>]*aria-label="No Photo Dish — no photo"/);
    assert.doesNotMatch(fallbackHtml, /<img\b/);
});

test('countRecipesByFolder and filterLibraryRecipes preserve all tab, search, chip, and AI-result semantics', () => {
    const recipes: Recipe[] = [
        makeRecipe({
            id: '1',
            title: 'High Protein Salmon',
            protein: 45,
            carbs: 10,
            cookTime: 20,
            tags: ['High Protein', 'Low Carb'],
            folders: ['meal-prep', 'favorites'],
            isFavorite: true,
            source: 'created',
        }),
        makeRecipe({
            id: '2',
            title: 'Zero Carb Broth',
            protein: 10,
            carbs: 0,
            cookTime: 45,
            tags: [],
            folders: ['soups'],
            isFavorite: false,
            source: 'imported',
        }),
        makeRecipe({
            id: '3',
            title: 'Batch Turkey Chili',
            protein: 32,
            carbs: 60,
            cookTime: 40,
            tags: ['Meal Prep'],
            folders: undefined as unknown as string[],
            isFavorite: false,
            source: 'imported',
        }),
    ];

    const counts = countRecipesByFolder(recipes);
    assert.equal(counts.get('meal-prep'), 1);
    assert.equal(counts.get('favorites'), 1);
    assert.equal(counts.get('soups'), 1);
    assert.equal(counts.get('missing'), undefined);

    assert.deepEqual(
        filterLibraryRecipes(recipes, {
            aiResults: null,
            searchTerm: 'salmon',
            activeFilters: [],
            activeTab: 'all',
            selectedFolder: null,
        }).map(r => r.id),
        ['1'],
    );

    // low-carb excludes carbs === 0 unless tagged 'low carb' (exact existing rule)
    assert.deepEqual(
        filterLibraryRecipes(recipes, {
            aiResults: null,
            searchTerm: '',
            activeFilters: ['low-carb'],
            activeTab: 'all',
            selectedFolder: null,
        }).map(r => r.id),
        ['1'],
    );

    assert.deepEqual(
        filterLibraryRecipes(recipes, {
            aiResults: null,
            searchTerm: '',
            activeFilters: ['meal-prep'],
            activeTab: 'all',
            selectedFolder: null,
        }).map(r => r.id),
        ['1', '3'],
    );

    assert.deepEqual(
        filterLibraryRecipes(recipes, {
            aiResults: null,
            searchTerm: '',
            activeFilters: ['under-30m', 'high-protein'],
            activeTab: 'favorites',
            selectedFolder: null,
        }).map(r => r.id),
        ['1'],
    );

    assert.deepEqual(
        filterLibraryRecipes(recipes, {
            aiResults: null,
            searchTerm: '',
            activeFilters: [],
            activeTab: 'imported',
            selectedFolder: null,
        }).map(r => r.id),
        ['2', '3'],
    );

    assert.deepEqual(
        filterLibraryRecipes(recipes, {
            aiResults: null,
            searchTerm: '',
            activeFilters: [],
            activeTab: 'collections',
            selectedFolder: 'soups',
        }).map(r => r.id),
        ['2'],
    );

    const aiOverride = [recipes[2]];
    assert.equal(
        filterLibraryRecipes(recipes, {
            aiResults: aiOverride,
            searchTerm: 'ignored-when-ai-results-present',
            activeFilters: ['under-30m'],
            activeTab: 'favorites',
            selectedFolder: null,
        }),
        aiOverride,
    );
});

test('filterPickerRecipes skips all work when closed and filters by search, mealType, and hideBase when open', () => {
    const throwingArray = new Proxy([] as Recipe[], {
        get(_target, prop) {
            throw new Error(`closed picker must not read recipes.${String(prop)}`);
        },
    });
    assert.deepEqual(
        filterPickerRecipes(throwingArray, { isOpen: false, searchTerm: 'chicken' }),
        [],
    );

    const recipes: Recipe[] = [
        makeRecipe({ id: 'b1', title: 'Oatmeal Bowl', mealType: 'breakfast' }),
        makeRecipe({
            id: 'b2',
            title: 'Base Oatmeal Prep',
            mealType: 'breakfast',
            card: { id: 'BASE-1', title: 'Base Oatmeal Prep', batchKind: 'base' },
        }),
        makeRecipe({ id: 'd1', title: 'Oatmeal Crusted Chicken', mealType: 'dinner' }),
    ];

    assert.deepEqual(
        filterPickerRecipes(recipes, {
            isOpen: true,
            searchTerm: 'oatmeal',
            filterMealType: 'breakfast',
            hideBase: true,
        }).map(r => r.id),
        ['b1'],
    );

    assert.deepEqual(
        filterPickerRecipes(recipes, {
            isOpen: true,
            searchTerm: 'oatmeal',
            filterMealType: 'breakfast',
            hideBase: false,
        }).map(r => r.id),
        ['b1', 'b2'],
    );
});

test('recipeService sets private 1-hour cacheControl metadata on uploaded recipe assets and preserves contentType', () => {
    const source = readFileSync(resolve('src/features/recipes/recipeService.ts'), 'utf8');
    assert.match(source, /RECIPE_ASSET_CACHE_CONTROL\s*=\s*['"]private, max-age=3600['"]/);
    assert.match(source, /uploadBytes\(\s*storageRef\s*,\s*file\s*,\s*buildRecipeAssetMetadata\(file\)\s*\)/);

    // Transpile and execute buildRecipeAssetMetadata directly without initializing Firebase.
    const match = source.match(/export const RECIPE_ASSET_CACHE_CONTROL[\s\S]*?export function buildRecipeAssetMetadata[\s\S]*?\n\}/);
    assert.ok(match, 'buildRecipeAssetMetadata helper must exist in recipeService.ts');
    const js = ts.transpileModule(match[0], {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    const exportsObj: Record<string, unknown> = {};
    new Function('exports', js)(exportsObj);
    const buildMeta = exportsObj.buildRecipeAssetMetadata as (f: { type: string }) => Record<string, unknown>;

    assert.deepEqual(buildMeta({ type: 'image/jpeg' }), {
        contentType: 'image/jpeg',
        cacheControl: 'private, max-age=3600',
    });
    assert.deepEqual(buildMeta({ type: 'application/pdf' }), {
        contentType: 'application/pdf',
        cacheControl: 'private, max-age=3600',
    });
    assert.deepEqual(buildMeta({ type: '' }), {
        cacheControl: 'private, max-age=3600',
    });
    assert.deepEqual(buildMeta({ type: '   ' }), {
        cacheControl: 'private, max-age=3600',
    });

    // Verify call sites: long grids opt into lazy, form/detail remain eager.
    const librarySrc = readFileSync(resolve('src/features/recipes/RecipeLibrary.tsx'), 'utf8');
    const pickerSrc = readFileSync(resolve('src/features/recipes/components/RecipePicker.tsx'), 'utf8');
    const formSrc = readFileSync(resolve('src/features/recipes/components/RecipeForm.tsx'), 'utf8');
    const detailSrc = readFileSync(resolve('src/features/recipes/components/RecipeDetail.tsx'), 'utf8');
    assert.match(librarySrc, /lazy=\{index >= 6\}/);
    assert.match(pickerSrc, /lazy=\{index >= 6\}/);
    assert.doesNotMatch(formSrc, /<RecipeThumb[^>]*\blazy\b/);
    assert.doesNotMatch(detailSrc, /<RecipeThumb[^>]*\blazy\b/);
});
