import type { Ingredient, RecipeCard } from '../recipeService';
import { formatCardIngredientLine, needsCardSize } from './portions';

export function formatCardIngredients(
    ingredients: readonly Ingredient[],
    card: RecipeCard,
    savedServings: number,
    portions: number,
) {
    const factor = portions / savedServings;
    const remaining = [...(card.ingredients ?? [])];
    return ingredients.map(ingredient => {
        const index = remaining.findIndex(saved => (
            (saved.group ?? '') === (ingredient.group ?? '')
            && (saved.item ?? '') === (ingredient.item ?? '')
            && (saved.quantity ?? '') === (ingredient.quantity ?? '')
            && (saved.unit ?? '') === (ingredient.unit ?? '')
            && (saved.note ?? '') === (ingredient.note ?? '')
            && (saved.altQuantity ?? '') === (ingredient.altQuantity ?? '')
            && (saved.altUnit ?? '') === (ingredient.altUnit ?? '')
        ));
        const saved = index === -1 ? undefined : remaining.splice(index, 1)[0];
        const display = formatCardIngredientLine(ingredient, saved, factor, savedServings, card.servings);
        return { ...ingredient, display };
    });
}

export function CardIngredientText({ line, originalSize }: {
    line: Ingredient & { display: string };
    originalSize?: number;
}) {
    const markName = originalSize !== undefined && needsCardSize(line.item);
    const markNote = originalSize !== undefined && !!line.note && needsCardSize(line.note);
    const markerClass = 'block text-sm text-gray-600 dark:text-gray-400';
    return (
        <>
            {line.display}
            {markName && <span className={markerClass}>This name is written for {originalSize} portions</span>}
            {line.note && (markName ? <span className="block">{line.note}</span> : ` – ${line.note}`)}
            {markNote && <span className={markerClass}>This note is written for {originalSize} portions</span>}
        </>
    );
}

export function RecipeCardIngredients({ ingredients, originalSize }: {
    ingredients: (Ingredient & { display: string })[];
    originalSize?: number;
}) {
    if (!ingredients.length) return null;

    const groups = new Map<string, typeof ingredients>([['', []]]);
    for (const ingredient of ingredients) {
        const group = ingredient.group ?? '';
        const lines = groups.get(group) ?? [];
        lines.push(ingredient);
        groups.set(group, lines);
    }

    return (
        <section className="flex flex-col gap-4 text-black dark:text-white">
            <h3 className="border-b border-gray-100 pb-4 text-2xl font-bold dark:border-gray-800">Ingredients</h3>
            {[...groups].filter(([, lines]) => lines.length > 0).map(([group, lines]) => (
                <div key={group}>
                    {group && <h4 className="px-2 pt-2 text-lg font-bold [overflow-wrap:anywhere]">{group}</h4>}
                    {originalSize !== undefined && needsCardSize(group) && (
                        <p className="px-2 text-sm text-gray-600 dark:text-gray-400">This heading is written for {originalSize} portions</p>
                    )}
                    {lines.map((line, index) => (
                        <label key={index} className="flex cursor-pointer items-start gap-3 rounded-xl px-2 py-3 hover:bg-white dark:hover:bg-gray-900">
                            <input type="checkbox" className="mt-0.5 size-5 shrink-0 rounded-full border-2 border-gray-200 text-primary focus:ring-primary" />
                            <span className="whitespace-pre-wrap text-gray-700 [overflow-wrap:anywhere] dark:text-gray-300">
                                <CardIngredientText line={line} originalSize={originalSize} />
                            </span>
                        </label>
                    ))}
                </div>
            ))}
        </section>
    );
}
