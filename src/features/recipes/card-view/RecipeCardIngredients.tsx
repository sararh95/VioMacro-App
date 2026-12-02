import type { Ingredient } from '../recipeService';

export function formatCardIngredient(ingredient: Ingredient, savedIngredient?: Ingredient) {
    const primary = [ingredient.quantity, ingredient.unit].filter(Boolean).join(' ');
    const matchesSavedLine = savedIngredient !== undefined
        && ingredient.item === savedIngredient.item
        && ingredient.quantity === savedIngredient.quantity
        && ingredient.unit === savedIngredient.unit;
    const alternate = matchesSavedLine
        ? [savedIngredient.altQuantity, savedIngredient.altUnit].filter(Boolean).join(' ')
        : '';
    return [primary, alternate && `(${alternate})`, ingredient.item].filter(Boolean).join(' ');
}

export function RecipeCardIngredients({ ingredients }: { ingredients: (Ingredient & { display: string })[] }) {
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
                    {lines.map((line, index) => (
                        <label key={index} className="flex cursor-pointer items-start gap-3 rounded-xl px-2 py-3 hover:bg-white dark:hover:bg-gray-900">
                            <input type="checkbox" className="mt-0.5 size-5 shrink-0 rounded-full border-2 border-gray-200 text-primary focus:ring-primary" />
                            <span className="whitespace-pre-wrap text-gray-700 [overflow-wrap:anywhere] dark:text-gray-300">
                                {line.display}{line.note && ` – ${line.note}`}
                            </span>
                        </label>
                    ))}
                </div>
            ))}
        </section>
    );
}
