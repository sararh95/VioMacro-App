import { aggregateIngredients, groceryIngredientKey, normalizeIngredientUnit, parseIngredientAmount, type IngredientInput } from '../../shared/ingredients';
import { batchBehavior, cardBaseServings, compoundUnit, parseGrams } from '../recipes/card-view/portions';
import type { Ingredient, Recipe } from '../recipes/recipeService';

const matchingFields = ['group', 'item', 'quantity', 'unit', 'altQuantity', 'altUnit'] as const;
const plainWaterNames = new Set(['water', 'cold water', 'warm water', 'hot water', 'fresh hot water', 'boiling water', 'ice water']);
const pieceCount = /^(?:about\s+)?\d+(?:\.\d+)?(?:\s*(?:to|[-–])\s*\d+(?:\.\d+)?)?\s+pieces?$/i;

const amountWords = /^(?:up\s+to|(?:an?\s+)?(?:about|scant|heaping|generous|rounded|level|around|roughly))\s+/i;
const mixedUnits = new Map([
    ['pinch', { kind: 'spoons', size: 1 / 16 }], ['tsp', { kind: 'spoons', size: 1 }],
    ['tbsp', { kind: 'spoons', size: 3 }], ['cups', { kind: 'spoons', size: 48 }],
    ['oz', { kind: 'weight', size: 1 }], ['lbs', { kind: 'weight', size: 16 }],
]);

/** Read a changed amount as the cook wrote it: "about 4" lb., "4 lb. 3" oz. or "1/3 cup plus 1" Tbsp. */
function writtenAmount({ item, quantity: saved, unit = '' }: Ingredient): { quantity: string | number; unit: string } | undefined {
    if (typeof saved !== 'string' || typeof unit !== 'string') return;
    const quantity = saved.trim().replace(amountWords, '');
    const isMixedUnit = compoundUnit.test(unit.replace(/\([^()]*\)/g, ''));
    if (!isMixedUnit && parseIngredientAmount({ item, quantity, unit })) return { quantity, unit };

    let total = 0;
    let first: { kind: string; size: number; unit: string } | undefined;
    const parts = (quantity + ' ' + unit).trim()
        .replace(/([a-z]\.?)\s+(?:(?:plus|and)\s+)?(?=[\d\u00bc-\u00be\u2150-\u215e])/gi, '$1|').split('|');
    for (const part of parts) {
        const amount = parseIngredientAmount({ item, amount: part });
        // Words after the unit ("tsp. lightly packed") are not needed to buy it; "minus" or "or" change the amount.
        const [, name = '', words = ''] = normalizeIngredientUnit(amount?.unit ?? '').match(/^(?:small )?([a-z]+)\b(.*)$/) ?? [];
        const measure = mixedUnits.get(name);
        if (!amount || !measure || compoundUnit.test(words) || (first && first.kind !== measure.kind)) return;
        first ??= { ...measure, unit: name };
        total += amount.max * measure.size;
    }
    return first && { quantity: total / first.size, unit: first.unit };
}

export function takeUnusedCardLine(ingredient: Ingredient, unused: Ingredient[]): Ingredient | undefined {
    let firstMatch = -1;
    for (const [index, line] of unused.entries()) {
        if (!line || !matchingFields.every(field => (line[field] ?? '') === (ingredient[field] ?? ''))) continue;

        if ((line.note ?? '') === (ingredient.note ?? '')) return unused.splice(index, 1)[0];
        if (firstMatch === -1) firstMatch = index;
    }
    return firstMatch === -1 ? undefined : unused.splice(firstMatch, 1)[0];
}

export interface CardGroceryEntry {
    ingredient: IngredientInput;
    factor: number;
    alternate?: { quantity: number; unit: string };
    canMergeMetric?: boolean;
}

function cardAlternate(line?: Ingredient): CardGroceryEntry['alternate'] {
    const quantity = typeof line?.altQuantity === 'string' ? parseGrams(line.altQuantity) : null;
    const unit = typeof line?.altUnit === 'string'
        ? line.altUnit.trim().match(/^(g|kg|ml|l|oz|lb)\.?(?:\s|$)/i)?.[1].toLowerCase()
        : undefined;
    return quantity !== null && unit ? { quantity, unit } : undefined;
}

export function cardGroceryEntries(recipe: Recipe, meals: number) {
    const entries: CardGroceryEntry[] = [];
    let skippedCount = 0;
    if (!recipe.card) return { entries, skippedCount };

    const unused = [...(recipe.card.ingredients ?? [])];
    const ratio = meals / cardBaseServings(recipe);
    const batchFactor = batchBehavior(recipe) === 'scales' ? ratio : Math.ceil(ratio);

    const savedNames = new Set((recipe.ingredients ?? []).map(ingredient => ingredient?.item));

    // Reserve exact matches before a renamed line can borrow an unused amount.
    const matched: { ingredient: Ingredient; cardLine?: Ingredient }[] = [];
    for (const ingredient of recipe.ingredients ?? []) {
        if (!ingredient || typeof ingredient !== 'object' || Array.isArray(ingredient)) {
            skippedCount++;
            continue;
        }
        matched.push({ ingredient, cardLine: takeUnusedCardLine(ingredient, unused) });
    }

    for (const match of matched) {
        const { ingredient } = match;
        const name = typeof ingredient.item === 'string' ? ingredient.item.split(',', 1)[0].trim().toLowerCase() : '';
        if (plainWaterNames.has(name)) continue;

        const everyday = parseIngredientAmount(ingredient);
        const useEveryday = everyday && (everyday.qualitative || !compoundUnit.test(ingredient.unit ?? ''))
            && normalizeIngredientUnit(everyday.unit).length <= 50;
        let { cardLine } = match;
        let alternate = cardAlternate(cardLine);
        if (!cardLine && !useEveryday && ingredient.scale !== 'none') {
            // A card line whose food is still in the recipe was changed, not renamed.
            const index = unused.findIndex(line => line && !savedNames.has(line.item) && matchingFields.every(field => (
                field === 'item' || (line[field] ?? '') === (ingredient[field] ?? '')
            )));
            const renamedAlternate = cardAlternate(unused[index]);
            if (renamedAlternate && renamedAlternate.quantity > 0 && /^(?:g|kg|ml|l)$/.test(renamedAlternate.unit)) {
                cardLine = unused.splice(index, 1)[0];
                alternate = renamedAlternate;
            }
        }

        const scale = ingredient.scale ?? cardLine?.scale;
        if (scale === 'none') continue;
        const factor = scale === 'portion' ? meals : batchFactor;
        const item = typeof ingredient.item !== 'string' ? ingredient.item
            : ingredient.item.replace(/\([^()]*\)|\[[^\]]*\]/g, bracket => (
                pieceCount.test(bracket.slice(1, -1).trim()) ? ' ' : bracket
            ));
        const plainMetricAlternate = typeof cardLine?.altUnit === 'string' && /^(?:g|ml)\.?$/i.test(cardLine.altUnit.trim());

        if (useEveryday) {
            entries.push({ ingredient: { ...ingredient, item }, factor, alternate: plainMetricAlternate ? alternate : undefined });
        } else if (alternate) {
            entries.push({ ingredient: { item, ...alternate }, factor, canMergeMetric: plainMetricAlternate });
        } else {
            const written = writtenAmount(ingredient);
            if (written) entries.push({ ingredient: { item, ...written }, factor });
            else skippedCount++;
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
                const quantity = amount.unit === unit && entry.canMergeMetric !== false ? amount.quantity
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
