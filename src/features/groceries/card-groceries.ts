import { normalizeIngredientUnit, parseIngredientAmount, recipeServings, type IngredientInput } from '../../shared/ingredients';
import { batchBehavior, compoundUnit, parseGrams } from '../recipes/card-view/portions';
import type { Ingredient, Recipe } from '../recipes/recipeService';

const matchingFields = ['group', 'item', 'quantity', 'unit', 'altQuantity', 'altUnit'] as const;
const plainWaterNames = new Set(['water', 'cold water', 'warm water', 'hot water', 'fresh hot water', 'boiling water', 'ice water']);

export function takeUnusedCardLine(ingredient: Ingredient, unused: Ingredient[]): Ingredient | undefined {
    let firstMatch = -1;
    for (const [index, line] of unused.entries()) {
        if (!line || !matchingFields.every(field => (line[field] ?? '') === (ingredient[field] ?? ''))) continue;

        if ((line.note ?? '') === (ingredient.note ?? '')) return unused.splice(index, 1)[0];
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
        const name = typeof ingredient.item === 'string' ? ingredient.item.split(',', 1)[0].trim().toLowerCase() : '';
        if (plainWaterNames.has(name)) continue;

        const scale = ingredient.scale ?? cardLine?.scale;
        if (scale === 'none') continue;
        const factor = scale === 'portion' ? meals : batchFactor;

        const everyday = parseIngredientAmount(ingredient);
        if (everyday && (everyday.qualitative || !compoundUnit.test(ingredient.unit ?? ''))
            && normalizeIngredientUnit(everyday.unit).length <= 50) {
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
