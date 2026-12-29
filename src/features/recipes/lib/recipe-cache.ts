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

export interface RecipeCacheFetcher {
    fetchAll: (uid: string) => Promise<Recipe[]>;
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

/**
 * Memory-only, account-scoped recipe cache with explicit completeness states,
 * in-flight request deduplication, and generation guards so late reads never
 * overwrite fresher local writes or leak across accounts (AUD-015, G-D, R3).
 */
export function createRecipeCache(deps: RecipeCacheFetcher) {
    const now = deps.now ?? (() => Date.now());
    const freshTtlMs = deps.freshTtlMs ?? DEFAULT_RECIPE_CACHE_TTL_MS;

    let entry: RecipeCacheEntry | null = null;
    let generation = 0;
    let inFlight: {
        uid: string;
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
        generation += 1;
        entry = null;
        inFlight = null;
    }

    function invalidate(uid?: string): void {
        if (uid && entry && entry.uid !== uid) return;
        generation += 1;
        if (entry) {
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
        entry = {
            ...entry,
            recipes: changed ? nextRecipes : entry.recipes,
            generation,
            updatedAt: now(),
        };
    }

    function removeRecipe(uid: string, recipeId: string): void {
        if (!uid || !recipeId) return;
        generation += 1;
        if (inFlight && inFlight.uid === uid) {
            inFlight = null;
        }
        if (!entry || entry.uid !== uid) return;
        entry = {
            ...entry,
            recipes: entry.recipes.filter((recipe) => recipe.id !== recipeId),
            generation,
            updatedAt: now(),
        };
    }

    async function load(uid: string, options: { forceRefresh?: boolean } = {}): Promise<RecipeLoadResult> {
        if (!uid) {
            return { recipes: [], completeness: 'complete', fromCache: false };
        }

        // Enforce single active account in memory so switching accounts immediately
        // drops the previous account's recipes (AUD-015).
        if (entry && entry.uid !== uid) {
            clear();
        }

        const forceRefresh = options.forceRefresh === true;
        if (!forceRefresh && isFresh(uid) && entry) {
            return {
                recipes: entry.recipes,
                completeness: entry.completeness,
                fromCache: true,
            };
        }

        if (inFlight && inFlight.uid === uid && inFlight.generation === generation) {
            return inFlight.promise;
        }

        const startGeneration = generation;
        const request = (async (): Promise<RecipeLoadResult> => {
            let recipes = await deps.fetchAll(uid);
            let completeness: RecipeCacheCompleteness = 'complete';

            if (recipes.length === 0) {
                const confirmed = await deps.confirmEmptyFromServer(uid);
                if (confirmed.length > 0) {
                    try {
                        recipes = await deps.fetchAll(uid);
                        completeness = 'complete';
                    } catch {
                        recipes = confirmed;
                        completeness = 'partial';
                    }
                }
            }

            if (generation === startGeneration) {
                entry = {
                    uid,
                    recipes,
                    completeness,
                    stale: false,
                    generation: startGeneration,
                    updatedAt: now(),
                };
            }

            return { recipes, completeness, fromCache: false };
        })();

        const tracked = { uid, generation: startGeneration, promise: request };
        inFlight = tracked;
        void request.finally(() => {
            if (inFlight === tracked) {
                inFlight = null;
            }
        }).catch(() => {
            // Caller handles the rejection on `request`.
        });

        return request;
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
