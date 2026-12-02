import { formatQuantity, parseIngredientAmount, recipeServings } from '../../../shared/ingredients';
import type { Ingredient, Recipe, RecipeCard } from '../recipeService';

export function batchBehavior(value: Recipe | RecipeCard): 'base' | 'fixed' | 'scales' {
    const card = 'cookTime' in value ? value.card : value;
    if (card?.batchKind) return card.batchKind;
    return (card?.servings ?? 0) > 7 ? 'fixed' : 'scales';
}

export function clampPortions(value: number): number {
    return Number.isNaN(value) ? 1 : Math.min(7, Math.max(1, Math.round(value)));
}

export function cardBaseServings(recipe: Recipe): number {
    const saved = recipe.servings;
    return Number.isFinite(saved) && saved > 0 ? saved : recipeServings(recipe.card?.servings);
}

export function cardSizeToMark(card: RecipeCard, baseServings: number, portions: number): number | undefined {
    const size = card.servings;
    if (size !== undefined && Number.isFinite(size) && size > 0 && (portions !== size || baseServings !== size)) {
        return size;
    }
}

export function parseGrams(text: string): number | null {
    const amount = text.trim();
    if (!/^(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)$/.test(amount)) return null;
    const number = Number(amount.replaceAll(',', ''));
    return Number.isFinite(number) ? number : null;
}

const kitchenFractions = [0, 1 / 8, 1 / 4, 1 / 3, 3 / 8, 1 / 2, 5 / 8, 2 / 3, 3 / 4, 7 / 8, 1];
const amountQualifier = /^(about|scant|heaping|generous|rounded|level|around|roughly)\s+/i;
const exactTolerance = 1e-9;
const alternateFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const smallAlternateFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });

function scalePlainAmount(ingredient: Ingredient, factor: number): string | undefined {
    const quantity = ingredient.quantity.trim();
    const qualifier = quantity.match(amountQualifier);
    const parsed = parseIngredientAmount({ ...ingredient, quantity: quantity.slice(qualifier?.[0].length ?? 0) });
    if (!parsed || parsed.qualitative || parsed.separator) return;

    const actual = parsed.min * factor;
    if (!Number.isFinite(actual)) return;
    const whole = Math.floor(actual);
    const fraction = actual - whole;
    const nearest = kitchenFractions.reduce((best, candidate) => (
        Math.abs(fraction - candidate) < Math.abs(fraction - best) - exactTolerance ? candidate : best
    ));
    const rounded = whole + nearest;
    const difference = Math.abs(actual - rounded);
    if (difference > actual * 0.10 + exactTolerance) return;

    const word = difference <= exactTolerance ? qualifier?.[1] : 'about';
    return [word, formatQuantity(rounded), ingredient.unit].filter(Boolean).join(' ');
}

export function formatCardIngredientLine(
    ingredient: Ingredient,
    saved: Ingredient | undefined,
    factor: number,
    wordingServings: number | undefined,
): string {
    const primary = [ingredient.quantity, ingredient.unit].filter(Boolean).join(' ');
    const alternate = [saved?.altQuantity, saved?.altUnit].filter(Boolean).join(' ');
    const scale = ingredient.scale ?? saved?.scale;
    if (factor === 1 || !ingredient.quantity?.trim() || scale === 'portion' || scale === 'none') {
        return [primary, alternate && '(' + alternate + ')', ingredient.item].filter(Boolean).join(' ');
    }

    const precise = parseGrams(saved?.altQuantity ?? '');
    const scaled = precise === null ? undefined : precise * factor;
    const scaledAlternate = scaled !== undefined && Number.isFinite(scaled)
        ? [(scaled < 10 ? smallAlternateFormat : alternateFormat).format(scaled), saved?.altUnit].filter(Boolean).join(' ')
        : '';
    const plain = scalePlainAmount(ingredient, factor);
    if (plain) {
        return [plain, scaledAlternate && '(' + scaledAlternate + ')', ingredient.item].filter(Boolean).join(' ');
    }
    const wording = wordingServings === undefined ? primary : primary + ' for ' + wordingServings;
    return (scaledAlternate ? scaledAlternate + ' (card: ' + wording + ')' : wording) + ' ' + ingredient.item;
}

const measurement = String.raw`(?:(?:\d+\s+)?\d+\/\d+|\d+(?:\.\d+)?)`;
const completeExpressions = [
    String.raw`\b\d+(?:\.\d+)?\s*°\s*[CF]\b|\b\d{2,3}(?:\.\d+)?\s*[CF]\b`,
    String.raw`\b` + measurement + String.raw`(?:\s*(?:to|[-–])\s*` + measurement + String.raw`)?[\s-]+(?:seconds?|secs?|minutes?|mins?|hours?|hrs?)\b`,
    String.raw`\bstep\s+\d+\b|\bsteps\s+\d+(?:(?:\s*,\s*(?:and\s+)?|\s+(?:and|to)\s+|\s*[-–]\s*)\d+)*\b`,
    String.raw`\b` + measurement + String.raw`(?:\s*[x×]\s*` + measurement + String.raw`)*[\s-]*(?:inches|inch|cm|mm|feet|foot|ft)\b`,
];
const safeStepExpressions = new RegExp(completeExpressions.join('|'), 'gi');
const numberWord = /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|dozen|half|halves|thirds?|quarters?|fourths?|fifths?|sixths?|sevenths?|eighths?|ninths?|tenths?)\b/i;

export function stepNeedsCardSize(step: string): boolean {
    return /\d/.test(step.replace(safeStepExpressions, ' ')) || numberWord.test(step);
}
