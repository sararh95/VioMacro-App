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
    /** Document IDs read from pages where `snapshot.metadata.fromCache === false`. */
    serverConfirmedIds?: ReadonlySet<string>;
}

export interface RecipeCacheFetcher {
    fetchAll: (uid: string) => Promise<RecipeFetchResponse>;
    /**
     * Server confirmation when `fetchAll` returns empty, distinguishing a
     * genuinely empty library from an unread offline Firestore cache (R3).
     * Returning `[]` confirms empty; returning docs confirms non-empty (first page).
     */
    confirmEmptyFromServer: (uid: string) => Promise<Recipe[]>;
    now?: () => number;
    freshTtlMs?: number;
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
        if (!entry || entry.uid !== uid) return;
        entry = {
            ...entry,
            recipes: entry.recipes.filter((recipe) => recipe.id !== recipeId),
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
            let serverConfirmedIds: ReadonlySet<string> | undefined;
            try {
                const firstRead = await deps.fetchAll(uid);
                recipes = firstRead.recipes;
                completeness = firstRead.fromCache ? 'partial' : 'complete';
                serverConfirmedIds = firstRead.serverConfirmedIds;

                if (recipes.length === 0) {
                    const confirmed = await deps.confirmEmptyFromServer(uid);
                    if (confirmed.length === 0) {
                        recipes = [];
                        completeness = 'complete';
                        serverConfirmedIds = new Set();
                    } else {
                        const confirmedIds = new Set(confirmed.map(r => r.id).filter((id): id is string => Boolean(id)));
                        try {
                            const retryRead = await deps.fetchAll(uid);
                            if (!retryRead.fromCache) {
                                recipes = retryRead.recipes;
                                completeness = 'complete';
                                serverConfirmedIds = retryRead.serverConfirmedIds;
                            } else if (retryRead.recipes.length >= confirmed.length) {
                                recipes = retryRead.recipes;
                                completeness = 'partial';
                                serverConfirmedIds = retryRead.serverConfirmedIds ?? confirmedIds;
                            } else {
                                recipes = confirmed;
                                completeness = 'partial';
                                serverConfirmedIds = confirmedIds;
                            }
                        } catch {
                            recipes = confirmed;
                            completeness = 'partial';
                            serverConfirmedIds = confirmedIds;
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

            // Never downgrade an existing populated complete cache entry with a
            // smaller cache-derived offline partial subset — even after
            // invalidation (keep `entry.stale` intact so the next online open
            // still revalidates from the server). When some pages ARE server-
            // confirmed (mixed pagination), merge those server-confirmed updates
            // into the complete collection so updated macros/titles are never lost.
            if (
                completeness === 'partial' &&
                entry &&
                entry.uid === uid &&
                entry.completeness === 'complete' &&
                entry.recipes.length > 0 &&
                (!entry.stale || entry.recipes.length >= recipes.length)
            ) {
                if (serverConfirmedIds && serverConfirmedIds.size > 0) {
                    const confirmedById = new Map<string, Recipe>();
                    const newConfirmed: Recipe[] = [];
                    const existingIds = new Set(entry.recipes.map(r => r.id).filter((id): id is string => Boolean(id)));
                    for (const recipe of recipes) {
                        if (!recipe.id || !serverConfirmedIds.has(recipe.id)) continue;
                        confirmedById.set(recipe.id, recipe);
                        if (!existingIds.has(recipe.id)) newConfirmed.push(recipe);
                    }
                    if (confirmedById.size > 0) {
                        const merged = [
                            ...newConfirmed,
                            ...entry.recipes.map((existing) =>
                                existing.id && confirmedById.has(existing.id)
                                    ? confirmedById.get(existing.id)!
                                    : existing,
                            ),
                        ];
                        entry = {
                            ...entry,
                            recipes: merged,
                            stale: true,
                            generation: startGeneration,
                        };
                    }
                }
                return {
                    recipes: entry.recipes,
                    completeness: 'complete',
                    fromCache: true,
                };
            }

            entry = {
                uid,
                recipes,
                completeness,
                stale: false,
                generation: startGeneration,
                updatedAt: now(),
            };

            return { recipes, completeness, fromCache: false };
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
        isFresh,
        load,
        invalidate,
        clear,
        patchRecipe,
        removeRecipe,
    };
}
