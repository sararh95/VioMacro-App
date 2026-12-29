import { getDoc, getDocs, addDoc, updateDoc, deleteDoc, query, where, orderBy, Timestamp, limit, startAfter, type QueryDocumentSnapshot } from 'firebase/firestore';
import { ref, uploadBytes, getDownloadURL, deleteObject, type StorageReference } from 'firebase/storage';
import { db, storage } from '../../services/firebase/firebase';
import { recipeAssetStoragePath, recipeDoc, recipesCollection } from '../../services/firebase/paths';
import { getDocFromServer, getDocsFromServer } from 'firebase/firestore';
import { buildRecipeAssetMetadata, RECIPE_ASSET_CACHE_CONTROL } from './lib/recipe-grid-filter';
import {
    classifyRecipeSnapshotPage,
    createRecipeCache,
    isRecipeCacheCancelledError,
    RecipeCacheCancelledError,
    type RecipeCacheEntry,
    type RecipeCacheListener,
    type RecipeLoadResult,
} from './lib/recipe-cache';
import { createFavoriteTracker } from './lib/favorite-tracker';
import { registerRecipeCacheClear } from './lib/recipe-cache-registry';

export { buildRecipeAssetMetadata, isRecipeCacheCancelledError, RECIPE_ASSET_CACHE_CONTROL };
export type { RecipeCacheEntry, RecipeLoadResult };

export interface Ingredient {
    item: string;
    quantity: string; // "0.5", "1", "1/2"
    unit: string;
    altQuantity?: string;
    altUnit?: string;
    swaps?: string[];
    group?: string;
    note?: string;
    scale?: 'batch' | 'portion' | 'none';
    // Legacy support
    amount?: string;
}

export interface RecipeCard {
    id: string;
    title: string;
    description?: string;
    headnote?: string;
    mealType?: Recipe['mealType'];
    tags?: string[];
    servings?: number;
    servingNote?: string;
    nutritionHeading?: string;
    status?: string;
    sourceRecord?: string;
    batchKind?: 'fixed' | 'base';
    times?: {
        prepMinutes?: number;
        cookMinutes?: number;
        restMinutes?: number;
        totalMinutes?: number;
        activeMinutes?: number;
        firstServingMinutes?: number;
        includesMarinating?: boolean;
        timesAreEstimates?: boolean;
        summary?: string;
        note?: string;
    };
    ingredients?: Ingredient[];
    instructions?: { step: string; timer?: number }[];
    doAhead?: string[];
    notes?: {
        tips?: string[];
        whyItWorks?: string[];
        storage?: string[];
        safety?: string[];
        nutrition?: string;
    };
    nutritionPerServing?: {
        calories?: number;
        protein?: number;
        carbs?: number;
        fat?: number;
        fiber?: number | null;
        sugars?: number | null;
        saturatedFat?: number | null;
        sodium?: number | null;
        atLeast?: string[];
        sureness?: string;
    };
}

export interface Recipe {
    id?: string;
    title: string;
    mealType: 'breakfast' | 'lunch' | 'dinner' | 'snack' | 'smoothie';
    tags: string[];
    folders: string[];
    ingredients?: Ingredient[];
    instructions?: { step: string; timer?: number }[];
    imageUrl: string;
    description?: string;
    cookTime: number;
    servings: number;
    calories: number;
    protein: number;
    carbs: number;
    fat: number;
    isFavorite?: boolean;
    source?: 'created' | 'imported';
    createdAt?: Timestamp;
    updatedAt?: Timestamp;
    originalAssetUrl?: string; // URL of the PDF or image used for parsing
    originalAssetPath?: string; // Storage path for cleanup
    originalAssetType?: 'image' | 'pdf';
    card?: RecipeCard;
    micronutrients?: {
        vitaminA?: number;
        vitaminC?: number;
        calcium?: number;
        iron?: number;
    };
}

export function consumeDevFailure(key: string): boolean {
    if (!import.meta.env.DEV || typeof window === 'undefined') return false;

    const storageKey = `viomacro:e2e:fail:${key}`;
    const value = window.sessionStorage.getItem(storageKey);
    if (!value) return false;

    if (value === 'once') {
        window.sessionStorage.removeItem(storageKey);
    }

    return value === 'once' || value === 'always';
}

/**
 * Strip `id` before writing a recipe document.
 *
 * AUD-036: the parameter types say Omit<Recipe,'id'>, but TypeScript does not
 * remove excess properties at runtime -- a caller passing a full Recipe object
 * sent `id` as a document FIELD. isValidRecipe() in firestore.rules uses
 * hasOnly() and does not list `id`, so the write was rejected and the user saw
 * a generic permission error for an otherwise valid save.
 */
function withoutId<T extends { id?: string }>(value: T): Omit<T, 'id'> {
    const copy = { ...value };
    delete copy.id;
    return copy;
}

/**
 * G-D: a page size, not a ceiling. AUD-029 stopped at 500 recipes, which
 * silently hid every older recipe from the library, search, the picker and
 * grocery lists. A library smaller than one page still costs one query, the
 * same reads as before; larger libraries are read page by page.
 */
export const RECIPE_PAGE_SIZE = 500;

export async function getRecipesWithMetadata(userId: string): Promise<{
    recipes: Recipe[];
    fromCache: boolean;
    hasPendingWrites: boolean;
    serverConfirmedIds: Set<string>;
    pendingWriteIds: Set<string>;
}> {
    const recipesRef = recipesCollection(db, userId);
    const recipes: Recipe[] = [];
    const serverConfirmedIds = new Set<string>();
    const pendingWriteIds = new Set<string>();
    let fromCache = false;
    let hasPendingWrites = false;
    let cursor: QueryDocumentSnapshot | undefined;
    for (;;) {
        // A snapshot cursor also orders by document id, so recipes sharing a
        // createdAt are neither skipped nor repeated across pages.
        const page = cursor
            ? query(recipesRef, orderBy('createdAt', 'desc'), startAfter(cursor), limit(RECIPE_PAGE_SIZE))
            : query(recipesRef, orderBy('createdAt', 'desc'), limit(RECIPE_PAGE_SIZE));
        const snapshot = await getDocs(page);
        const classified = classifyRecipeSnapshotPage(snapshot);
        if (classified.fromCache) fromCache = true;
        if (classified.hasPendingWrites) hasPendingWrites = true;
        classified.serverConfirmedIds?.forEach(id => serverConfirmedIds.add(id));
        classified.pendingWriteIds?.forEach(id => pendingWriteIds.add(id));
        recipes.push(...classified.recipes);
        if (snapshot.docs.length < RECIPE_PAGE_SIZE) {
            return { recipes, fromCache, hasPendingWrites, serverConfirmedIds, pendingWriteIds };
        }
        cursor = snapshot.docs[snapshot.docs.length - 1];
    }
}

export async function getRecipes(userId: string): Promise<Recipe[]> {
    const { recipes } = await getRecipesWithMetadata(userId);
    return recipes;
}

const sharedRecipeCache = createRecipeCache({
    fetchAll: (uid) => getRecipesWithMetadata(uid),
    confirmEmptyFromServer: async (uid) => {
        const confirmation = await getDocsFromServer(query(
            recipesCollection(db, uid),
            orderBy('createdAt', 'desc'),
            limit(RECIPE_PAGE_SIZE),
        ));
        return classifyRecipeSnapshotPage(confirmation);
    },
});
const sharedFavoriteTracker = createFavoriteTracker();
registerRecipeCacheClear(() => {
    sharedRecipeCache.clear();
    sharedFavoriteTracker.clear();
});

export function getCachedRecipes(userId: string): RecipeCacheEntry | null {
    return sharedRecipeCache.getCached(userId);
}

export function getRecipeCacheSession(): number {
    return sharedRecipeCache.getSession();
}

export function isRecipeCacheFresh(userId: string): boolean {
    return sharedRecipeCache.isFresh(userId);
}

export function loadCachedRecipes(
    userId: string,
    options?: { forceRefresh?: boolean; expectedSession?: number },
): Promise<RecipeLoadResult> {
    return sharedRecipeCache.load(userId, options);
}

export function invalidateRecipeCache(userId?: string, expectedSession?: number): void {
    sharedRecipeCache.invalidate(userId, expectedSession);
}

export function upsertCachedRecipe(userId: string, recipe: Recipe, expectedSession?: number): void {
    sharedRecipeCache.upsertRecipe(userId, recipe, expectedSession);
}

export function clearRecipeCache(): void {
    sharedRecipeCache.clear();
    sharedFavoriteTracker.clear();
}

export function subscribeRecipeCache(
    userId: string,
    listener: RecipeCacheListener,
): () => void {
    return sharedRecipeCache.subscribe(userId, listener);
}

export function startOptimisticFavorite(
    recipeId: string,
    currentValue: boolean,
    nextValue: boolean,
): { value: boolean; settle: (accepted: boolean) => boolean } {
    return sharedFavoriteTracker.start(recipeId, currentValue, nextValue);
}

export function applyOptimisticFavorites<T extends { id?: string; isFavorite?: boolean }>(recipes: T[]): T[] {
    return sharedFavoriteTracker.apply(recipes);
}

export function subscribeOptimisticFavorites(listener: () => void): () => void {
    return sharedFavoriteTracker.subscribe(listener);
}

export async function getRecipe(userId: string, recipeId: string): Promise<Recipe | null> {
    const recipeRef = recipeDoc(db, userId, recipeId);
    const snapshot = await getDoc(recipeRef);
    if (!snapshot.exists()) return null;
    return { id: snapshot.id, ...snapshot.data() } as Recipe;
}

/**
 * Verify directly against Firestore server that every referenced recipe ID
 * still exists (ignoring null/undefined generic meals). Catches cross-tab
 * deletions that occurred before or during AI plan generation.
 */
export async function getMissingServerRecipeIds(
    userId: string,
    recipeIds: Iterable<string | null | undefined>,
): Promise<string[]> {
    const uniqueIds = new Set<string>();
    for (const id of recipeIds) {
        if (typeof id === 'string' && id.trim().length > 0) {
            uniqueIds.add(id);
        }
    }
    if (uniqueIds.size === 0) return [];
    const checks = await Promise.all(
        [...uniqueIds].map(async (id) => {
            const snapshot = await getDocFromServer(recipeDoc(db, userId, id));
            return snapshot.exists() ? null : id;
        }),
    );
    return checks.filter((id): id is string => id !== null);
}

export async function addRecipe(userId: string, recipe: Omit<Recipe, 'id' | 'createdAt' | 'updatedAt'>): Promise<string> {
    if (consumeDevFailure('addRecipe')) {
        throw new Error('Injected addRecipe failure');
    }

    const recipeData = withoutId(recipe as Recipe);
    const startSession = sharedRecipeCache.getSession();

    const recipesRef = recipesCollection(db, userId);
    const nowTimestamp = Timestamp.now();
    try {
        const docRef = await addDoc(recipesRef, {
            ...recipeData,
            createdAt: nowTimestamp,
            updatedAt: nowTimestamp
        });
        // Insert the server-acknowledged recipe into the cache while keeping
        // `stale: true` so canonical ordering still revalidates online, yet the
        // new recipe remains visible if connectivity drops before refresh.
        sharedRecipeCache.upsertRecipe(userId, {
            ...recipeData,
            id: docRef.id,
            createdAt: nowTimestamp,
            updatedAt: nowTimestamp,
        }, startSession);
        return docRef.id;
    } catch (error) {
        sharedRecipeCache.invalidate(userId, startSession);
        throw error;
    }
}

export async function updateRecipe(userId: string, recipeId: string, updates: Partial<Recipe>): Promise<void> {
    if (consumeDevFailure('updateRecipe')) {
        throw new Error('Injected updateRecipe failure');
    }

    const updateData = withoutId(updates);
    const startSession = sharedRecipeCache.getSession();

    const recipeRef = recipeDoc(db, userId, recipeId);
    try {
        await updateDoc(recipeRef, {
            ...updateData,
            updatedAt: Timestamp.now()
        });
        sharedRecipeCache.patchRecipe(userId, recipeId, updateData, startSession);
    } catch (error) {
        sharedRecipeCache.invalidate(userId, startSession);
        throw error;
    }
}

// G-A (AUD-033): how long a whole delete may take before the user is told.
const DELETE_CONFIRM_TIMEOUT_MS = 10_000;

/** DEV-only, one-shot e2e hook, like userService's: a slow read without a slow network. */
function consumeDevDelay(key: string): number {
    if (!import.meta.env.DEV || typeof window === 'undefined') return 0;
    const storageKey = `viomacro:e2e:delay:${key}`;
    const delay = Number.parseInt(window.sessionStorage.getItem(storageKey) ?? '', 10);
    window.sessionStorage.removeItem(storageKey);
    return Number.isFinite(delay) && delay > 0 ? delay : 0;
}

/**
 * The Storage file a stored link or path points at, if it is in this user's
 * recipe folder. `ref()` reads production links, Storage emulator links and
 * plain paths alike; the old `firebasestorage.googleapis.com` test matched only
 * the first, so no emulator test ever deleted a photo.
 */
function ownRecipeFile(userId: string, link: unknown): StorageReference | null {
    if (typeof link !== 'string' || !link) return null;
    try {
        const file = ref(storage, link);
        return file.fullPath.startsWith(`users/${userId}/recipes/`) ? file : null;
    } catch {
        return null; // a link to another website, not one of our files
    }
}

/**
 * Does a recipe other than `recipeId` still use this file? Asked of the server:
 * a cache read can miss the other recipe and wrongly answer no. If the
 * question cannot be answered, the answer is yes, so the file is kept.
 */
async function usedByAnotherRecipe(userId: string, recipeId: string, file: StorageReference, urls: string[]): Promise<boolean> {
    const filters = [
        ...urls.flatMap(url => [where('imageUrl', '==', url), where('originalAssetUrl', '==', url)]),
        where('originalAssetPath', '==', file.fullPath),
    ];
    try {
        if (consumeDevFailure('recipeFileShareCheck')) throw new Error('Injected recipe file share check failure');
        const delay = consumeDevDelay('recipeFileShareCheck');
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        const results = await Promise.all(filters.map(filter => getDocsFromServer(query(recipesCollection(db, userId), filter))));
        return results.some(result => result.docs.some(other => other.id !== recipeId));
    } catch (err) {
        console.warn('Could not check whether a recipe file is shared; keeping it:', err);
        return true;
    }
}

/**
 * Offline, reads stall and deleteDoc neither resolves nor rejects: it waits for
 * the server. So the WHOLE delete, reads and shared-file checks included, has
 * one deadline. When it passes, the caller tells the user; if the record
 * delete had not started yet, it never does, and every file is kept.
 */
export async function deleteRecipe(userId: string, recipeId: string): Promise<void> {
    const startSession = sharedRecipeCache.getSession();
    let gaveUp = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            gaveUp = true;
            reject(new Error('The server did not confirm the recipe delete in time.'));
        }, DELETE_CONFIRM_TIMEOUT_MS);
    });
    await Promise.race([deleteRecordThenFiles(userId, recipeId, () => gaveUp, startSession), deadline]).finally(() => clearTimeout(timer));
}

async function deleteRecordThenFiles(
    userId: string,
    recipeId: string,
    gaveUp: () => boolean,
    startSession: number,
): Promise<void> {
    const recipeRef = recipeDoc(db, userId, recipeId);
    const data = (await getDoc(recipeRef)).data() ?? {};

    // 1. While the record still says which files are its own, decide which are
    //    used by no other recipe. An imported photo is also the source file.
    const files = new Map<string, { file: StorageReference; urls: string[] }>();
    for (const link of [data.imageUrl, data.originalAssetUrl, data.originalAssetPath]) {
        const file = ownRecipeFile(userId, link);
        if (!file) continue;
        const entry = files.get(file.fullPath) ?? { file, urls: [] };
        if (link !== file.fullPath && !entry.urls.includes(link)) entry.urls.push(link);
        files.set(file.fullPath, entry);
    }
    const unshared: StorageReference[] = [];
    for (const { file, urls } of files.values()) {
        if (!(await usedByAnotherRecipe(userId, recipeId, file, urls))) unshared.push(file);
    }

    // 2. If the deadline has passed or the user switched accounts while checks
    //    were running, abandon the delete before touching the cache or Firestore.
    if (gaveUp()) return;
    if (sharedRecipeCache.getSession() !== startSession) {
        throw new RecipeCacheCancelledError('Your sign-in changed before the recipe delete started.');
    }

    // 3. Delete the record first. Files deleted before it could not be brought
    //    back when the record delete then failed. Track the unacknowledged delete
    //    in the cache so a concurrent query omitting the doc cannot treat the
    //    collection as complete before Firestore confirms or rejects the delete.
    const finishDelete = sharedRecipeCache.beginDelete(userId, recipeId, startSession);
    const recordDeleted = deleteDoc(recipeRef);

    // 4. Remove the files only once the server confirms the record is gone,
    //    even if that is after the deadline. A failure here leaves an unused
    //    file behind; it never brings the recipe back.
    void recordDeleted.then(
        () => {
            finishDelete(true);
            return Promise.allSettled(unshared.map(file => deleteObject(file))).then(results => results.forEach(result => {
                if (result.status === 'rejected') console.warn('Recipe deleted, but one of its files was not:', result.reason);
            }));
        },
        () => {
            /* the record is still there, so its files and confirmed cache record stay */
            finishDelete(false);
        },
    );
    await recordDeleted;
}

// Upload Asset (Image or PDF)
export async function uploadRecipeAsset(
    userId: string,
    file: File,
    namedUpload?: { onUploaded: (storagePath: string) => void },
): Promise<{ url: string; storagePath: string }> {
    const storagePath = namedUpload
        ? `${recipesCollection(db, userId).path}/${file.name}`
        : recipeAssetStoragePath(userId, file.name);
    const storageRef = ref(storage, storagePath);

    await uploadBytes(storageRef, file, buildRecipeAssetMetadata(file));
    namedUpload?.onUploaded(storagePath);
    const url = await getDownloadURL(storageRef);

    return { url, storagePath };
}

export async function deleteRecipeAsset(storagePathOrUrl: string): Promise<void> {
    if (!storagePathOrUrl) return;
    await deleteObject(ref(storage, storagePathOrUrl));
}
