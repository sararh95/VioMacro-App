import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { trackSave } from '../../../shared/pending-saves';
import { batchBehavior } from '../card-view/portions';
import { getRecipeCacheSession, invalidateRecipeCache } from '../recipeService';
import { previewRecipeFiles, runRecipeCardImport } from './recipeImportService';

type Preview = Awaited<ReturnType<typeof previewRecipeFiles>>;
type Result = Awaited<ReturnType<typeof runRecipeCardImport>> & { save: boolean; fixedSizeNotes: string[] };

function fixedSizeNote(entry: Preview['cards'][number]): string | undefined {
    if (entry.kind === 'error' || entry.card.batchKind || batchBehavior(entry.card) !== 'fixed') return;
    return `${entry.card.id}: no batchKind mark and more than 7 servings; treated as fixed size`;
}

async function importWithFixedSizeNotes(uid: string, preview: Preview, save: boolean): Promise<Result> {
    const startSession = getRecipeCacheSession();
    const result: Result = { save, saved: 0, checked: 0, matches: 0, lines: [], needsRevalidate: false, fixedSizeNotes: [] };
    for (const entry of preview.cards) {
        if (entry.kind === 'error') continue;
        if (save && getRecipeCacheSession() !== startSession) break;
        // Upsert each confirmed card immediately using the batch's original session,
        // and coalesce collection revalidation to one invalidation at the batch boundary.
        const cardResult = await runRecipeCardImport(
            uid,
            { ...preview, cards: [entry] },
            save,
            { deferInvalidate: true, expectedSession: startSession },
        );
        result.saved += cardResult.saved;
        result.checked += cardResult.checked;
        result.matches += cardResult.matches;
        result.needsRevalidate = result.needsRevalidate || cardResult.needsRevalidate;
        result.lines.push(...cardResult.lines);
        const note = fixedSizeNote(entry);
        if (cardResult.checked > 0 && note) result.fixedSizeNotes.push(note);
    }
    if (save && result.needsRevalidate) {
        // Route through session-aware invalidation so same-account reauthentication
        // (A -> sign out -> A) reconciles while A -> B stays isolated.
        invalidateRecipeCache(uid, startSession);
    }
    return result;
}

type Props = {
    uid: string;
    open: boolean;
    onClose: () => void;
    onSaved: () => void;
};

export default function RecipeCardImportPanel({ uid, open, onClose, onSaved }: Props) {
    const dialog = useRef<HTMLDialogElement>(null);
    const input = useRef<HTMLInputElement>(null);
    const selection = useRef(0);
    const [preview, setPreview] = useState<Preview>();
    const [result, setResult] = useState<Result>();
    const [activity, setActivity] = useState<'preview' | 'save' | 'check'>();

    useEffect(() => {
        const panel = dialog.current;
        if (!panel) return;
        if (open && !panel.open) panel.showModal();
        if (!open && panel.open) panel.close();
    }, [open]);

    function close() {
        if (activity !== 'save' && activity !== 'check') {
            selection.current++;
            setActivity(undefined);
            setPreview(undefined);
            setResult(undefined);
            if (input.current) input.current.value = '';
        }
        onClose();
    }

    async function pickFiles(event: ChangeEvent<HTMLInputElement>) {
        const files = Array.from(event.currentTarget.files ?? []);
        const request = ++selection.current;
        setPreview(undefined);
        setResult(undefined);
        setActivity('preview');
        const next = await previewRecipeFiles(uid, files);
        if (request !== selection.current) return;
        setPreview(next);
        setActivity(undefined);
    }

    async function run(save: boolean) {
        if (!preview || activity) return;
        setActivity(save ? 'save' : 'check');
        setResult(undefined);
        const operation = importWithFixedSizeNotes(uid, preview, save);
        const outcome = await (save ? trackSave(operation) : operation);
        setResult(outcome);
        setActivity(undefined);
        if (outcome.saved > 0) onSaved();
    }

    const noEligibleCards = !preview?.cards.some(entry => entry.kind !== 'error');
    const fixedSizeNotes = preview?.cards.map(fixedSizeNote).filter(note => note !== undefined) ?? [];
    const working = activity === 'save' || activity === 'check';
    const buttonClass = 'min-h-10 rounded-lg px-4 py-2 text-sm font-bold transition-colors disabled:cursor-not-allowed disabled:opacity-50';
    return (
        <dialog
            ref={dialog}
            aria-labelledby="recipe-card-import-title"
            onCancel={event => { event.preventDefault(); close(); }}
            className="m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-xl overflow-y-auto rounded-xl border border-white/10 bg-surface-dark p-5 text-white shadow-xl backdrop:bg-black/70 sm:p-6"
        >
            <div className="mb-4 flex items-center justify-between gap-4">
                <h2 id="recipe-card-import-title" className="text-xl font-bold">Import recipe files</h2>
                <button type="button" aria-label="Close" onClick={close} className="grid size-10 shrink-0 place-items-center rounded-lg hover:bg-white/10">
                    <span className="material-symbols-outlined" aria-hidden="true">close</span>
                </button>
            </div>
            <label htmlFor="recipe-card-import-files" className="block text-sm font-semibold">Choose recipe files</label>
            <p id="recipe-card-import-file-help" className="mt-1 text-sm text-text-secondary">
                Select JSON cards and optional JPG, PNG, or WebP photos named after the card ID. Each photo must be under 10 MB.
            </p>
            <input
                ref={input}
                id="recipe-card-import-files"
                aria-describedby="recipe-card-import-file-help"
                className="mt-3 block w-full min-w-0 text-sm file:mr-3 file:rounded-lg file:border-0 file:bg-white/10 file:px-3 file:py-2 file:text-white"
                type="file"
                accept=".json,.jpg,.jpeg,.png,.webp"
                multiple
                disabled={working}
                onChange={event => { void pickFiles(event); }}
            />
            <div aria-live="polite" className="mt-4 space-y-3 text-sm">
                {activity === 'preview' && <p>Reading selected files…</p>}
                {activity === 'save' && <p>Saving and checking recipes…</p>}
                {activity === 'check' && <p>Checking saved recipes…</p>}
                {preview && (
                    <ul aria-label="Recipe file preview" className="max-h-56 space-y-2 overflow-y-auto break-words rounded-lg bg-black/20 p-3">
                        {preview.cards.map((entry, index) => (
                            <li key={index}>
                                {entry.kind === 'error'
                                    ? `${entry.label}: error: ${entry.errors.join('; ')}`
                                    : entry.kind === 'update'
                                        ? `${entry.label}: update: ${entry.fields.length ? `${entry.fields.join(', ')} change` : 'recipe fields already match'}`
                                        : `${entry.label}: new`}
                            </li>
                        ))}
                        {preview.fileMessages.map((message, index) => <li key={index}>{message}</li>)}
                        {fixedSizeNotes.map(message => <li key={message}>{message}</li>)}
                        {preview.cards.length === 0 && <li>Choose at least one JSON card.</li>}
                    </ul>
                )}
                {result && preview && (
                    <div className="space-y-1">
                        {result.save && <p className="font-bold">{result.saved} of {preview.cards.length} saved</p>}
                        <p className="font-bold">{result.matches} of {result.checked} match their cards</p>
                        {(result.lines.length > 0 || result.fixedSizeNotes.length > 0) && (
                            <ul aria-label="Recipe import results" className="break-words">
                                {result.lines.map((message, index) => <li key={index}>{message}</li>)}
                                {result.fixedSizeNotes.map(message => <li key={message}>{message}</li>)}
                            </ul>
                        )}
                    </div>
                )}
            </div>
            <div className="mt-5 flex flex-wrap justify-end gap-2">
                {!result && !working && <button type="button" onClick={close} className={`${buttonClass} hover:bg-white/10`}>Cancel</button>}
                <button
                    type="button"
                    onClick={() => { void run(false); }}
                    disabled={Boolean(activity) || noEligibleCards}
                    className={`${buttonClass} border border-white/20 hover:bg-white/10`}
                >
                    Check only
                </button>
                <button
                    type="button"
                    onClick={() => { void run(true); }}
                    disabled={Boolean(activity) || noEligibleCards || result?.save}
                    className={`${buttonClass} bg-primary hover:bg-primary-hover`}
                >
                    Import
                </button>
            </div>
        </dialog>
    );
}
