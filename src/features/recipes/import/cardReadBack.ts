import { getDocFromServer, type DocumentReference } from 'firebase/firestore';
import type { ImportCard } from './cardCheck';
import { compareRecipeCard } from './cardComparer.ts';

export async function readRecipeCard(reference: DocumentReference, card: ImportCard, saved: boolean) {
    try {
        const record = (await getDocFromServer(reference)).data();
        if (!record) return { matches: false, lines: [`${card.id}: no saved recipe`] };
        const fields = compareRecipeCard(card, record);
        return { matches: fields.length === 0, lines: fields.map(field => `${card.id}: ${field} differs`) };
    } catch {
        return { matches: false, lines: [`${card.id}: ${saved ? 'saved, not checked' : 'could not check saved recipe'}`] };
    }
}
