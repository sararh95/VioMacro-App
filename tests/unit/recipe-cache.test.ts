import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
    classifyRecipeSnapshotPage,
    createRecipeCache,
    DEFAULT_RECIPE_CACHE_TTL_MS,
    findMissingRecipeIds,
    isRecipeCacheCancelledError,
} from '../../src/features/recipes/lib/recipe-cache.ts';
import { createFavoriteTracker } from '../../src/features/recipes/lib/favorite-tracker.ts';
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
    let resolveFetch!: (res: { recipes: Recipe[]; fromCache: boolean }) => void;

    const cache = createRecipeCache({
        now: () => now,
        freshTtlMs: 30_000,
        fetchAll: () => {
            fetchCount += 1;
            return new Promise((resolve) => {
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
    resolveFetch({ recipes: loaded, fromCache: false });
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

    // Individual patches do NOT extend TTL indefinitely.
    now += 15_000; // total 25s since server load
    cache.patchRecipe('user-a', 'r1', { isFavorite: true });
    assert.equal(cache.isFresh('user-a'), true);
    now += 6_000; // total 31s since server load (>30s TTL)
    assert.equal(cache.isFresh('user-a'), false, 'patchRecipe must preserve original server updatedAt timestamp');

    const p3 = cache.load('user-a');
    assert.equal(fetchCount, 2);
    resolveFetch({ recipes: loaded, fromCache: false });
    const refreshed = await p3;
    assert.equal(refreshed.fromCache, false);
});

test('recipe cache classifies server vs cache-derived/interrupted 501-recipe reads and never downgrades complete cache', async () => {
    const full501 = Array.from({ length: 501 }, (_, i) => makeRecipe(`r-${i}`, `Recipe ${i}`));
    const partial500 = full501.slice(0, 500);
    const singleCached = [full501[0]];

    let mode: 'offline-empty' | 'confirmed-empty' | 'partial-500' | 'online-501' | 'offline-1' | 'found-docs-retry-fail' = 'offline-empty';
    let confirmedOnce = false;
    let fetchCount = 0;

    const cache = createRecipeCache({
        fetchAll: async () => {
            fetchCount += 1;
            if (mode === 'offline-empty' || mode === 'confirmed-empty') {
                return { recipes: [], fromCache: true };
            }
            if (mode === 'partial-500') {
                return { recipes: partial500, fromCache: true };
            }
            if (mode === 'online-501') {
                return { recipes: full501, fromCache: false };
            }
            if (mode === 'offline-1') {
                return { recipes: singleCached, fromCache: true };
            }
            if (confirmedOnce) throw new Error('second full fetch failed');
            return { recipes: [], fromCache: true };
        },
        confirmEmptyFromServer: async () => {
            if (mode === 'offline-empty') throw new Error('offline');
            if (mode === 'confirmed-empty') return [];
            confirmedOnce = true;
            return singleCached;
        },
    });

    // 1. Offline unread library rejects and caches NOTHING (R3).
    await assert.rejects(() => cache.load('user-a'), /offline/);
    assert.equal(cache.getCached('user-a'), null);
    assert.equal(cache.isFresh('user-a'), false);

    // 2. Confirmed empty library caches complete [].
    mode = 'confirmed-empty';
    const emptyResult = await cache.load('user-a');
    assert.deepEqual(emptyResult, { recipes: [], completeness: 'complete', fromCache: false });
    assert.equal(cache.isFresh('user-a'), true);

    // 3. Interrupted pagination where page 2 came from Firestore local cache -> partial, NOT fresh.
    cache.clear();
    mode = 'partial-500';
    const partial500Result = await cache.load('user-a');
    assert.equal(partial500Result.recipes.length, 500);
    assert.equal(partial500Result.completeness, 'partial');
    assert.equal(cache.isFresh('user-a'), false, 'fromCache partial read must revalidate when online');

    // 4. Online 501-recipe read upgrades to complete and serves 0 reads on immediate reopen.
    mode = 'online-501';
    const readsBeforeOnline = fetchCount;
    const fullResult = await cache.load('user-a');
    assert.equal(fullResult.recipes.length, 501);
    assert.equal(fullResult.completeness, 'complete');
    assert.equal(fetchCount, readsBeforeOnline + 1);
    const immediateReopen = await cache.load('user-a');
    assert.equal(immediateReopen.fromCache, true);
    assert.equal(immediateReopen.recipes.length, 501);
    assert.equal(fetchCount, readsBeforeOnline + 1);

    // 5. Forced offline refresh returning 1 cached doc MUST NOT overwrite the complete 501-recipe cache,
    //    even AFTER invalidation — and invalidation's stale flag must stay true for later online revalidation.
    mode = 'offline-1';
    const offlineForced = await cache.load('user-a', { forceRefresh: true });
    assert.equal(offlineForced.recipes.length, 501);
    assert.equal(offlineForced.completeness, 'complete');
    assert.equal(cache.getCached('user-a')?.recipes.length, 501);
    assert.equal(cache.getCached('user-a')?.completeness, 'complete');

    cache.invalidate('user-a');
    assert.equal(cache.isFresh('user-a'), false);
    const offlineAfterInvalidate = await cache.load('user-a');
    assert.equal(offlineAfterInvalidate.recipes.length, 501);
    assert.equal(offlineAfterInvalidate.completeness, 'complete');
    assert.equal(cache.getCached('user-a')?.recipes.length, 501);
    assert.equal(cache.getCached('user-a')?.stale, true, 'invalidated complete cache must remain stale until server refresh succeeds');

    // 5b. Mixed server + cache pagination after re-import: 500 server-confirmed docs (with r-0 updated to 700 kcal)
    //     + empty cached page 2 MUST preserve all 501 recipes AND keep the server-confirmed 700 kcal update!
    const updatedFirstPage = partial500.map((r, i) => (i === 0 ? { ...r, calories: 700 } : r));
    const serverIds500 = new Set(updatedFirstPage.map(r => r.id!));
    let mixedPhase: 'initial' | 'mixed-500-plus-0' | 'mixed-500-plus-1' = 'initial';
    const mixedCache = createRecipeCache({
        fetchAll: async () => {
            if (mixedPhase === 'initial') {
                return {
                    recipes: full501.map((r, i) => (i === 0 ? { ...r, calories: 400 } : r)),
                    fromCache: false,
                    serverConfirmedIds: new Set(full501.map(r => r.id!)),
                };
            }
            if (mixedPhase === 'mixed-500-plus-0') {
                return {
                    recipes: updatedFirstPage,
                    fromCache: true,
                    serverConfirmedIds: serverIds500,
                };
            }
            return {
                recipes: [...updatedFirstPage, full501[500]],
                fromCache: true,
                serverConfirmedIds: serverIds500,
            };
        },
        confirmEmptyFromServer: async () => [],
    });
    await mixedCache.load('user-a');
    assert.equal(mixedCache.getCached('user-a')?.recipes[0].calories, 400);

    mixedCache.invalidate('user-a');
    mixedPhase = 'mixed-500-plus-0';
    const afterMixed0 = await mixedCache.load('user-a');
    assert.equal(afterMixed0.recipes.length, 501, 'all 501 recipes must be preserved');
    assert.equal(afterMixed0.recipes[0].calories, 700, 'server-confirmed re-import macros must not revert to 400');
    assert.equal(mixedCache.getCached('user-a')?.stale, true);

    mixedPhase = 'mixed-500-plus-1';
    const afterMixed1 = await mixedCache.load('user-a');
    assert.equal(afterMixed1.recipes.length, 501);
    assert.equal(afterMixed1.recipes[0].calories, 700);
    assert.equal(mixedCache.getCached('user-a')?.stale, true);

    // 5c. Larger partial result (502 docs: 2 new + 498 existing on server page + 2 cached) MUST still retain all 503 recipes
    //     and remain stale until a full server read completes!
    const newTwo = [makeRecipe('new-1', 'New 1'), makeRecipe('new-2', 'New 2')];
    const page1WithNew = [...newTwo, ...full501.slice(0, 498)];
    const largerPartialCache = createRecipeCache({
        fetchAll: async () => {
            if (largerPartialStep === 0) {
                largerPartialStep += 1;
                return { recipes: full501, fromCache: false, serverConfirmedIds: new Set(full501.map(r => r.id!)) };
            }
            return {
                recipes: [...page1WithNew, full501[498], full501[499]], // 502 docs, missing r-500
                fromCache: true,
                serverConfirmedIds: new Set(page1WithNew.map(r => r.id!)),
            };
        },
        confirmEmptyFromServer: async () => [],
    });
    let largerPartialStep = 0;
    await largerPartialCache.load('user-a');
    largerPartialCache.invalidate('user-a');
    const afterLargerPartial = await largerPartialCache.load('user-a');
    assert.equal(afterLargerPartial.recipes.length, 503, 'must retain all 501 existing + 2 new recipes');
    assert.ok(afterLargerPartial.recipes.some(r => r.id === 'r-500'), 'oldest recipe r-500 must never be dropped');
    assert.equal(largerPartialCache.getCached('user-a')?.stale, true);

    // 5d. Empty initial read -> server confirmation finds updated 700 kcal -> cached retry returns stale 400 kcal with empty serverConfirmedIds:
    //     MUST preserve the server-confirmed 700 kcal!
    let confirmRetryStep = 0;
    const confirmRetryCache = createRecipeCache({
        fetchAll: async () => {
            confirmRetryStep += 1;
            if (confirmRetryStep === 1) {
                return { recipes: [makeRecipe('r-0', 'Dish', { calories: 400 })], fromCache: false, serverConfirmedIds: new Set(['r-0']) };
            }
            if (confirmRetryStep === 2) {
                return { recipes: [], fromCache: true, serverConfirmedIds: new Set() };
            }
            return { recipes: [makeRecipe('r-0', 'Dish', { calories: 400 })], fromCache: true, serverConfirmedIds: new Set() };
        },
        confirmEmptyFromServer: async () => [makeRecipe('r-0', 'Dish', { calories: 700 })],
    });
    await confirmRetryCache.load('user-a');
    confirmRetryCache.invalidate('user-a');
    const afterConfirmCachedRetry = await confirmRetryCache.load('user-a');
    assert.equal(afterConfirmCachedRetry.recipes[0].calories, 700, 'cached retry must not overwrite server-confirmed 700 kcal with 400 kcal');

    // 5e. Confirmed re-import upsert preserves confirmed 700 kcal across BOTH complete AND partial caches,
    //     even if a subsequent offline partial read omits the card or returns an older 400 kcal cached copy!
    let reimportStep = 0;
    const partialReimportCache = createRecipeCache({
        fetchAll: async () => {
            reimportStep += 1;
            if (reimportStep === 1) {
                // Start with a PARTIAL cache (fromCache: true) holding 400 kcal.
                return { recipes: [makeRecipe('card-A', 'Dish', { calories: 400 })], fromCache: true, serverConfirmedIds: new Set() };
            }
            if (reimportStep === 2) {
                // Offline subset omits card-A completely.
                return { recipes: [makeRecipe('other', 'Other')], fromCache: true, serverConfirmedIds: new Set() };
            }
            // Offline subset returns an older 400 kcal cached copy of card-A.
            return { recipes: [makeRecipe('card-A', 'Dish', { calories: 400 })], fromCache: true, serverConfirmedIds: new Set() };
        },
        confirmEmptyFromServer: async () => [],
    });
    await partialReimportCache.load('user-a');
    assert.equal(partialReimportCache.getCached('user-a')?.completeness, 'partial');
    partialReimportCache.upsertRecipe('user-a', makeRecipe('card-A', 'Dish', { calories: 700 }));
    partialReimportCache.invalidate('user-a');

    const afterOmit = await partialReimportCache.load('user-a');
    assert.equal(afterOmit.recipes.find(r => r.id === 'card-A')?.calories, 700, 'confirmed re-import must survive partial read that omits it');
    const afterStaleCopy = await partialReimportCache.load('user-a');
    assert.equal(afterStaleCopy.recipes.find(r => r.id === 'card-A')?.calories, 700, 'confirmed re-import must survive partial read with older 400 kcal copy');

    // Also upsert into a COLD cache populates entry immediately (so failed post-import refresh still has confirmed card).
    partialReimportCache.clear();
    partialReimportCache.upsertRecipe('user-a', makeRecipe('card-B', 'Cold Import', { calories: 650 }));
    assert.equal(partialReimportCache.getCached('user-a')?.recipes[0].calories, 650);
    assert.equal(partialReimportCache.getCached('user-a')?.stale, true);

    // 5f. Pending Firestore writes (both edits AND creations) are NEVER retained in cache after rejection.
    let pendingPhase: 'initial' | 'pending-edit' | 'pending-create' | 'offline-after-reject' | 'after-reject' = 'initial';
    const pendingCache = createRecipeCache({
        fetchAll: async () => {
            if (pendingPhase === 'initial') {
                return { recipes: [makeRecipe('r-0', 'Dish', { calories: 400 })], fromCache: false, hasPendingWrites: false, serverConfirmedIds: new Set(['r-0']) };
            }
            if (pendingPhase === 'pending-edit') {
                return { recipes: [makeRecipe('r-0', 'Dish', { calories: 700 })], fromCache: false, hasPendingWrites: true, serverConfirmedIds: new Set(), pendingWriteIds: new Set(['r-0']) };
            }
            if (pendingPhase === 'pending-create') {
                return {
                    recipes: [makeRecipe('r-0', 'Dish', { calories: 400 }), makeRecipe('rejected-new', 'Rejected')],
                    fromCache: false,
                    hasPendingWrites: true,
                    serverConfirmedIds: new Set(['r-0']),
                    pendingWriteIds: new Set(['rejected-new']),
                };
            }
            if (pendingPhase === 'offline-after-reject') {
                return { recipes: [makeRecipe('r-0', 'Dish', { calories: 400 })], fromCache: true, serverConfirmedIds: new Set() };
            }
            return { recipes: [makeRecipe('r-0', 'Dish', { calories: 400 })], fromCache: false, hasPendingWrites: false, serverConfirmedIds: new Set(['r-0']) };
        },
        confirmEmptyFromServer: async () => [],
    });
    await pendingCache.load('user-a');
    pendingPhase = 'pending-edit';
    const duringPending = await pendingCache.load('user-a', { forceRefresh: true });
    assert.equal(duringPending.recipes[0].calories, 400, 'uncommitted pending write must not overwrite server-confirmed complete cache');
    assert.equal(pendingCache.isFresh('user-a'), false, 'pending-write read must leave cache stale');

    // Pending creation must NEVER be retained in the cache or selectable offline after rejection.
    pendingPhase = 'pending-create';
    const duringPendingCreate = await pendingCache.load('user-a', { forceRefresh: true });
    assert.deepEqual(duringPendingCreate.recipes.map(r => r.id), ['r-0'], 'uncommitted pending creation must not enter cached list');
    pendingCache.invalidate('user-a');
    pendingPhase = 'offline-after-reject';
    const afterCreateRejectOffline = await pendingCache.load('user-a');
    assert.deepEqual(afterCreateRejectOffline.recipes.map(r => r.id), ['r-0'], 'rejected creation must not remain selectable offline');

    // 5g. Real snapshot-page classification: a page with 2 committed docs + 1 pending creation
    //     keeps BOTH committed docs (cold AND warm) while excluding the pending creation and staying partial.
    const mixedPendingSnapshot = {
        metadata: { fromCache: false, hasPendingWrites: true },
        docs: [
            { id: 'c-1', metadata: { hasPendingWrites: false }, data: () => ({ ...makeRecipe('c-1', 'Committed 1', { calories: 700 }) }) },
            { id: 'c-2', metadata: { hasPendingWrites: false }, data: () => ({ ...makeRecipe('c-2', 'Committed 2', { calories: 550 }) }) },
            { id: 'p-1', metadata: { hasPendingWrites: true }, data: () => ({ ...makeRecipe('p-1', 'Pending Create', { calories: 999 }) }) },
        ],
    };
    const classifiedPage = classifyRecipeSnapshotPage(mixedPendingSnapshot);
    assert.equal(classifiedPage.hasPendingWrites, true);
    assert.deepEqual([...classifiedPage.serverConfirmedIds!].sort(), ['c-1', 'c-2']);
    assert.deepEqual([...classifiedPage.pendingWriteIds!], ['p-1']);

    // Cold cache using actual snapshot classifier returns the 2 committed docs (never empty, never pending).
    let snapMode: 'mixed' | 'warm-initial' = 'mixed';
    const snapCache = createRecipeCache({
        fetchAll: async () => {
            if (snapMode === 'warm-initial') {
                return classifyRecipeSnapshotPage({
                    metadata: { fromCache: false, hasPendingWrites: false },
                    docs: [
                        { id: 'c-1', metadata: { hasPendingWrites: false }, data: () => ({ ...makeRecipe('c-1', 'Committed 1', { calories: 400 }) }) },
                    ],
                });
            }
            return classifyRecipeSnapshotPage(mixedPendingSnapshot);
        },
        confirmEmptyFromServer: async () => [],
    });
    const coldMixed = await snapCache.load('user-a');
    assert.deepEqual(coldMixed.recipes.map(r => r.id), ['c-1', 'c-2']);
    assert.equal(coldMixed.completeness, 'partial');
    assert.equal(snapCache.isFresh('user-a'), false);

    // Warm cache (400 kcal) refreshed with the same mixed page upgrades c-1 to 700 kcal, adds c-2, excludes p-1.
    snapCache.clear();
    snapMode = 'warm-initial';
    await snapCache.load('user-a');
    snapMode = 'mixed';
    const warmMixed = await snapCache.load('user-a', { forceRefresh: true });
    assert.equal(warmMixed.recipes.find(r => r.id === 'c-1')?.calories, 700);
    assert.ok(warmMixed.recipes.some(r => r.id === 'c-2'));
    assert.ok(!warmMixed.recipes.some(r => r.id === 'p-1'));
    assert.equal(snapCache.isFresh('user-a'), false);

    // 5h. Late import upsert from Account A after switching to Account B MUST NOT clear or interrupt Account B.
    const accountSwitchCache = createRecipeCache({
        fetchAll: async (uid) => ({
            recipes: [makeRecipe(`${uid}-saved`, `${uid} Dish`, { calories: 500 })],
            fromCache: false,
            serverConfirmedIds: new Set([`${uid}-saved`]),
        }),
        confirmEmptyFromServer: async () => [],
    });
    const sessionA = accountSwitchCache.getSession();
    accountSwitchCache.clear(); // simulates auth switch A -> B
    await accountSwitchCache.load('user-b');
    accountSwitchCache.upsertRecipe('user-a', makeRecipe('card-1', 'Late A Import', { calories: 700 }), sessionA);
    assert.equal(accountSwitchCache.getCached('user-a'), null, 'late import from A must not overwrite B');
    assert.deepEqual(accountSwitchCache.getCached('user-b')?.recipes.map(r => r.id), ['user-b-saved']);
    assert.equal(accountSwitchCache.isFresh('user-b'), true);

    // Even without expectedSession, mismatched UID is a no-op when B is active.
    accountSwitchCache.upsertRecipe('user-a', makeRecipe('card-2', 'Late A Import 2', { calories: 700 }));
    assert.deepEqual(accountSwitchCache.getCached('user-b')?.recipes.map(r => r.id), ['user-b-saved']);

    // 5i. Late RecipeForm save refresh from Account A after A->B switch MUST NOT clear or cancel Account B's read.
    let resolveB!: (res: { recipes: Recipe[]; fromCache: boolean }) => void;
    const formSwitchCache = createRecipeCache({
        fetchAll: () => new Promise((resolve) => { resolveB = resolve; }),
        confirmEmptyFromServer: async () => [],
    });
    const formSessionA = formSwitchCache.getSession();
    formSwitchCache.clear(); // auth switch A -> B
    const loadB = formSwitchCache.load('user-b');
    await assert.rejects(
        formSwitchCache.load('user-a', { forceRefresh: true, expectedSession: formSessionA }),
        (err) => isRecipeCacheCancelledError(err),
        'late Account A save refresh must be rejected without touching Account B',
    );
    resolveB({ recipes: [makeRecipe('b-1', 'Account B Recipe')], fromCache: false });
    const resultB = await loadB;
    assert.deepEqual(resultB.recipes.map(r => r.id), ['b-1']);
    assert.deepEqual(formSwitchCache.getCached('user-b')?.recipes.map(r => r.id), ['b-1']);

    // 5j. Acknowledged creation upserts into cache (stale: true) so connectivity drop before forced refresh
    //     still leaves the new recipe visible in cache & picker.
    let createPhase: 'initial' | 'offline' = 'initial';
    const createDropCache = createRecipeCache({
        fetchAll: async () => {
            if (createPhase === 'offline') throw new Error('offline after create');
            return { recipes: [makeRecipe('old', 'Old Dish')], fromCache: false };
        },
        confirmEmptyFromServer: async () => [],
    });
    await createDropCache.load('user-a');
    const createSession = createDropCache.getSession();
    createDropCache.upsertRecipe('user-a', makeRecipe('new', 'Created Dish'), createSession);
    assert.equal(createDropCache.isFresh('user-a'), false, 'upserted creation keeps stale: true for canonical revalidation');
    createPhase = 'offline';
    await assert.rejects(createDropCache.load('user-a', { forceRefresh: true, expectedSession: createSession }));
    assert.deepEqual(
        createDropCache.getCached('user-a')?.recipes.map(r => r.id),
        ['new', 'old'],
        'acknowledged creation must remain visible in shared cache after failed refresh',
    );

    // 5k. Pending deletion prevents a server query omitting the doc (hasPendingWrites: false) from
    //     replacing [A, B] as complete; if the delete rejects, A is preserved for offline reads.
    let deletePhase: 'both' | 'omits-a' | 'offline' = 'both';
    const pendingDeleteCache = createRecipeCache({
        fetchAll: async () => {
            if (deletePhase === 'both') {
                return { recipes: [makeRecipe('A', 'Recipe A'), makeRecipe('B', 'Recipe B')], fromCache: false };
            }
            if (deletePhase === 'omits-a') {
                return { recipes: [makeRecipe('B', 'Recipe B')], fromCache: false, hasPendingWrites: false };
            }
            return { recipes: [makeRecipe('B', 'Recipe B')], fromCache: true };
        },
        confirmEmptyFromServer: async () => [],
    });
    await pendingDeleteCache.load('user-a');
    const finishDeleteA = pendingDeleteCache.beginDelete('user-a', 'A', pendingDeleteCache.getSession());
    deletePhase = 'omits-a';
    const duringPendingDelete = await pendingDeleteCache.load('user-a', { forceRefresh: true });
    assert.deepEqual(duringPendingDelete.recipes.map(r => r.id), ['A', 'B'], 'unacknowledged delete must keep A in cache');
    assert.equal(pendingDeleteCache.isFresh('user-a'), false, 'cache must not be marked fresh while delete is pending');
    // Delete rejects: A remains present even on subsequent offline cache-derived read.
    finishDeleteA(false);
    deletePhase = 'offline';
    const afterRejectOffline = await pendingDeleteCache.load('user-a');
    assert.deepEqual(afterRejectOffline.recipes.map(r => r.id), ['A', 'B'], 'rejected delete must not lose A');
    // When a delete commits, A is removed cleanly.
    const finishDeleteA2 = pendingDeleteCache.beginDelete('user-a', 'A', pendingDeleteCache.getSession());
    finishDeleteA2(true);
    assert.deepEqual(pendingDeleteCache.getCached('user-a')?.recipes.map(r => r.id), ['B']);

    // 5l. Cold cache + offline snapshot containing ONLY a pending creation MUST reject (not return empty []).
    let serverCheckCalls = 0;
    const pendingOnlyOfflineCache = createRecipeCache({
        fetchAll: async () => classifyRecipeSnapshotPage({
            metadata: { fromCache: true, hasPendingWrites: true },
            docs: [
                { id: 'pending-only', metadata: { hasPendingWrites: true }, data: () => ({ ...makeRecipe('pending-only', 'Pending Only') }) },
            ],
        }),
        confirmEmptyFromServer: async () => {
            serverCheckCalls += 1;
            throw new Error('Failed to get documents from server while offline');
        },
    });
    await assert.rejects(pendingOnlyOfflineCache.load('user-a'), /offline/);
    assert.equal(serverCheckCalls, 1, 'pending-only cold read must verify against server before reporting empty');
    assert.equal(pendingOnlyOfflineCache.getCached('user-a'), null);

    // 5m. Stale/expired empty cache + offline pending-only snapshot MUST STILL verify against server and reject.
    let staleEmptyMode: 'server-empty' | 'offline-pending-only' = 'server-empty';
    let staleEmptyServerChecks = 0;
    const staleEmptyPendingCache = createRecipeCache({
        fetchAll: async () => {
            if (staleEmptyMode === 'server-empty') {
                return { recipes: [], fromCache: false };
            }
            return classifyRecipeSnapshotPage({
                metadata: { fromCache: true, hasPendingWrites: true },
                docs: [
                    { id: 'pending-only', metadata: { hasPendingWrites: true }, data: () => ({ ...makeRecipe('pending-only', 'Pending Only') }) },
                ],
            });
        },
        confirmEmptyFromServer: async () => {
            staleEmptyServerChecks += 1;
            if (staleEmptyMode === 'server-empty') return [];
            throw new Error('offline server confirmation failed');
        },
    });
    const initialConfirmedEmpty = await staleEmptyPendingCache.load('user-a');
    assert.deepEqual(initialConfirmedEmpty.recipes, []);
    assert.equal(staleEmptyServerChecks, 1);
    staleEmptyPendingCache.invalidate('user-a');
    staleEmptyMode = 'offline-pending-only';
    await assert.rejects(
        staleEmptyPendingCache.load('user-a'),
        /offline server confirmation failed/,
        'stale empty cache must not bypass server confirmation on a pending-only offline snapshot',
    );
    assert.equal(staleEmptyServerChecks, 2);

    // 5n. Account-scoped subscription notifies remounted consumers of acknowledged offline creates/edits/deletes
    //     without leaking across accounts.
    const subCache = createRecipeCache({
        fetchAll: async () => ({ recipes: [makeRecipe('old', 'Old Recipe')], fromCache: false }),
        confirmEmptyFromServer: async () => [],
    });
    await subCache.load('user-a');
    const seenA: string[][] = [];
    const seenB: string[][] = [];
    const unsubA = subCache.subscribe('user-a', (e) => { if (e) seenA.push(e.recipes.map(r => r.id!)); });
    const unsubB = subCache.subscribe('user-b', (e) => { if (e) seenB.push(e.recipes.map(r => r.id!)); });
    subCache.upsertRecipe('user-a', makeRecipe('new-offline', 'Late Created'), subCache.getSession());
    subCache.patchRecipe('user-a', 'old', { isFavorite: true }, subCache.getSession());
    subCache.removeRecipe('user-a', 'old', subCache.getSession());
    assert.deepEqual(seenA, [['new-offline', 'old'], ['new-offline', 'old'], ['new-offline']]);
    assert.deepEqual(seenB, [], 'account B subscriber must never receive account A updates');
    unsubA();
    unsubB();

    // 5o. Delayed delete from Account A after A->B switch cannot taint activeUid or break Account B's session.
    const delayedDelCache = createRecipeCache({
        fetchAll: async (uid) => ({ recipes: [makeRecipe(`${uid}-1`, `${uid} Dish`)], fromCache: false }),
        confirmEmptyFromServer: async () => [],
    });
    const delSessionA = delayedDelCache.getSession();
    delayedDelCache.clear(); // A -> B auth switch
    const sessionBAfterSwitch = delayedDelCache.getSession();
    const noopFinish = delayedDelCache.beginDelete('user-a', 'a-1', delSessionA);
    noopFinish(false);
    await delayedDelCache.load('user-b', { expectedSession: sessionBAfterSwitch });
    assert.equal(delayedDelCache.getSession(), sessionBAfterSwitch, 'Account B session must not be bumped by stale A delete');
    assert.deepEqual(delayedDelCache.getCached('user-b')?.recipes.map(r => r.id), ['user-b-1']);

    // 5p. Exhausted mutation retries throw a retryable Error (NOT RecipeCacheCancelledError).
    let exhaustFetches = 0;
    const exhaustCache = createRecipeCache({
        fetchAll: async () => {
            exhaustFetches += 1;
            const res = { recipes: [makeRecipe('r1', 'Saved Dish')], fromCache: false };
            // Simulate concurrent mutation invalidating the cache during every attempt.
            exhaustCache.invalidate('user-a');
            return res;
        },
        confirmEmptyFromServer: async () => [],
    });
    await assert.rejects(
        exhaustCache.load('user-a'),
        (err) => err instanceof Error && !isRecipeCacheCancelledError(err),
        'retry exhaustion must surface a retryable error instead of masquerading as auth cancellation',
    );
    assert.equal(exhaustFetches, 3, 'initial attempt + 2 retries');

    // 5q. Removing the last visible recipe from an incomplete (partial) cache clears the partial entry
    //     and emits `empty-partial` so mounted consumers revalidate instead of showing a false empty library.
    const partialDeleteCache = createRecipeCache({
        fetchAll: async () => ({ recipes: [makeRecipe('X', 'Only Partial X')], fromCache: true }),
        confirmEmptyFromServer: async () => [],
    });
    await partialDeleteCache.load('user-a');
    assert.equal(partialDeleteCache.getCached('user-a')?.completeness, 'partial');
    const partialReasons: string[] = [];
    partialDeleteCache.subscribe('user-a', (_entry, reason) => { partialReasons.push(reason); });
    partialDeleteCache.removeRecipe('user-a', 'X', partialDeleteCache.getSession());
    assert.equal(partialDeleteCache.getCached('user-a'), null, 'emptied partial cache must not masquerade as confirmed empty');
    assert.deepEqual(partialReasons, ['empty-partial']);

    // 5r. Invalidation notifies subscribers (e.g. committed card import whose verification read failed
    //     after navigation), allowing a remounted consumer to revalidate from a fresh empty cache.
    const invReasons: Array<{ reason: string; count: number | null }> = [];
    const invCache = createRecipeCache({
        fetchAll: async () => ({ recipes: [], fromCache: false }),
        confirmEmptyFromServer: async () => [],
    });
    await invCache.load('user-a');
    invCache.subscribe('user-a', (e, reason) => { invReasons.push({ reason, count: e ? e.recipes.length : null }); });
    invCache.invalidate('user-a', invCache.getSession());
    assert.deepEqual(invReasons, [{ reason: 'invalidate', count: 0 }]);

    // 5s. An acknowledged patch during an EXPIRED cache refresh must retry to pick up server additions
    //     (not short-circuit on `!entry.stale` while TTL is expired).
    let clock = 1_000;
    let expiredFetches = 0;
    let resolveExpiredFirst!: (res: { recipes: Recipe[]; fromCache: boolean }) => void;
    const expiredPatchCache = createRecipeCache({
        now: () => clock,
        freshTtlMs: 30_000,
        fetchAll: () => {
            expiredFetches += 1;
            if (expiredFetches === 1) {
                return Promise.resolve({ recipes: [makeRecipe('X', 'Recipe X', { isFavorite: false })], fromCache: false });
            }
            if (expiredFetches === 2) {
                return new Promise((resolve) => { resolveExpiredFirst = resolve; });
            }
            return Promise.resolve({
                recipes: [makeRecipe('X', 'Recipe X', { isFavorite: true }), makeRecipe('Y', 'Server Y')],
                fromCache: false,
            });
        },
        confirmEmptyFromServer: async () => [],
    });
    await expiredPatchCache.load('user-a');
    clock += 31_000; // TTL expired, stale is still false
    assert.equal(expiredPatchCache.isFresh('user-a'), false);
    const expiredRefresh = expiredPatchCache.load('user-a', { forceRefresh: true });
    expiredPatchCache.patchRecipe('user-a', 'X', { isFavorite: true }, expiredPatchCache.getSession());
    resolveExpiredFirst({ recipes: [makeRecipe('X', 'Recipe X', { isFavorite: false }), makeRecipe('Y', 'Server Y')], fromCache: false });
    const expiredRes = await expiredRefresh;
    assert.equal(expiredFetches, 3, 'expired cache patched mid-refresh must retry instead of dropping Y');
    assert.deepEqual(expiredRes.recipes.map(r => r.id), ['X', 'Y']);
    assert.equal(expiredRes.recipes[0].isFavorite, true);

    // 5t. Rejected pending-only server confirmation after clear() classifies as RecipeCacheCancelledError.
    let rejectServerConfirm!: (err: Error) => void;
    const cancelConfirmCache = createRecipeCache({
        fetchAll: async () => classifyRecipeSnapshotPage({
            metadata: { fromCache: true, hasPendingWrites: true },
            docs: [{ id: 'p-1', metadata: { hasPendingWrites: true }, data: () => ({ ...makeRecipe('p-1', 'Pending') }) }],
        }),
        confirmEmptyFromServer: () => new Promise((_resolve, reject) => { rejectServerConfirm = reject; }),
    });
    const pendingConfirmLoad = cancelConfirmCache.load('user-a');
    await new Promise(resolve => setTimeout(resolve, 0));
    cancelConfirmCache.clear();
    rejectServerConfirm(new Error('raw network error'));
    await assert.rejects(pendingConfirmLoad, (err) => isRecipeCacheCancelledError(err));

    // 5u. Deleting the last recipe from a STALE or EXPIRED complete cache clears the entry and emits
    //     `empty-partial` so consumers revalidate against the server (discovering recipes added on another device).
    let staleDelClock = 1_000;
    let staleDelMode: 'initial' | 'offline' = 'initial';
    const staleCompleteDelCache = createRecipeCache({
        now: () => staleDelClock,
        freshTtlMs: 30_000,
        fetchAll: async () => ({
            recipes: [makeRecipe('X', 'Only X')],
            fromCache: staleDelMode === 'offline',
        }),
        confirmEmptyFromServer: async () => [],
    });
    await staleCompleteDelCache.load('user-a');
    staleDelClock += 31_000; // TTL expires
    staleDelMode = 'offline';
    await staleCompleteDelCache.load('user-a'); // stays completeness: 'complete', stale: true
    assert.equal(staleCompleteDelCache.getCached('user-a')?.completeness, 'complete');
    assert.equal(staleCompleteDelCache.isFresh('user-a'), false);
    const staleDelReasons: string[] = [];
    staleCompleteDelCache.subscribe('user-a', (_e, reason) => { staleDelReasons.push(reason); });
    staleCompleteDelCache.removeRecipe('user-a', 'X', staleCompleteDelCache.getSession());
    assert.equal(staleCompleteDelCache.getCached('user-a'), null, 'emptied stale complete cache must force server revalidation');
    assert.deepEqual(staleDelReasons, ['empty-partial']);

    // Also when deleting the last recipe from a FRESH complete cache via beginDelete -> commit:
    staleDelClock = 1_000;
    staleDelMode = 'initial';
    const freshDelCache = createRecipeCache({
        now: () => staleDelClock,
        freshTtlMs: 30_000,
        fetchAll: async () => ({ recipes: [makeRecipe('X', 'Only X')], fromCache: false }),
        confirmEmptyFromServer: async () => [],
    });
    await freshDelCache.load('user-a');
    const freshDelReasons: string[] = [];
    freshDelCache.subscribe('user-a', (_e, reason) => { freshDelReasons.push(reason); });
    const finishFreshDel = freshDelCache.beginDelete('user-a', 'X', freshDelCache.getSession());
    finishFreshDel(true);
    assert.deepEqual(freshDelCache.getCached('user-a')?.recipes, []);
    assert.deepEqual(freshDelReasons, ['update']);

    // 5v. Same-account reauthentication (A -> sign out -> A) reconciles a pending offline save
    //     from the earlier session via fresh server invalidation (without trusting old payload),
    //     while A -> B still leaves Account B completely untouched.
    let reauthPhase: 'before-ack' | 'after-ack' = 'before-ack';
    const reauthCache = createRecipeCache({
        fetchAll: async (uid) => {
            if (uid === 'user-b') {
                return { recipes: [makeRecipe('b-1', 'User B Dish')], fromCache: false };
            }
            if (reauthPhase === 'before-ack') {
                return classifyRecipeSnapshotPage({
                    metadata: { fromCache: false, hasPendingWrites: true },
                    docs: [
                        { id: 'x', metadata: { hasPendingWrites: false }, data: () => ({ ...makeRecipe('x', 'Committed X') }) },
                        { id: 'y', metadata: { hasPendingWrites: true }, data: () => ({ ...makeRecipe('y', 'Pending Y') }) },
                    ],
                });
            }
            return {
                recipes: [makeRecipe('y', 'Committed Y'), makeRecipe('x', 'Committed X')],
                fromCache: false,
            };
        },
        confirmEmptyFromServer: async () => [],
    });
    const oldSessionA = reauthCache.getSession();
    reauthCache.clear(); // sign out
    reauthCache.clear(); // sign back into A
    const reauthEvents: string[] = [];
    const unsubReauthA = reauthCache.subscribe('user-a', (_e, reason) => { reauthEvents.push(reason); });
    const loadedBeforeAck = await reauthCache.load('user-a');
    assert.deepEqual(loadedBeforeAck.recipes.map(r => r.id), ['x'], 'pending Y excluded before ack');
    // Offline create from oldSessionA now settles for A:
    reauthPhase = 'after-ack';
    reauthCache.upsertRecipe('user-a', makeRecipe('y', 'Old Payload Y'), oldSessionA);
    assert.ok(reauthEvents.includes('invalidate'), 'same-account reauth must invalidate so mounted A revalidates');
    assert.deepEqual(reauthCache.getCached('user-a')?.recipes.map(r => r.id), ['x'], 'old session payload is not injected directly');
    const reconciledA = await reauthCache.load('user-a', { forceRefresh: true });
    assert.deepEqual(reconciledA.recipes.map(r => r.id), ['y', 'x'], 'fresh server read surfaces acknowledged Y');
    unsubReauthA();

    // Contrast with A -> B: late settlement from oldSessionA must NOT invalidate or touch B.
    reauthCache.clear(); // switch to B
    const bEvents: string[] = [];
    const unsubReauthB = reauthCache.subscribe('user-b', (_e, reason) => { bEvents.push(reason); });
    await reauthCache.load('user-b');
    bEvents.length = 0;
    reauthCache.upsertRecipe('user-a', makeRecipe('y2', 'Late A Payload'), oldSessionA);
    assert.deepEqual(bEvents, [], 'late A write must never notify or invalidate Account B');
    assert.equal(reauthCache.isFresh('user-b'), true);
    unsubReauthB();

    // 5w. Card import cross-session invalidation reconciles A -> sign out -> A while keeping A -> B isolated.
    reauthCache.clear(); // back to A
    const cardReauthEvents: string[] = [];
    const unsubCardA = reauthCache.subscribe('user-a', (_e, reason) => { cardReauthEvents.push(reason); });
    const oldCardSessionA = reauthCache.getSession();
    reauthCache.clear(); // sign out
    reauthCache.clear(); // sign back into A
    await reauthCache.load('user-a');
    cardReauthEvents.length = 0;
    reauthCache.invalidate('user-a', oldCardSessionA);
    assert.deepEqual(cardReauthEvents, ['invalidate'], 'cross-session card import invalidation reconciles same-account A');
    unsubCardA();

    reauthCache.clear(); // switch to B
    const cardBEvents: string[] = [];
    const unsubCardB = reauthCache.subscribe('user-b', (_e, reason) => { cardBEvents.push(reason); });
    await reauthCache.load('user-b');
    cardBEvents.length = 0;
    reauthCache.invalidate('user-a', oldCardSessionA);
    assert.deepEqual(cardBEvents, [], 'cross-session card import invalidation from A must never touch B');
    assert.equal(reauthCache.isFresh('user-b'), true);
    unsubCardB();

    // 5x. findMissingRecipeIds catches recipes deleted while AI generation was in flight
    //     while allowing generic meals with null/undefined recipeId.
    assert.deepEqual(
        findMissingRecipeIds(['x', null, undefined, 'y'], [makeRecipe('y', 'Kept Y')]),
        ['x'],
    );
    assert.deepEqual(
        findMissingRecipeIds([null, undefined, ''], [makeRecipe('y', 'Kept Y')]),
        [],
        'generic meals with no recipeId are always allowed',
    );
    assert.deepEqual(
        findMissingRecipeIds(['x'], null),
        ['x'],
        'cleared cache rejects referenced recipe IDs',
    );

    // 6. Invalidated empty cache MUST NOT suppress server-confirmed recipes when cache-derived retry returns fewer docs.
    let serverEmptyConfirm: Recipe[] = [];
    let cacheRetryDocs: Recipe[] = [];
    let callStep = 0;
    const staleEmptyCache = createRecipeCache({
        fetchAll: async () => {
            callStep += 1;
            if (callStep === 1) return { recipes: [], fromCache: true };
            if (callStep === 2) return { recipes: [], fromCache: true };
            return { recipes: cacheRetryDocs, fromCache: true };
        },
        confirmEmptyFromServer: async () => serverEmptyConfirm,
    });
    const initialEmpty = await staleEmptyCache.load('user-a');
    assert.deepEqual(initialEmpty, { recipes: [], completeness: 'complete', fromCache: false });
    staleEmptyCache.invalidate('user-a');
    serverEmptyConfirm = [makeRecipe('c1', 'Confirmed 1'), makeRecipe('c2', 'Confirmed 2')];
    cacheRetryDocs = [serverEmptyConfirm[0]];
    const afterAddConfirmed = await staleEmptyCache.load('user-a');
    assert.equal(afterAddConfirmed.completeness, 'partial');
    assert.deepEqual(afterAddConfirmed.recipes.map(r => r.id), ['c1', 'c2']);
    assert.deepEqual(staleEmptyCache.getCached('user-a')?.recipes.map(r => r.id), ['c1', 'c2']);
    assert.equal(staleEmptyCache.isFresh('user-a'), false);

    // Also when the second full fetch rejects:
    cache.clear();
    mode = 'found-docs-retry-fail';
    const confirmedFallback = await cache.load('user-a');
    assert.equal(confirmedFallback.completeness, 'partial');
    assert.deepEqual(confirmedFallback.recipes, singleCached);
    assert.equal(cache.isFresh('user-a'), false);
});

test('stale reads never return deleted/edited recipes to callers and cold account switches cancel superseded reads', async () => {
    const pending: Array<{ uid: string; resolve: (res: { recipes: Recipe[]; fromCache: boolean }) => void }> = [];

    const cache = createRecipeCache({
        now: () => 5_000,
        fetchAll: (uid) => new Promise((resolve) => {
            pending.push({ uid, resolve });
        }),
        confirmEmptyFromServer: async () => [],
    });

    // 1. Cold A -> B switch cancels A's in-flight read even when A resolves AFTER B.
    const coldA = cache.load('user-a');
    const coldB = cache.load('user-b');
    assert.equal(pending.length, 2);
    pending[1].resolve({ recipes: [makeRecipe('b1', 'User B Dish')], fromCache: false });
    const resB = await coldB;
    assert.deepEqual(resB.recipes.map(r => r.id), ['b1']);

    pending[0].resolve({ recipes: [makeRecipe('a1', 'User A Dish')], fromCache: false });
    await assert.rejects(coldA, (err) => isRecipeCacheCancelledError(err));
    assert.equal(cache.getCached('user-a'), null);
    assert.deepEqual(cache.getCached('user-b')?.recipes.map(r => r.id), ['b1']);

    // 2. Same-account mutation while a refresh is in flight: BOTH cache and returned result reflect deletion/patch.
    cache.clear();
    pending.length = 0;
    const init = cache.load('user-a');
    pending.shift()!.resolve({
        recipes: [
            makeRecipe('r1', 'Old Title', { isFavorite: false }),
            makeRecipe('r2', 'To Delete'),
        ],
        fromCache: false,
    });
    await init;

    const staleRefresh = cache.load('user-a', { forceRefresh: true });
    cache.patchRecipe('user-a', 'r1', { isFavorite: true, title: 'Updated Title' });
    cache.removeRecipe('user-a', 'r2');

    pending.shift()!.resolve({
        recipes: [
            makeRecipe('r1', 'Old Title', { isFavorite: false }),
            makeRecipe('r2', 'To Delete'),
        ],
        fromCache: false,
    });
    const refreshResult = await staleRefresh;
    assert.deepEqual(
        refreshResult.recipes.map(r => ({ id: r.id, title: r.title, isFavorite: r.isFavorite })),
        [{ id: 'r1', title: 'Updated Title', isFavorite: true }],
        'returned result of a superseded read must never re-introduce deleted or pre-edit recipes',
    );
    assert.deepEqual(
        cache.getCached('user-a')?.recipes.map(r => r.id),
        ['r1'],
    );

    // 3. Invalidate while refresh is in flight transparently retries once for fresh post-add server state.
    const invalidatedRefresh = cache.load('user-a', { forceRefresh: true });
    cache.invalidate('user-a');
    pending.shift()!.resolve({ recipes: [makeRecipe('r1', 'Before Add')], fromCache: false });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(pending.length, 1, 'invalidated in-flight refresh should automatically retry');
    pending.shift()!.resolve({
        recipes: [makeRecipe('r1', 'Updated Title'), makeRecipe('r3', 'Newly Added')],
        fromCache: false,
    });
    const postInvalidate = await invalidatedRefresh;
    assert.deepEqual(postInvalidate.recipes.map(r => r.id), ['r1', 'r3']);

    // 4. Explicit clear cancels any in-flight read cleanly — both resolved AND rejected (A -> sign out -> A).
    const beforeLogout = cache.load('user-a', { forceRefresh: true });
    cache.clear();
    const afterReLogin = cache.load('user-a');
    pending.shift()!.resolve({ recipes: [makeRecipe('stale', 'Pre-Logout')], fromCache: false });
    await assert.rejects(beforeLogout, (err) => isRecipeCacheCancelledError(err));
    pending.shift()!.resolve({ recipes: [makeRecipe('fresh', 'Post-Login')], fromCache: false });
    const freshRes = await afterReLogin;
    assert.deepEqual(freshRes.recipes.map(r => r.id), ['fresh']);

    // 5. Rejected read after clear() throws RecipeCacheCancelledError (not raw network error),
    //    and rejected read after local deletion returns the post-deletion cache (never stale pre-delete snapshot).
    let rejectPending!: (err: Error) => void;
    let seedOnce = true;
    const rejectCache = createRecipeCache({
        fetchAll: () => {
            if (seedOnce) {
                seedOnce = false;
                return Promise.resolve({
                    recipes: [makeRecipe('0', 'Keep'), makeRecipe('1', 'DeleteMe')],
                    fromCache: false,
                });
            }
            return new Promise((_resolve, reject) => {
                rejectPending = reject;
            });
        },
        confirmEmptyFromServer: async () => [],
    });
    await rejectCache.load('user-a');
    const failingAfterDelete = rejectCache.load('user-a', { forceRefresh: true });
    rejectCache.removeRecipe('user-a', '1');
    rejectPending(new Error('network blip'));
    const afterDeleteFailure = await failingAfterDelete;
    assert.deepEqual(afterDeleteFailure.recipes.map(r => r.id), ['0']);

    const failingAfterClear = rejectCache.load('user-a', { forceRefresh: true });
    rejectCache.clear();
    rejectPending(new Error('offline after logout'));
    await assert.rejects(failingAfterClear, (err) => isRecipeCacheCancelledError(err));

    assert.equal(DEFAULT_RECIPE_CACHE_TTL_MS, 30_000);
});

test('favorite tracker preserves confirmed state across rapid multi-click rejections and background refreshes', () => {
    const tracker = createFavoriteTracker();

    // 1. Confirmed false -> click 1 (true) -> click 2 (false) -> BOTH reject -> returns confirmed false (never true!).
    const w1 = tracker.start('r1', false, true);
    assert.equal(w1.value, true);
    const w2 = tracker.start('r1', true, false);
    assert.equal(w2.value, false);
    assert.equal(w1.settle(false), false);
    assert.equal(w2.settle(false), false);

    // 2. Out-of-order rejection: click 2 rejects before click 1, then click 1 rejects -> returns confirmed false.
    const o1 = tracker.start('r1', false, true);
    const o2 = tracker.start('r1', true, false);
    assert.equal(o2.settle(false), true, 'while click 1 is still pending, its optimistic true stands');
    assert.equal(o1.settle(false), false, 'once click 1 also rejects, returns confirmed false');

    // 3. Click 1 succeeds, click 2 rejects -> settles to confirmed true.
    const m1 = tracker.start('r1', false, true);
    const m2 = tracker.start('r1', true, false);
    assert.equal(m1.settle(true), false);
    assert.equal(m2.settle(false), true);

    // 4. Background refresh arriving while favorite toggle is pending preserves optimistic true.
    const bg = tracker.start('r1', false, true);
    const refreshed = tracker.apply([makeRecipe('r1', 'Pasta', { isFavorite: false }), makeRecipe('r2', 'Soup', { isFavorite: false })]);
    assert.equal(refreshed[0].isFavorite, true);
    assert.equal(refreshed[1].isFavorite, false);
    assert.equal(bg.settle(true), true);
    // After settling, tracker no longer overrides subsequent server snapshots.
    const afterSettle = tracker.apply([makeRecipe('r1', 'Pasta', { isFavorite: false })]);
    assert.equal(afterSettle[0].isFavorite, false);

    // 5. Across remounts (shared service tracker): write 1 (true) succeeds, write 2 (false) rejects
    //    -> preserves confirmed true and notifies mounted subscribers.
    let notifications = 0;
    const unsub = tracker.subscribe(() => { notifications += 1; });
    const mount1Write = tracker.start('r1', false, true);
    const mount2Write = tracker.start('r1', true, false);
    assert.equal(mount1Write.settle(true), false);
    assert.equal(mount2Write.settle(false), true, 'write 2 rollback must respect write 1 confirmation');
    assert.equal(notifications, 2);
    unsub();
});

test('recipe mutations and auth changes wire cache invalidation and cleanup without touching MealPlanner mount', () => {
    const authSrc = readFileSync(resolve('src/app/providers/auth-context.tsx'), 'utf8');
    const serviceSrc = readFileSync(resolve('src/features/recipes/recipeService.ts'), 'utf8');
    const importSrc = readFileSync(resolve('src/features/recipes/import/recipeImportService.ts'), 'utf8');
    const importPanelSrc = readFileSync(resolve('src/features/recipes/import/RecipeCardImportPanel.tsx'), 'utf8');
    const formSrc = readFileSync(resolve('src/features/recipes/components/RecipeForm.tsx'), 'utf8');
    const librarySrc = readFileSync(resolve('src/features/recipes/RecipeLibrary.tsx'), 'utf8');
    const pickerSrc = readFileSync(resolve('src/features/recipes/components/RecipePicker.tsx'), 'utf8');
    const plannerSrc = readFileSync(resolve('src/features/meal-planning/MealPlanner.tsx'), 'utf8');
    const wizardSrc = readFileSync(resolve('src/features/meal-planning/components/PlanGenerationWizard.tsx'), 'utf8');

    assert.match(authSrc, /clearAllRecipeCaches\(\)/);
    assert.match(authSrc, /recipe-cache-registry/, 'auth-context should import only the tiny registry on startup');
    assert.doesNotMatch(authSrc, /recipeService/, 'auth-context must not pull recipeService into the startup bundle');
    assert.match(serviceSrc, /registerRecipeCacheClear\(/);
    assert.match(serviceSrc, /classifyRecipeSnapshotPage\(/);
    assert.match(serviceSrc, /sharedRecipeCache\.upsertRecipe\(userId,/);
    assert.match(serviceSrc, /sharedRecipeCache\.invalidate\(userId,\s*startSession\)/);
    assert.match(serviceSrc, /sharedRecipeCache\.patchRecipe\(userId,\s*recipeId,\s*updateData,\s*startSession\)/);
    assert.match(serviceSrc, /sharedRecipeCache\.beginDelete\(userId,\s*recipeId,\s*startSession\)/);
    assert.match(serviceSrc, /subscribeRecipeCache\(/);
    assert.match(importSrc, /getRecipeCacheSession\(\)/);
    assert.match(importSrc, /upsertCachedRecipe\(uid,/);
    assert.match(importSrc, /options\?:\s*\{\s*deferInvalidate\?:\s*boolean;\s*expectedSession\?:\s*number\s*\}/, 'card import must accept batch expectedSession');
    assert.match(importSrc, /if \(!options\?\.deferInvalidate && needsRevalidate\)\s*\{[\s\S]*?invalidateRecipeCache\(uid,\s*startSession\)/);
    assert.match(importPanelSrc, /expectedSession:\s*startSession/, 'batch panel must forward original batch session to every card');
    assert.match(importPanelSrc, /if \(save && result\.needsRevalidate\)\s*\{[\s\S]*?invalidateRecipeCache\(uid,\s*startSession\)/);
    assert.match(plannerSrc, /ensureUserRecipes\(\{\s*forceRefresh:\s*true\s*\}\)/, 'AI plan generation must force-refresh recipes before calling AI');
    assert.match(plannerSrc, /findMissingRecipeIds\(/, 'MealPlanner must verify generated recipe IDs against current cache');
    assert.match(plannerSrc, /getMissingServerRecipeIds\(/, 'MealPlanner must verify generated recipe IDs against Firestore server');
    assert.match(importSrc, /deferInvalidate/, 'card import must support batch-coalesced invalidation');
    assert.match(importSrc, /uncertain:\s*!definiteNoWrite/, 'ambiguous card import failures must trigger invalidation');
    assert.match(importPanelSrc, /deferInvalidate:\s*true/, 'batch panel must coalesce collection refresh to once per batch');
    assert.match(formSrc, /getRecipeCacheSession\(\)/, 'RecipeForm must guard late onSaved callbacks by session');
    assert.match(librarySrc, /startOptimisticFavorite\(/, 'RecipeLibrary must use shared account-scoped favorite tracker');
    assert.match(librarySrc, /subscribeOptimisticFavorites\(/, 'RecipeLibrary must subscribe to settled favorites across remounts');
    assert.match(librarySrc, /subscribeRecipeCache\(/, 'RecipeLibrary must subscribe to account-scoped cache updates');
    assert.match(pickerSrc, /subscribeRecipeCache\(/, 'RecipePicker must subscribe to account-scoped cache updates');
    assert.match(plannerSrc, /subscribeRecipeCache\(/, 'MealPlanner must subscribe to account-scoped cache updates');
    assert.match(plannerSrc, /gapSolverOpenRef\.current/, 'MealPlanner must revalidate active Magic Suggest on cache invalidation');
    assert.match(plannerSrc, /isCurrentGeneration/, 'MealPlanner lazy generation must not overwrite newer manual drafts');
    assert.match(plannerSrc, /activeGenerationIdRef/, 'MealPlanner busy ownership must be separated from draft cancellation');
    assert.equal(
        (plannerSrc.match(/<PlanGenerationWizard[\s\S]*?onClose=\{handleCloseWizard\}[\s\S]*?isGenerating=\{isGeneratingPlan\}/g) ?? []).length,
        2,
        'both empty-week and populated-week PlanGenerationWizard renders must wire handleCloseWizard and isGenerating',
    );
    assert.match(plannerSrc, /cached && cached\.recipes\.length > 0 && !forceRefresh/, 'MealPlanner must show loading for stale empty cache');
    assert.match(wizardSrc, /isGenerating/, 'PlanGenerationWizard must disable conflicting actions while generating');
    assert.doesNotMatch(plannerSrc, /\bgetRecipes\(/, 'MealPlanner must not call uncached getRecipes eagerly on mount');
    assert.match(plannerSrc, /recipeSessionRef/);
});
