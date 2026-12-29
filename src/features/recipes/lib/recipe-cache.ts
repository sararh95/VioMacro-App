import type { Recipe } from '../recipeService';

export type RecipeCacheCompleteness = 'complete' | 'partial';

export interface RecipeCacheEntry {
    uid: string;
    recipes: Recipe[];
    completeness: RecipeCacheCompleteness;
    stale: boolean;
    generation: number;
    updatedAt: number;
}

export interface RecipeLoadResult {
    recipes: Recipe[];
    completeness: RecipeCacheCompleteness;
    fromCache: boolean;
}

export interface RecipeFetchResponse {
    recipes: Recipe[];
    /** True when any page came from Firestore's local cache instead of the server. */
    fromCache: boolean;
    /** True when any page or document contains uncommitted local Firestore writes. */
    hasPendingWrites?: boolean;
    /** Document IDs read from pages where `fromCache === false` and `hasPendingWrites === false`. */
    serverConfirmedIds?: ReadonlySet<string>;
    /** Document IDs whose metadata explicitly reports `hasPendingWrites === true`. */
    pendingWriteIds?: ReadonlySet<string>;
}

export interface RecipeCacheFetcher {
    fetchAll: (uid: string) => Promise<RecipeFetchResponse>;
    /**
     * Server confirmation when `fetchAll` returns empty, distinguishing a
     * genuinely empty library from an unread offline Firestore cache (R3).
     * Returning `[]` confirms empty; returning docs confirms non-empty (first page).
     */
    confirmEmptyFromServer: (uid: string) => Promise<Recipe[] | RecipeFetchResponse>;
    now?: () => number;
    freshTtlMs?: number;
}

export interface RecipeSnapshotLike {
    metadata?: { fromCache?: boolean; hasPendingWrites?: boolean };
    docs: ReadonlyArray<{
        id: string;
        metadata?: { hasPendingWrites?: boolean };
        data: () => Record<string, unknown>;
    }>;
}

/**
 * Classify a Firestore query snapshot page at per-document granularity so one
 * pending write on a page never hides unrelated committed recipes on that page,
 * while still marking the overall read unconfirmed (`hasPendingWrites: true`).
 */
export function classifyRecipeSnapshotPage(snapshot: RecipeSnapshotLike): RecipeFetchResponse {
    const pageFromCache = Boolean(snapshot.metadata?.fromCache);
    const pagePending = Boolean(snapshot.metadata?.hasPendingWrites);
    let hasPendingWrites = pagePending;
    const serverConfirmedIds = new Set<string>();
    const pendingWriteIds = new Set<string>();
    const recipes: Recipe[] = [];

    for (const doc of snapshot.docs) {
        const hasDocMetadata = typeof doc.metadata?.hasPendingWrites === 'boolean';
        const docPending = hasDocMetadata ? Boolean(doc.metadata!.hasPendingWrites) : pagePending;
        if (docPending) {
            hasPendingWrites = true;
            pendingWriteIds.add(doc.id);
        } else if (!pageFromCache) {
            serverConfirmedIds.add(doc.id);
        }
        recipes.push({ id: doc.id, ...doc.data() } as Recipe);
    }

    return {
        recipes,
        fromCache: pageFromCache,
        hasPendingWrites,
        serverConfirmedIds,
        pendingWriteIds,
    };
}

export const DEFAULT_RECIPE_CACHE_TTL_MS = 30_000;

export class RecipeCacheCancelledError extends Error {
    constructor(message = 'Recipe cache request was superseded by an account change.') {
        super(message);
        this.name = 'RecipeCacheCancelledError';
    }
}

export function isRecipeCacheCancelledError(error: unknown): error is RecipeCacheCancelledError {
    return error instanceof RecipeCacheCancelledError;
}

const registeredClears = new Set<() => void>();

export function registerRecipeCacheClear(clearFn: () => void): () => void {
    registeredClears.add(clearFn);
    return () => { registeredClears.delete(clearFn); };
}

export function clearAllRecipeCaches(): void {
    for (const clearFn of registeredClears) {
        clearFn();
    }
}

const MAX_MUTATION_RETRIES = 2;

/**
 * Memory-only, account-scoped recipe cache with explicit completeness states,
 * in-flight request deduplication, session isolation, and generation guards so
 * superseded reads never overwrite fresher local writes, leak across accounts,
 * or return obsolete data to callers (AUD-015, G-D, R3).
 */
export function createRecipeCache(deps: RecipeCacheFetcher) {
    const now = deps.now ?? (() => Date.now());
    const freshTtlMs = deps.freshTtlMs ?? DEFAULT_RECIPE_CACHE_TTL_MS;

    let activeUid: string | null = null;
    let sessionId = 0;
    let entry: RecipeCacheEntry | null = null;
    /** Individually server-confirmed records retained across partial refreshes until full server sync or deletion. */
    const confirmedRecords = new Map<string, Recipe>();
    let generation = 0;
    let inFlight: {
        uid: string;
        sessionId: number;
        generation: number;
        promise: Promise<RecipeLoadResult>;
    } | null = null;

    function getCached(uid: string): RecipeCacheEntry | null {
        if (!uid || !entry || entry.uid !== uid) return null;
        return entry;
    }

    function isFresh(uid: string): boolean {
        const current = getCached(uid);
        if (!current || current.completeness !== 'complete' || current.stale) return false;
        return now() - current.updatedAt < freshTtlMs;
    }

    function clear(): void {
        sessionId += 1;
        generation += 1;
        activeUid = null;
        entry = null;
        confirmedRecords.clear();
        inFlight = null;
    }

    function invalidate(uid?: string): void {
        if (uid && activeUid !== null && activeUid !== uid) return;
        generation += 1;
        if (entry && (!uid || entry.uid === uid)) {
            // Mark stale so the next view still renders immediately while revalidating,
            // and never lets an in-flight read from an earlier generation overwrite it.
            entry = { ...entry, stale: true, generation };
        }
        if (inFlight && (!uid || inFlight.uid === uid)) {
            inFlight = null;
        }
    }

    function patchRecipe(uid: string, recipeId: string, updates: Partial<Recipe>): void {
        if (!uid || !recipeId) return;
        if (activeUid !== null && activeUid !== uid) return;
        generation += 1;
        if (inFlight && inFlight.uid === uid) {
            inFlight = null;
        }
        if (confirmedRecords.has(recipeId)) {
            confirmedRecords.set(recipeId, { ...confirmedRecords.get(recipeId)!, ...updates });
        }
        if (!entry || entry.uid !== uid) return;
        let changed = false;
        const nextRecipes = entry.recipes.map((recipe) => {
            if (recipe.id !== recipeId) return recipe;
            changed = true;
            return { ...recipe, ...updates };
        });
        // Preserve `updatedAt` from the last complete server read so repeated
        // individual patches never postpone collection revalidation indefinitely.
        entry = {
            ...entry,
            recipes: changed ? nextRecipes : entry.recipes,
            generation,
        };
    }

    function removeRecipe(uid: string, recipeId: string): void {
        if (!uid || !recipeId) return;
        if (activeUid !== null && activeUid !== uid) return;
        generation += 1;
        if (inFlight && inFlight.uid === uid) {
            inFlight = null;
        }
        confirmedRecords.delete(recipeId);
        if (!entry || entry.uid !== uid) return;
        entry = {
            ...entry,
            recipes: entry.recipes.filter((recipe) => recipe.id !== recipeId),
            generation,
        };
    }

    function getSession(): number {
        return sessionId;
    }

    /**
     * Upsert a server-confirmed recipe (e.g. from card import read-back) into
     * the cached collection while keeping `stale: true` so the next online open
     * still revalidates full ordering and completeness.
     *
     * Discards superseded callbacks from a previous account or auth session so
     * a late import can never clear or overwrite another account's cache.
     */
    function upsertRecipe(uid: string, recipe: Recipe, expectedSession?: number): void {
        if (!uid || !recipe.id) return;
        if (expectedSession !== undefined && sessionId !== expectedSession) return;
        if (activeUid !== null && activeUid !== uid) return;
        activeUid = uid;
        generation += 1;
        if (inFlight && inFlight.uid === uid) {
            inFlight = null;
        }
        confirmedRecords.set(recipe.id, recipe);
        if (!entry || entry.uid !== uid) {
            entry = {
                uid,
                recipes: [recipe],
                completeness: 'partial',
                stale: true,
                generation,
                updatedAt: 0,
            };
            return;
        }
        const exists = entry.recipes.some((existing) => existing.id === recipe.id);
        const nextRecipes = exists
            ? entry.recipes.map((existing) => (existing.id === recipe.id ? recipe : existing))
            : [recipe, ...entry.recipes];
        entry = {
            ...entry,
            recipes: nextRecipes,
            stale: true,
            generation,
        };
    }

    async function loadAttempt(
        uid: string,
        forceRefresh: boolean,
        retriesRemaining: number,
    ): Promise<RecipeLoadResult> {
        // Enforce single active account in memory even while cold (inFlight only),
        // so switching accounts immediately supersedes any in-flight read (AUD-015).
        if (activeUid !== null && activeUid !== uid) {
            clear();
        }
        activeUid = uid;

        if (!forceRefresh && isFresh(uid) && entry) {
            return {
                recipes: entry.recipes,
                completeness: entry.completeness,
                fromCache: true,
            };
        }

        if (
            inFlight &&
            inFlight.uid === uid &&
            inFlight.sessionId === sessionId &&
            inFlight.generation === generation
        ) {
            return inFlight.promise;
        }

        const startSession = sessionId;
        const startGeneration = generation;

        const request = (async (): Promise<RecipeLoadResult> => {
            let recipes: Recipe[];
            let completeness: RecipeCacheCompleteness;
            let readHasPendingWrites = false;
            const pendingWriteIds = new Set<string>();
            const serverConfirmedById = new Map<string, Recipe>();
            const recordServerConfirmed = (list: readonly Recipe[], confirmedIds?: ReadonlySet<string>) => {
                if (!confirmedIds || confirmedIds.size === 0) return;
                for (const r of list) {
                    if (r.id && confirmedIds.has(r.id)) {
                        serverConfirmedById.set(r.id, r);
                    }
                }
            };
            const recordPending = (res: RecipeFetchResponse) => {
                if (res.hasPendingWrites) readHasPendingWrites = true;
                if (res.pendingWriteIds) {
                    for (const id of res.pendingWriteIds) pendingWriteIds.add(id);
                }
            };

            try {
                const firstRead = await deps.fetchAll(uid);
                recipes = firstRead.recipes;
                recordPending(firstRead);
                const firstUnconfirmed = firstRead.fromCache || firstRead.hasPendingWrites === true;
                completeness = firstUnconfirmed ? 'partial' : 'complete';
                if (!firstUnconfirmed) {
                    for (const r of recipes) {
                        if (r.id) serverConfirmedById.set(r.id, r);
                    }
                } else {
                    recordServerConfirmed(recipes, firstRead.serverConfirmedIds);
                }

                if (recipes.length === 0) {
                    const rawConfirmed = await deps.confirmEmptyFromServer(uid);
                    const confirmed = Array.isArray(rawConfirmed) ? rawConfirmed : rawConfirmed.recipes;
                    const confirmPending = !Array.isArray(rawConfirmed) && rawConfirmed.hasPendingWrites === true;
                    if (!Array.isArray(rawConfirmed)) recordPending(rawConfirmed);
                    const confirmIds = Array.isArray(rawConfirmed)
                        ? new Set(confirmed.map(r => r.id).filter((id): id is string => Boolean(id)))
                        : rawConfirmed.serverConfirmedIds;
                    if (confirmed.length === 0) {
                        recipes = [];
                        completeness = confirmPending ? 'partial' : 'complete';
                    } else {
                        if (confirmIds) {
                            recordServerConfirmed(confirmed, confirmIds);
                        } else if (!confirmPending) {
                            for (const r of confirmed) {
                                if (r.id) serverConfirmedById.set(r.id, r);
                            }
                        }
                        try {
                            const retryRead = await deps.fetchAll(uid);
                            recordPending(retryRead);
                            const retryUnconfirmed = retryRead.fromCache || retryRead.hasPendingWrites === true;
                            if (!retryUnconfirmed) {
                                recipes = retryRead.recipes;
                                completeness = 'complete';
                                readHasPendingWrites = false;
                                pendingWriteIds.clear();
                                serverConfirmedById.clear();
                                for (const r of recipes) {
                                    if (r.id) serverConfirmedById.set(r.id, r);
                                }
                            } else {
                                recordServerConfirmed(retryRead.recipes, retryRead.serverConfirmedIds);
                                const mergedPartial: Recipe[] = [];
                                const seenIds = new Set<string>();
                                for (const r of confirmed) {
                                    const authoritative = r.id ? (serverConfirmedById.get(r.id) ?? r) : r;
                                    if (authoritative.id) seenIds.add(authoritative.id);
                                    mergedPartial.push(authoritative);
                                }
                                for (const r of retryRead.recipes) {
                                    if (r.id && seenIds.has(r.id)) continue;
                                    const authoritative = r.id ? (serverConfirmedById.get(r.id) ?? r) : r;
                                    if (authoritative.id) seenIds.add(authoritative.id);
                                    mergedPartial.push(authoritative);
                                }
                                recipes = mergedPartial;
                                completeness = 'partial';
                            }
                        } catch {
                            recipes = confirmed;
                            completeness = 'partial';
                        }
                    }
                }
            } catch (error) {
                if (sessionId !== startSession || activeUid !== uid) {
                    throw new RecipeCacheCancelledError();
                }
                if (generation !== startGeneration && entry && entry.uid === uid && !entry.stale) {
                    return {
                        recipes: entry.recipes,
                        completeness: entry.completeness,
                        fromCache: true,
                    };
                }
                throw error;
            }

            // Account switched or cache cleared while this read was in flight:
            // never cache and never return another account's stale recipes.
            if (sessionId !== startSession || activeUid !== uid) {
                throw new RecipeCacheCancelledError();
            }

            // Same account mutated locally while this read was in flight:
            // never overwrite the cache AND never return obsolete pre-mutation data.
            if (generation !== startGeneration) {
                if (entry && entry.uid === uid && !entry.stale) {
                    return {
                        recipes: entry.recipes,
                        completeness: entry.completeness,
                        fromCache: true,
                    };
                }
                if (retriesRemaining > 0) {
                    return loadAttempt(uid, true, retriesRemaining - 1);
                }
                throw new RecipeCacheCancelledError('Recipe cache read was superseded by newer local changes.');
            }

            // Full, clean server read: authoritative replacement for the entire collection.
            if (completeness === 'complete') {
                confirmedRecords.clear();
                for (const r of recipes) {
                    if (r.id) confirmedRecords.set(r.id, r);
                }
                entry = {
                    uid,
                    recipes,
                    completeness: 'complete',
                    stale: false,
                    generation: startGeneration,
                    updatedAt: now(),
                };
                return { recipes, completeness: 'complete', fromCache: false };
            }

            // Partial read (fromCache and/or hasPendingWrites):
            // 1. Update individually confirmed records from any server-confirmed docs in this read.
            for (const [id, recipe] of serverConfirmedById) {
                confirmedRecords.set(id, recipe);
            }

            // 2. Build merged committed collection without ever storing uncommitted pending creations
            //    and without ever losing individually confirmed records or an existing complete list.
            const isUncommitted = (recipe: Recipe): boolean => {
                if (!recipe.id) return readHasPendingWrites;
                if (serverConfirmedById.has(recipe.id)) return false;
                if (pendingWriteIds.has(recipe.id)) return true;
                if (pendingWriteIds.size > 0) return false;
                return readHasPendingWrites;
            };

            const existingList = entry && entry.uid === uid ? entry.recipes : [];
            const existingIds = new Set(existingList.map(r => r.id).filter((id): id is string => Boolean(id)));
            const addedIds = new Set<string>();
            const merged: Recipe[] = [];

            // Prepend newly confirmed records not yet in existingList.
            for (const [id, recipe] of confirmedRecords) {
                if (!existingIds.has(id)) {
                    merged.push(recipe);
                    addedIds.add(id);
                }
            }
            // Keep existing collection in order, upgrading any ID that has a newer confirmed record.
            for (const existing of existingList) {
                if (existing.id) {
                    if (addedIds.has(existing.id)) continue;
                    addedIds.add(existing.id);
                    merged.push(confirmedRecords.get(existing.id) ?? existing);
                } else {
                    merged.push(existing);
                }
            }
            // Append committed (non-pending) docs from this partial read that weren't already present.
            for (const recipe of recipes) {
                if (isUncommitted(recipe)) continue;
                if (recipe.id) {
                    if (addedIds.has(recipe.id)) continue;
                    addedIds.add(recipe.id);
                    merged.push(confirmedRecords.get(recipe.id) ?? recipe);
                } else {
                    merged.push(recipe);
                }
            }

            const nextCompleteness: RecipeCacheCompleteness =
                entry && entry.uid === uid && entry.completeness === 'complete' && entry.recipes.length > 0
                    ? 'complete'
                    : 'partial';

            if (merged.length > 0 || (entry && entry.uid === uid)) {
                entry = {
                    uid,
                    recipes: merged,
                    completeness: nextCompleteness,
                    stale: true,
                    generation: startGeneration,
                    updatedAt: entry && entry.uid === uid ? entry.updatedAt : now(),
                };
            }

            return {
                recipes: merged,
                completeness: nextCompleteness,
                fromCache: Boolean(entry && entry.uid === uid && existingList.length > 0),
            };
        })();

        const tracked = { uid, sessionId: startSession, generation: startGeneration, promise: request };
        inFlight = tracked;
        void request.finally(() => {
            if (inFlight === tracked) {
                inFlight = null;
            }
        }).catch(() => {
            // Caller handles rejection on `request`.
        });

        return request;
    }

    async function load(uid: string, options: { forceRefresh?: boolean } = {}): Promise<RecipeLoadResult> {
        if (!uid) {
            return { recipes: [], completeness: 'complete', fromCache: false };
        }
        return loadAttempt(uid, options.forceRefresh === true, MAX_MUTATION_RETRIES);
    }

    return {
        getCached,
        getSession,
        isFresh,
        load,
        invalidate,
        clear,
        patchRecipe,
        removeRecipe,
        upsertRecipe,
    };
}
