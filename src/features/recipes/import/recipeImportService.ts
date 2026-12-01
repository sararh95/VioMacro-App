import { getDocFromServer, runTransaction, serverTimestamp, Timestamp } from 'firebase/firestore';
import { db } from '../../../services/firebase/firebase';
import { recipeDoc } from '../../../services/firebase/paths';
import { consumeDevFailure, deleteRecipeAsset, uploadRecipeAsset } from '../recipeService';
import { checkRecipeFiles, type ImportCard, type RecipePhoto } from './cardCheck';
import { compareRecipeCard } from './cardComparer';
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

export async function previewRecipeFiles(uid: string, files: File[]): Promise<Preview> {
    const checked = await checkRecipeFiles(files);
    const cards = await Promise.all(checked.cards.map(async (entry): Promise<Preview['cards'][number]> => {
        const { label, card, photo, errors } = entry;
        if (!card || errors.length) return { kind: 'error', label, errors };
        try {
            const previous = (await getDocFromServer(recipeReference(uid, card.id))).data();
            const fields = previous
                ? [...new Set(compareRecipeCard(card, previous).map(path => path.split(/[.[]/, 1)[0]))]
                : [];
            if (previous) {
                for (const field of ['micronutrients', 'originalAssetUrl', 'originalAssetPath', 'originalAssetType']) {
                    if (Object.hasOwn(previous, field)) fields.push(field);
                }
            }
            if (photo) fields.push('imageUrl');
            return { kind: previous ? 'update' : 'new', label, card, photo, previous, fields };
        } catch {
            return { kind: 'error', label, errors: ['could not read saved recipe; pick again'] };
        }
    }));
    return { cards, fileMessages: checked.fileMessages };
}

class StalePreview extends Error {}

function sameTimestamp(before: unknown, after: unknown): boolean {
    return before instanceof Timestamp && after instanceof Timestamp ? before.isEqual(after) : before === after;
}

async function saveRecipeCard(uid: string, entry: Importable): Promise<string[]> {
    const { card, photo, previous } = entry;
    let uploadedPath: string | undefined;
    try {
        let photoUrl: string | undefined;
        if (photo) {
            const file = new File([photo.file], `card-${card.id}-${crypto.randomUUID()}.${photo.extension}`, {
                type: photo.contentType,
            });
            const upload = await uploadRecipeAsset(uid, file, {
                onUploaded: path => { uploadedPath = path; },
            });
            photoUrl = upload.url;
        }
        await runTransaction(db, async transaction => {
            const reference = recipeReference(uid, card.id);
            const current = (await transaction.get(reference)).data();
            if (Boolean(current) !== Boolean(previous) || !sameTimestamp(previous?.updatedAt, current?.updatedAt)) {
                throw new StalePreview();
            }
            if (consumeDevFailure('recipeImportSave')) throw new Error('Injected recipeImportSave failure');
            transaction.set(reference, mapRecipeCard(card, serverTimestamp(), current, photoUrl));
        });
        if (consumeDevFailure('recipeImportCommitReply')) throw new Error('Injected recipeImportCommitReply failure');
        return [];
    } catch (error) {
        const lines = error instanceof StalePreview ? [`${card.id}: changed since the preview; pick again`] : [];
        if (uploadedPath) {
            try {
                await deleteRecipeAsset(uploadedPath);
                lines.push(`${card.id}: save failed; uploaded photo removed`);
            } catch {
                lines.push(`${card.id}: save failed; could not remove uploaded photo`);
            }
        }
        if (lines.length === 0) lines.push(`${card.id}: save failed`);
        return lines;
    }
}

export async function runRecipeCardImport(uid: string, preview: Preview, save: boolean) {
    let saved = 0;
    let matches = 0;
    let checked = 0;
    const lines: string[] = [];
    for (const entry of preview.cards) {
        if (entry.kind === 'error') continue;
        if (save) {
            const errors = await saveRecipeCard(uid, entry);
            if (errors.length) {
                lines.push(...errors);
                continue;
            }
            saved++;
        }
        checked++;
        const result = await readRecipeCard(recipeReference(uid, entry.card.id), entry.card, save);
        if (result.matches) matches++;
        lines.push(...result.lines);
    }
    return { saved, checked, matches, lines };
}
