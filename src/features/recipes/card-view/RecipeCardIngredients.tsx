import { takeUnusedCardLine } from '../../groceries/card-groceries';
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
        const saved = takeUnusedCardLine(ingredient, remaining);
        const display = formatCardIngredientLine(ingredient, saved, factor, savedServings, card.servings);
        return { ...ingredient, display };
    });
}

export function CardIngredientText({ line, originalSize }: {
    line: Ingredient & { display: string };
    originalSize?: number;
}) {
    const markName = originalSize !== undefined && needsCardSize(line.item ?? '');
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

export function RecipeCardIngredients({ ingredients, originalSize, guided = false }: {
    ingredients: (Ingredient & { display: string })[];
    originalSize?: number;
    guided?: boolean;
}) {
    if (!ingredients.length) return null;

    const groups: { group: string; lines: typeof ingredients }[] = [];
    for (const ingredient of ingredients) {
        const group = ingredient.group ?? '';
        const previous = groups.at(-1);
        if (previous?.group === group) previous.lines.push(ingredient);
        else groups.push({ group, lines: [ingredient] });
    }

    const ingredientGroups = groups.map(({ group, lines }, index) => (
        <div key={index}>
            {group && <h4 className="px-2 pt-2 text-lg font-bold [overflow-wrap:anywhere]">{group}</h4>}
            {originalSize !== undefined && needsCardSize(group) && (
                <p className="px-2 text-sm text-gray-600 dark:text-gray-400">This heading is written for {originalSize} portions</p>
            )}
            {guided ? (
                <ul className="space-y-3">
                    {lines.map((line, index) => (
                        <li key={index} className="border-b border-slate-200 pb-2 text-sm text-slate-700 last:border-0 last:pb-0 whitespace-pre-wrap [overflow-wrap:anywhere] dark:border-white/5 dark:text-slate-200">
                            <CardIngredientText line={line} originalSize={originalSize} />
                        </li>
                    ))}
                </ul>
            ) : lines.map((line, index) => (
                <label key={index} className="flex cursor-pointer items-start gap-3 rounded-xl px-2 py-3 hover:bg-white dark:hover:bg-gray-900">
                    <input type="checkbox" className="mt-0.5 size-5 shrink-0 rounded-full border-2 border-gray-200 text-primary focus:ring-primary" />
                    <span className="whitespace-pre-wrap text-gray-700 [overflow-wrap:anywhere] dark:text-gray-300">
                        <CardIngredientText line={line} originalSize={originalSize} />
                    </span>
                </label>
            ))}
        </div>
    ));

    return guided ? (
        <div className="space-y-3 max-h-[max(10rem,40vh)] overflow-y-auto pr-2">{ingredientGroups}</div>
    ) : (
        <section className="flex flex-col gap-4 text-black dark:text-white">
            <h3 className="border-b border-gray-100 pb-4 text-2xl font-bold dark:border-gray-800">Ingredients</h3>
            {ingredientGroups}
        </section>
    );
}
