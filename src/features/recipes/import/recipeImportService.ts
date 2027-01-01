import { getDocFromServer, runTransaction, serverTimestamp } from 'firebase/firestore';
import { db } from '../../../services/firebase/firebase';
import { recipeDoc } from '../../../services/firebase/paths';
import {
    consumeDevFailure,
    deleteRecipeAsset,
    getRecipeCacheSession,
    invalidateRecipeCache,
    upsertCachedRecipe,
    uploadRecipeAsset,
    type Recipe,
} from '../recipeService';
import { shrinkDisplayPhoto } from '../lib/display-photo';
import { checkRecipeFiles, isRecipeRecordTooLarge, type ImportCard, type RecipePhoto } from './cardCheck';
import { compareRecipeCard, differentFields } from './cardComparer';
import { mapRecipeCard } from './cardMapper';
import { readRecipeCard } from './cardReadBack';

type Importable = {
    kind: 'new' | 'update';
    label: string;
    card: ImportCard;
    photo?: RecipePhoto;
    previous?: Record<string, unknown>;
    fields: string[];
};

type Preview = {
    cards: (Importable | { kind: 'error'; label: string; errors: string[] })[];
    fileMessages: string[];
};

const recipeReference = (uid: string, id: string) => recipeDoc(db, uid, `card-${id}`);
const tooLargeMessage = 'card too large to save';

export async function previewRecipeFiles(uid: string, files: File[]): Promise<Preview> {
    const checked = await checkRecipeFiles(files);
    const cards = await Promise.all(checked.cards.map(async (entry): Promise<Preview['cards'][number]> => {
        const { label, card, photo, errors } = entry;
        if (!card || errors.length) return { kind: 'error', label, errors };
        try {
            const previous = (await getDocFromServer(recipeReference(uid, card.id))).data();
            const record = mapRecipeCard(card, serverTimestamp(), previous, photo ? '' : undefined);
            if (isRecipeRecordTooLarge(record)) return { kind: 'error', label, errors: [tooLargeMessage] };
            const fields = previous
                ? [...new Set(compareRecipeCard(card, previous).map(path => path.split(/[.[]/, 1)[0]))]
                : [];
            if (photo) fields.push('imageUrl');
            return { kind: previous ? 'update' : 'new', label, card, photo, previous, fields };
        } catch {
            return { kind: 'error', label, errors: ['could not read saved recipe; pick again'] };
        }
    }));
    return { cards, fileMessages: checked.fileMessages };
}

class StalePreview extends Error {}
class RecipeRecordTooLarge extends Error {}

async function saveRecipeCard(uid: string, entry: Importable): Promise<{ errors: string[]; uncertain: boolean }> {
    const { card, photo, previous } = entry;
    const reference = recipeReference(uid, card.id);
    let uploadedPath: string | undefined;
    let photoUrl: string | undefined;
    try {
        if (photo) {
            const file = await shrinkDisplayPhoto(new File([photo.file], `card-${card.id}-${crypto.randomUUID()}.${photo.extension}`, {
                type: photo.contentType,
            }));
            const upload = await uploadRecipeAsset(uid, file, {
                onUploaded: path => { uploadedPath = path; },
            });
            photoUrl = upload.url;
        }
        await runTransaction(db, async transaction => {
            const current = (await transaction.get(reference)).data();
            if (differentFields(previous, current, 'recipe').length > 0) throw new StalePreview();
            const record = mapRecipeCard(card, serverTimestamp(), current, photoUrl);
            if (isRecipeRecordTooLarge(record)) throw new RecipeRecordTooLarge();
            if (consumeDevFailure('recipeImportSave')) throw new Error('Injected recipeImportSave failure');
            transaction.set(reference, record);
        });
        if (consumeDevFailure('recipeImportCommitReply')) throw new Error('Injected recipeImportCommitReply failure');
        return { errors: [], uncertain: false };
    } catch (error) {
        const definiteNoWrite = error instanceof StalePreview || error instanceof RecipeRecordTooLarge;
        const lines = error instanceof StalePreview ? [`${card.id}: changed since the preview; pick again`] : [];
        if (error instanceof RecipeRecordTooLarge) lines.push(`${card.id}: ${tooLargeMessage}`);
        if (uploadedPath) {
            try {
                const confirmed = await getDocFromServer(reference);
                if (confirmed.metadata.hasPendingWrites) throw new Error('Recipe has pending writes');
                if (photoUrl && confirmed.data()?.imageUrl === photoUrl) return { errors: [], uncertain: false };
            } catch {
                return { errors: [...lines, `${card.id}: outcome unclear; photo kept`], uncertain: true };
            }
            try {
                await deleteRecipeAsset(uploadedPath);
                lines.push(`${card.id}: save failed; uploaded photo removed`);
            } catch {
                lines.push(`${card.id}: save failed; could not remove uploaded photo`);
            }
        }
        if (lines.length === 0) lines.push(`${card.id}: save failed`);
        // An ambiguous failure (e.g. lost transaction commit reply without a photo)
        // may still have committed on the server, so callers must invalidate the cache.
        return { errors: lines, uncertain: !definiteNoWrite };
    }
}

export async function runRecipeCardImport(
    uid: string,
    preview: Preview,
    save: boolean,
    options?: { deferInvalidate?: boolean; expectedSession?: number },
) {
    const startSession = options?.expectedSession ?? getRecipeCacheSession();
    let saved = 0;
    let matches = 0;
    let checked = 0;
    let needsRevalidate = false;
    const lines: string[] = [];
    for (const entry of preview.cards) {
        if (entry.kind === 'error') continue;
        if (save && getRecipeCacheSession() !== startSession) break;
        if (save) {
            const { errors, uncertain } = await saveRecipeCard(uid, entry);
            if (uncertain) needsRevalidate = true;
            if (errors.length) {
                lines.push(...errors);
                continue;
            }
            saved++;
            needsRevalidate = true;
        }
        checked++;
        const reference = recipeReference(uid, entry.card.id);
        let confirmedRecord: Record<string, unknown> | undefined;
        const result = await readRecipeCard(reference, entry.card, save, (record) => {
            confirmedRecord = record;
        });
        if (save && confirmedRecord && getRecipeCacheSession() === startSession) {
            upsertCachedRecipe(uid, { id: reference.id, ...confirmedRecord } as Recipe, startSession);
        }
        if (result.matches) matches++;
        lines.push(...result.lines);
    }
    if (!options?.deferInvalidate && needsRevalidate) {
        // Route through session-aware invalidation so same-account reauthentication
        // (A -> sign out -> A) reconciles via server refresh while A -> B stays isolated.
        invalidateRecipeCache(uid, startSession);
    }
    return { saved, checked, matches, lines, needsRevalidate };
}
