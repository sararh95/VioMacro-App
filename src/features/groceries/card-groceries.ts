import { parseIngredientAmount, recipeServings, type IngredientInput } from '../../shared/ingredients';
import { batchBehavior, parseGrams } from '../recipes/card-view/portions';
import type { Ingredient, Recipe } from '../recipes/recipeService';

function takeUnusedCardLine(ingredient: Ingredient, unused: Ingredient[]): Ingredient | undefined {
    let firstMatch = -1;
    for (const [index, line] of unused.entries()) {
        if (!line || line.group !== ingredient.group || line.item !== ingredient.item
            || line.quantity !== ingredient.quantity || line.unit !== ingredient.unit
            || line.altQuantity !== ingredient.altQuantity || line.altUnit !== ingredient.altUnit) continue;

        if (line.note === ingredient.note) return unused.splice(index, 1)[0];
        if (firstMatch === -1) firstMatch = index;
    }
    return firstMatch === -1 ? undefined : unused.splice(firstMatch, 1)[0];
}

export function cardGroceryEntries(recipe: Recipe, meals: number) {
    const entries: { ingredient: IngredientInput; factor: number }[] = [];
    let skippedCount = 0;
    if (!recipe.card) return { entries, skippedCount };

    const unused = [...(recipe.card.ingredients ?? [])];
    const ratio = meals / recipeServings(recipe.servings);
    const batchFactor = batchBehavior(recipe) === 'scales' ? ratio : Math.ceil(ratio);

    for (const ingredient of recipe.ingredients ?? []) {
        if (!ingredient || typeof ingredient !== 'object' || Array.isArray(ingredient)) {
            skippedCount++;
            continue;
        }
        const cardLine = takeUnusedCardLine(ingredient, unused);
        if (ingredient.scale === 'none') continue;
        const factor = ingredient.scale === 'portion' ? meals : batchFactor;

        if (parseIngredientAmount(ingredient)) {
            entries.push({ ingredient, factor });
            continue;
        }

        const quantity = typeof cardLine?.altQuantity === 'string' ? parseGrams(cardLine.altQuantity) : null;
        const unit = typeof cardLine?.altUnit === 'string'
            ? cardLine.altUnit.trim().match(/^(g|kg|ml|l|oz|lb)\.?(?:\s|$)/i)?.[1]
            : undefined;
        if (quantity === null || !unit) {
            skippedCount++;
            continue;
        }
        entries.push({ ingredient: { item: ingredient.item, quantity, unit }, factor });
    }
    return { entries, skippedCount };
}
