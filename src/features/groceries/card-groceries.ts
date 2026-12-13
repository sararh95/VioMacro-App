import { aggregateIngredients, groceryIngredientKey, normalizeIngredientUnit, parseIngredientAmount, type IngredientInput } from '../../shared/ingredients';
import { batchBehavior, cardBaseServings, compoundUnit, hasCardSizeNumber, parseGrams } from '../recipes/card-view/portions';
import type { Ingredient, Recipe } from '../recipes/recipeService';

const amountFields = ['group', 'quantity', 'unit', 'altQuantity', 'altUnit'] as const;
const plainWaterNames = new Set(['water', 'cold water', 'warm water', 'hot water', 'fresh hot water', 'boiling water', 'ice water']);

export function takeUnusedCardLine(ingredient: Ingredient, unused: Ingredient[]): Ingredient | undefined {
    const sameAmount = (line: Ingredient) => amountFields.every(field => (line[field] ?? '') === (ingredient[field] ?? ''));
    let firstMatch = -1;
    for (const [index, line] of unused.entries()) {
        if (!line || (line.item ?? '') !== (ingredient.item ?? '') || !sameAmount(line)) continue;

        if ((line.note ?? '') === (ingredient.note ?? '')) return unused.splice(index, 1)[0];
        if (firstMatch === -1) firstMatch = index;
    }
    const match = firstMatch === -1 ? unused.findIndex(line => line && sameAmount(line)) : firstMatch;
    return match === -1 ? undefined : unused.splice(match, 1)[0];
}

export interface CardGroceryEntry {
    ingredient: IngredientInput;
    factor: number;
    alternate?: { quantity: number; unit: string };
}

export function cardGroceryEntries(recipe: Recipe, meals: number) {
    const entries: CardGroceryEntry[] = [];
    let skippedCount = 0;
    if (!recipe.card) return { entries, skippedCount };

    const unused = [...(recipe.card.ingredients ?? [])];
    const ratio = meals / cardBaseServings(recipe);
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
        const item = factor === 1 || typeof ingredient.item !== 'string' ? ingredient.item
            : ingredient.item.replace(/\([^()]*\)|\[[^\]]*\]/g, bracket => (
                /\bpieces?\b/i.test(bracket) && hasCardSizeNumber(bracket) ? ' ' : bracket
            ));

        const quantity = typeof cardLine?.altQuantity === 'string' ? parseGrams(cardLine.altQuantity) : null;
        const unit = typeof cardLine?.altUnit === 'string'
            ? cardLine.altUnit.trim().match(/^(g|kg|ml|l|oz|lb)\.?(?:\s|$)/i)?.[1].toLowerCase()
            : undefined;
        const alternate = quantity !== null && unit ? { quantity, unit } : undefined;
        const everyday = parseIngredientAmount(ingredient);
        if (everyday && (everyday.qualitative || !compoundUnit.test(ingredient.unit ?? ''))
            && normalizeIngredientUnit(everyday.unit).length <= 50) {
            entries.push({ ingredient: { ...ingredient, item }, factor, alternate });
        } else if (alternate) {
            entries.push({ ingredient: { item, ...alternate }, factor });
        } else {
            skippedCount++;
        }
    }
    return { entries, skippedCount };
}

export function useCommonCardMetric(entries: CardGroceryEntry[]): void {
    const byName = new Map<string, { entry: CardGroceryEntry; quantity: number; unit: string; key: string }[]>();
    for (const entry of entries) {
        const { ingredient } = entry;
        const amount = parseIngredientAmount(ingredient);
        if (!amount || typeof ingredient.item !== 'string') continue;
        const nameKey = groceryIngredientKey(ingredient.item, '');
        const unit = normalizeIngredientUnit(amount.unit);
        const group = byName.get(nameKey) ?? [];
        group.push({ entry, quantity: amount.max, unit, key: groceryIngredientKey(ingredient.item, unit) });
        byName.set(nameKey, group);
    }

    for (const group of byName.values()) {
        if (new Set(group.map(amount => amount.key)).size < 2) continue;
        for (const unit of ['g', 'ml']) {
            const converted = group.flatMap(amount => {
                const { entry } = amount;
                const quantity = amount.unit === unit ? amount.quantity
                    : entry.alternate?.unit === unit ? entry.alternate.quantity : undefined;
                return quantity ? [{ ingredient: { item: entry.ingredient.item, quantity, unit }, factor: entry.factor }] : [];
            });
            // Keep the everyday entries if a metric total would exceed the saved list's limits.
            if (converted.length !== group.length || aggregateIngredients(converted).skippedCount > 0) continue;
            for (const [index, { entry }] of group.entries()) entry.ingredient = converted[index].ingredient;
            break;
        }
    }
}
