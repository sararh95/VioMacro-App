import { Fragment } from 'react';
import { takeUnusedCardLine } from '../../groceries/card-groceries';
import type { Ingredient, RecipeCard } from '../recipeService';
import TickRow from '../components/TickRow';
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
        const parts = formatCardIngredientLine(ingredient, saved, factor, savedServings, card.servings);
        return { ...ingredient, parts };
    });
}

type CardIngredient = ReturnType<typeof formatCardIngredients>[number];

export function IngredientText({ amount, alternate = '', name }: { amount: string; alternate?: string; name: string }) {
    const parts = [
        { text: amount, look: 'font-bold text-violet-700 dark:text-[#C4B5FD]' },
        { text: alternate, look: 'text-gray-500 dark:text-[#B5AFC6]' },
        { text: name, look: 'block text-black dark:text-white' },
    ].filter(({ text }) => text);
    return parts.map(({ text, look }, index) => <Fragment key={look}>{index > 0 && ' '}<span className={look}>{text}</span></Fragment>);
}

function CardIngredientText({ line, originalSize }: {
    line: CardIngredient;
    originalSize?: number;
}) {
    const [amount, alternate, name] = line.parts;
    const markName = originalSize !== undefined && needsCardSize(line.item ?? '');
    const markNote = originalSize !== undefined && !!line.note && needsCardSize(line.note);
    const markerClass = 'block text-sm text-gray-600 dark:text-gray-400';
    return (
        <>
            <IngredientText amount={amount} alternate={alternate} name={name} />
            {markName && <span className={markerClass}>This name is written for {originalSize} portions</span>}
            {line.note && !markName && <span className="sr-only"> – </span>}
            {line.note && <span className="block text-sm text-gray-600 dark:text-[#B5AFC6]">{line.note}</span>}
            {markNote && <span className={markerClass}>This note is written for {originalSize} portions</span>}
        </>
    );
}

export function RecipeCardIngredients({ ingredients, originalSize, guided = false }: {
    ingredients: CardIngredient[];
    originalSize?: number;
    guided?: boolean;
}) {
    if (!ingredients.length) return null;

    const groups = new Map<string, typeof ingredients>();
    for (const ingredient of ingredients) {
        const group = ingredient.group ?? '';
        const lines = groups.get(group) ?? [];
        lines.push(ingredient);
        groups.set(group, lines);
    }

    const ingredientGroups = [...groups].map(([group, lines]) => (
        <div key={group}>
            {group && <h4 className="px-2 pt-2 text-lg font-bold [overflow-wrap:anywhere]">{group}</h4>}
            {originalSize !== undefined && needsCardSize(group) && (
                <p className="px-2 text-sm text-gray-600 dark:text-gray-400">This heading is written for {originalSize} portions</p>
            )}
            {guided ? (
                <ul className="space-y-3">
                    {lines.map((line, index) => (
                        <li key={index} className="relative border-b border-slate-200 pb-2 text-sm text-slate-700 last:border-0 last:pb-0 whitespace-pre-wrap [overflow-wrap:anywhere] dark:border-white/5 dark:text-slate-200">
                            <CardIngredientText line={line} originalSize={originalSize} />
                        </li>
                    ))}
                </ul>
            ) : (
                <div className="tick-box mt-2 divide-y divide-gray-200 dark:divide-surface-border">
                    {lines.map((line, index) => (
                        <TickRow key={index}>
                            <CardIngredientText line={line} originalSize={originalSize} />
                        </TickRow>
                    ))}
                </div>
            )}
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
