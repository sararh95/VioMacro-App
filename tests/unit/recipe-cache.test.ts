import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRecipeCache, DEFAULT_RECIPE_CACHE_TTL_MS } from '../../src/features/recipes/lib/recipe-cache.ts';
import type { Recipe } from '../../src/features/recipes/recipeService.ts';

function makeRecipe(id: string, title: string, overrides: Partial<Recipe> = {}): Recipe {
    return {
        id,
        title,
        mealType: 'dinner',
        calories: 500,
        protein: 40,
        carbs: 45,
        fat: 14,
        cookTime: 25,
        servings: 2,
        imageUrl: '',
        tags: [],
        folders: [],
        isFavorite: false,
        source: 'created',
        ingredients: [],
        instructions: [],
        ...overrides,
    };
}

test('recipe cache deduplicates in-flight reads and serves fresh hits with zero extra fetches', async () => {
    let now = 1_000;
    let fetchCount = 0;
    let confirmCount = 0;
    let resolveFetch!: (recipes: Recipe[]) => void;

    const cache = createRecipeCache({
        now: () => now,
        freshTtlMs: 30_000,
        fetchAll: () => {
            fetchCount += 1;
            return new Promise<Recipe[]>((resolve) => {
                resolveFetch = resolve;
            });
        },
        confirmEmptyFromServer: async () => {
            confirmCount += 1;
            return [];
        },
    });

    const p1 = cache.load('user-a');
    const p2 = cache.load('user-a');
    assert.equal(fetchCount, 1, 'concurrent callers must share one in-flight fetch');

    const loaded = [makeRecipe('r1', 'Chicken'), makeRecipe('r2', 'Salmon')];
    resolveFetch(loaded);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(r1.recipes, loaded);
    assert.deepEqual(r2.recipes, loaded);
    assert.equal(r1.completeness, 'complete');
    assert.equal(confirmCount, 0, 'non-empty library needs no server empty-confirmation');

    // Fresh cache hit within TTL costs zero fetches.
    now += 10_000;
    assert.equal(cache.isFresh('user-a'), true);
    const hit = await cache.load('user-a');
    assert.equal(hit.fromCache, true);
    assert.equal(fetchCount, 1);
    assert.deepEqual(hit.recipes, loaded);

    // Expired TTL triggers a fresh read.
    now += 30_000;
    assert.equal(cache.isFresh('user-a'), false);
    const p3 = cache.load('user-a');
    assert.equal(fetchCount, 2);
    resolveFetch(loaded);
    const refreshed = await p3;
    assert.equal(refreshed.fromCache, false);
});

test('recipe cache distinguishes confirmed empty, offline failed empty, and partial fallback reads', async () => {
    let confirmMode: 'empty' | 'offline-error' | 'found-docs' = 'offline-error';
    let confirmedOnce = false;
    const confirmedPage = [makeRecipe('r-page1', 'Confirmed Page 1')];

    const cache = createRecipeCache({
        fetchAll: async () => {
            if (confirmMode === 'found-docs' && confirmedOnce) {
                throw new Error('second full fetch failed');
            }
            return [];
        },
        confirmEmptyFromServer: async () => {
            if (confirmMode === 'offline-error') throw new Error('offline');
            if (confirmMode === 'empty') return [];
            confirmedOnce = true;
            return confirmedPage;
        },
    });

    // 1. Offline unread library rejects and caches NOTHING (R3).
    await assert.rejects(() => cache.load('user-a'), /offline/);
    assert.equal(cache.getCached('user-a'), null);
    assert.equal(cache.isFresh('user-a'), false);

    // 2. Confirmed empty library caches complete [] without losing completeness.
    confirmMode = 'empty';
    const emptyResult = await cache.load('user-a');
    assert.deepEqual(emptyResult, { recipes: [], completeness: 'complete', fromCache: false });
    assert.equal(cache.isFresh('user-a'), true);

    // 3. Server confirmation finds docs, second full fetch fails -> cached as partial (NOT fresh).
    confirmMode = 'found-docs';
    const partialResult = await cache.load('user-a', { forceRefresh: true });
    assert.equal(partialResult.completeness, 'partial');
    assert.deepEqual(partialResult.recipes, confirmedPage);
    assert.equal(cache.getCached('user-a')?.completeness, 'partial');
    assert.equal(cache.isFresh('user-a'), false, 'partial fallback must not be treated as a fresh complete cache');
});

test('recipe cache enforces account isolation and prevents stale in-flight reads from overwriting mutations', async () => {
    const now = 5_000;
    let resolveInFlight!: (recipes: Recipe[]) => void;

    const cache = createRecipeCache({
        now: () => now,
        fetchAll: () => new Promise<Recipe[]>((resolve) => {
            resolveInFlight = resolve;
        }),
        confirmEmptyFromServer: async () => [],
    });

    // Seed user-a with 2 recipes.
    const initialLoad = cache.load('user-a');
    resolveInFlight([
        makeRecipe('r1', 'Old Title', { isFavorite: false }),
        makeRecipe('r2', 'To Delete'),
    ]);
    await initialLoad;

    // Start a forced refresh, then mutate locally before the stale read resolves.
    const staleRefresh = cache.load('user-a', { forceRefresh: true });
    cache.patchRecipe('user-a', 'r1', { isFavorite: true, title: 'Updated Title' });
    cache.removeRecipe('user-a', 'r2');

    resolveInFlight([
        makeRecipe('r1', 'Old Title', { isFavorite: false }),
        makeRecipe('r2', 'To Delete'),
    ]);
    await staleRefresh;

    const afterStale = cache.getCached('user-a');
    assert.ok(afterStale);
    assert.deepEqual(afterStale.recipes.map(r => ({ id: r.id, title: r.title, isFavorite: r.isFavorite })), [
        { id: 'r1', title: 'Updated Title', isFavorite: true },
    ]);

    // Invalidate marks cache stale while preserving cached list for instant render.
    cache.invalidate('user-a');
    assert.equal(cache.isFresh('user-a'), false);
    assert.equal(cache.getCached('user-a')?.recipes.length, 1);

    // Switching to user-b immediately clears user-a (AUD-015).
    const userBLoad = cache.load('user-b');
    assert.equal(cache.getCached('user-a'), null);
    resolveInFlight([makeRecipe('b1', 'User B Dish')]);
    await userBLoad;
    assert.equal(cache.getCached('user-a'), null);
    assert.deepEqual(cache.getCached('user-b')?.recipes.map(r => r.id), ['b1']);

    // Clear removes everything.
    cache.clear();
    assert.equal(cache.getCached('user-b'), null);
    assert.equal(DEFAULT_RECIPE_CACHE_TTL_MS, 30_000);
});

test('recipe mutations and auth changes wire cache invalidation and cleanup without touching MealPlanner mount', () => {
    const authSrc = readFileSync(resolve('src/app/providers/auth-context.tsx'), 'utf8');
    const serviceSrc = readFileSync(resolve('src/features/recipes/recipeService.ts'), 'utf8');
    const importSrc = readFileSync(resolve('src/features/recipes/import/recipeImportService.ts'), 'utf8');
    const plannerSrc = readFileSync(resolve('src/features/meal-planning/MealPlanner.tsx'), 'utf8');

    assert.match(authSrc, /clearAllRecipeCaches\(\)/);
    assert.doesNotMatch(authSrc, /recipeService/, 'auth-context must not pull recipeService into the startup bundle');
    assert.match(serviceSrc, /registerRecipeCacheClear\(/);
    assert.match(serviceSrc, /sharedRecipeCache\.invalidate\(userId\)/);
    assert.match(serviceSrc, /sharedRecipeCache\.patchRecipe\(userId,\s*recipeId,\s*updateData\)/);
    assert.match(serviceSrc, /sharedRecipeCache\.removeRecipe\(userId,\s*recipeId\)/);
    assert.match(importSrc, /invalidateRecipeCache\(uid\)/);
    assert.doesNotMatch(plannerSrc, /\bgetRecipes\(/, 'MealPlanner must not call uncached getRecipes eagerly on mount');
});
