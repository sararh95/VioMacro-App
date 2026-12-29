import { getDocs, getDocsFromServer, addDoc, updateDoc, deleteDoc, doc, writeBatch, query, where, limit, Timestamp, type DocumentReference } from 'firebase/firestore';
import { db } from '../../services/firebase/firebase';
import { groceryItemDoc, groceryItemsCollection } from '../../services/firebase/paths';
import { groceryIngredientKey } from '../../shared/ingredients';

export interface GroceryItem {
    id?: string;
    name: string;
    quantity: number;
    unit: string;
    aisle: string;
    isChecked: boolean;
    mealPlanId?: string;
    source?: 'manual' | 'generated';
    /**
     * AUD-027: a Firestore Timestamp, because firestore.rules requires
     * `data.createdAt is timestamp`. Writing an ISO string here made every
     * grocery add fail the rules -- caught by the emulator suite, invisible in
     * the diff. Absent on every item saved before this change.
     */
    createdAt?: Timestamp;
}

function consumeDevFailure(key: string): boolean {
    if (!import.meta.env.DEV || typeof window === 'undefined') return false;

    const storageKey = `viomacro:e2e:fail:${key}`;
    const value = window.sessionStorage.getItem(storageKey);
    if (!value) return false;

    if (value === 'once') {
        window.sessionStorage.removeItem(storageKey);
    }

    return value === 'once' || value === 'always';
}

function consumeDevDelay(key: string): number {
    if (!import.meta.env.DEV || typeof window === 'undefined') return 0;

    const storageKey = `viomacro:e2e:delay:${key}`;
    const value = window.sessionStorage.getItem(storageKey);
    if (!value) return 0;

    window.sessionStorage.removeItem(storageKey);
    const delay = Number.parseInt(value, 10);
    return Number.isFinite(delay) && delay > 0 ? delay : 0;
}

/**
 * AUD-029: a safety ceiling, not a page size. A real grocery list is tens of
 * items; this exists so a runaway generator cannot turn one page load into an
 * unbounded read.
 */
export const MAX_GROCERY_ITEMS = 500;

export async function getGroceryList(userId: string): Promise<GroceryItem[]> {
    const delay = consumeDevDelay('getGroceryList');
    const groceryRef = groceryItemsCollection(db, userId);

    // AUD-027: this read had no order at all -- the old comment admitted the
    // decision was never made -- so the list reshuffled between reloads and
    // items appeared to move on their own while shopping.
    //
    // The sort is in memory ON PURPOSE. orderBy('createdAt') would be cheaper,
    // but Firestore SILENTLY OMITS documents missing the ordered field, and
    // every item saved before this change has no createdAt. That is exactly the
    // regression AUD-095 caused in the pantry -- rows that saved fine and then
    // rendered nowhere. getPantryItems sorts in memory for the same reason.
    const q = query(groceryRef, limit(MAX_GROCERY_ITEMS));
    let snapshot = await getDocs(q);
    if (snapshot.metadata?.fromCache) {
        // A cache-only snapshot (empty or partial) cannot prove another week's
        // generated grocery items are absent (GA3); verify against the server.
        snapshot = await getDocsFromServer(q);
    }
    if (delay > 0) {
        await new Promise((resolve) => window.setTimeout(resolve, delay));
    }
    const items = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as GroceryItem));

    // GA7: one refresh gives every generated item the same createdAt, and a tie
    // used to keep the order of the read (the random document id), so rows
    // changed places after every Add to List. Ties go by name, then by id.
    const byName = (a: GroceryItem, b: GroceryItem) =>
        a.name.localeCompare(b.name) || (a.id ?? '').localeCompare(b.id ?? '');
    return items.sort((a, b) => {
        // Legacy items have no createdAt. Keep them together at the end in a
        // stable order rather than letting them jump around.
        const aMs = a.createdAt?.toMillis?.();
        const bMs = b.createdAt?.toMillis?.();
        if (aMs === undefined && bMs === undefined) return byName(a, b);
        if (aMs === undefined) return 1;
        if (bMs === undefined) return -1;
        return aMs - bMs || byName(a, b);
    });
}

/**
 * Returns the server-verified `mealPlanId` of every generated grocery item using
 * the exact same unbounded query scope as `replaceGeneratedGroceryItems`. Used
 * by GA3 before skipping cross-week replacement confirmation so items beyond the
 * 500-item display limit (including after deleting a manual item) or items added
 * in another tab can never be deleted without confirmation.
 */
export async function getGeneratedGroceryPlanIds(userId: string): Promise<Array<string | undefined>> {
    const groceryRef = groceryItemsCollection(db, userId);
    const q = query(groceryRef, where('source', '==', 'generated'));
    const snapshot = await getDocsFromServer(q);
    return snapshot.docs.map(doc => {
        const mealPlanId = doc.data().mealPlanId;
        return typeof mealPlanId === 'string' ? mealPlanId : undefined;
    });
}

export async function addGroceryItem(userId: string, item: Omit<GroceryItem, 'id'>): Promise<string> {
    if (consumeDevFailure('addGroceryItem')) {
        throw new Error('Injected addGroceryItem failure');
    }

    const groceryRef = groceryItemsCollection(db, userId);
    // AUD-027: without this there is nothing stable to order by.
    const docRef = await addDoc(groceryRef, { createdAt: Timestamp.now(), ...item });
    return docRef.id;
}

export async function toggleGroceryItem(userId: string, itemId: string, isChecked: boolean): Promise<void> {
    if (consumeDevFailure('toggleGroceryItem')) {
        throw new Error('Injected toggleGroceryItem failure');
    }

    const itemRef = groceryItemDoc(db, userId, itemId);
    await updateDoc(itemRef, { isChecked });
}

export async function deleteGroceryItem(userId: string, itemId: string): Promise<void> {
    if (consumeDevFailure('deleteGroceryItem')) {
        throw new Error('Injected deleteGroceryItem failure');
    }

    const itemRef = groceryItemDoc(db, userId, itemId);
    await deleteDoc(itemRef);
}

export interface ReplaceGeneratedGroceryOptions {
    /** Plan ID being generated; checked when `allowReplaceOtherWeeks` is false. */
    currentPlanId?: string;
    /** When false, abort before deleting if any server-verified generated item belongs to another plan. */
    allowReplaceOtherWeeks?: boolean;
}

/** A refresh either replaces the entire generated list or leaves it intact. */
export async function replaceGeneratedGroceryItems(
    userId: string,
    items: Omit<GroceryItem, 'id'>[],
    options?: ReplaceGeneratedGroceryOptions,
): Promise<void> {
    if (items.length === 0) return;

    // Validate the complete replacement before reading or staging any deletion.
    for (const item of items) {
        if (typeof item.name !== 'string' || !item.name.trim() ||
            typeof item.unit !== 'string' || !item.unit.trim() ||
            !Number.isFinite(item.quantity) || item.quantity <= 0) {
            throw new Error('Invalid generated grocery item. Your grocery list has not changed.');
        }
    }

    const groceryRef = groceryItemsCollection(db, userId);
    // Retain the existing refresh scope: generated items from all weeks only.
    // Always verify against the server so neither confirmed nor unconfirmed
    // replacements can act on a stale/partial cache snapshot and leave another
    // week's generated items behind.
    const generatedQuery = query(groceryRef, where('source', '==', 'generated'));
    const existing = await getDocsFromServer(generatedQuery);
    if (
        options?.allowReplaceOtherWeeks === false &&
        existing.docs.some(snapshot => snapshot.data().mealPlanId !== options.currentPlanId)
    ) {
        throw new Error("Your shopping list now has items from another week's plan. Please click Add to List again to confirm replacing them.");
    }
    if (existing.docs.length + items.length >= 500) {
        throw new Error('Grocery refresh is too large for one atomic batch (maximum 499 writes). Your grocery list has not changed.');
    }

    const key = (mealPlanId: string | undefined, name: string, unit: string) =>
        JSON.stringify([mealPlanId, groceryIngredientKey(name, unit)]);
    // GA6: remember how much was ticked. A tick is carried only when the
    // amount needed now is not more than the amount that was bought. Amounts
    // are sums of fractions, and the same meals in another order of days can
    // sum to a last-digit different number (0.6 and 0.6000000000000001), so
    // "not more" allows that much.
    const checked = new Map(existing.docs.flatMap(snapshot => {
        const item = snapshot.data();
        return item.isChecked === true && typeof item.mealPlanId === 'string' && typeof item.name === 'string' && typeof item.unit === 'string'
            ? [[key(item.mealPlanId, item.name, item.unit), item.quantity] as [string, number]] : [];
    }));
    const createdAt = Timestamp.now();
    const batch = writeBatch(db);
    existing.docs.forEach(snapshot => batch.delete(snapshot.ref));
    items.forEach(item => batch.set(doc(groceryRef), {
        ...item,
        source: 'generated',
        isChecked: item.quantity <= (checked.get(key(item.mealPlanId, item.name, item.unit)) ?? 0) + 1e-9,
        createdAt,
    }));
    await batch.commit();
}

/**
 * AUD-026: Firestore caps a writeBatch at 500 operations. None of the three
 * clear functions chunked, so past 500 items commit() throws and the clear
 * fails -- silently, as far as the user can tell.
 *
 * 400 leaves headroom. One helper used by all three, so the next clear function
 * cannot forget.
 */
export const DELETE_CHUNK_SIZE = 400;

async function deleteInChunks(refs: DocumentReference[]): Promise<void> {
    for (let i = 0; i < refs.length; i += DELETE_CHUNK_SIZE) {
        const batch = writeBatch(db);
        for (const ref of refs.slice(i, i + DELETE_CHUNK_SIZE)) {
            batch.delete(ref);
        }
        await batch.commit();
    }
}

export async function clearCheckedItems(userId: string): Promise<void> {
    if (consumeDevFailure('clearCheckedItems')) {
        throw new Error('Injected clearCheckedItems failure');
    }

    const groceryRef = groceryItemsCollection(db, userId);

    // AUD-025: this read the whole collection and filtered in JavaScript, so you
    // paid to read every item in order to delete a subset.
    //
    // An item with no `isChecked` is not matched, exactly as `data.isChecked`
    // being falsy did not match it. Behaviour preserved, cost removed.
    const snapshot = await getDocs(query(groceryRef, where('isChecked', '==', true)));
    await deleteInChunks(snapshot.docs.map(doc => doc.ref));
}

export async function clearGroceryList(userId: string): Promise<void> {
    // No filter -- this one really does mean everything.
    const snapshot = await getDocs(groceryItemsCollection(db, userId));
    await deleteInChunks(snapshot.docs.map(doc => doc.ref));
}

export async function clearGeneratedGroceryItems(userId: string, mealPlanId?: string): Promise<void> {
    const groceryRef = groceryItemsCollection(db, userId);

    // AUD-025: filters pushed into the query.
    //
    // An item with no `source` is not matched, exactly as the old JavaScript
    // filter did not match it. Manual items written before AUD-092 have an
    // undefined source and must survive a regenerate; that is preserved, not
    // changed.
    //
    // The two-equality form needs a composite index, declared in
    // firestore.indexes.json.
    const constraints = mealPlanId
        ? [where('source', '==', 'generated'), where('mealPlanId', '==', mealPlanId)]
        : [where('source', '==', 'generated')];

    const snapshot = await getDocs(query(groceryRef, ...constraints));
    await deleteInChunks(snapshot.docs.map(doc => doc.ref));
}
