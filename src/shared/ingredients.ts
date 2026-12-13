/** Ingredient amounts shared by recipe views, cooking and grocery generation. */
export interface IngredientInput {
    item: string;
    quantity?: unknown;
    unit?: unknown;
    amount?: unknown;
}

export interface IngredientAmount {
    min: number;
    max: number;
    unit: string;
    quantityText: string;
    separator: string;
    qualitative: boolean;
}

const vulgar: Record<string, string> = { '¼': '1/4', '½': '1/2', '¾': '3/4', '⅐': '1/7', '⅑': '1/9', '⅒': '1/10', '⅓': '1/3', '⅔': '2/3', '⅕': '1/5', '⅖': '2/5', '⅗': '3/5', '⅘': '4/5', '⅙': '1/6', '⅚': '5/6', '⅛': '1/8', '⅜': '3/8', '⅝': '5/8', '⅞': '7/8' };
// GB6: "1,5" is a decimal comma (1 or 2 digits after it). "1,000" leaves a digit behind and is refused below.
const numericToken = '(?:(?:\\d+\\s+)?\\d+\\s*/\\s*\\d+|\\+?(?:\\d+,\\d{1,2}|\\d+(?:\\.\\d*)?|\\.\\d+)(?:e[+-]?\\d+)?)';
const numericPrefix = new RegExp(`^(${numericToken})(\\s*(?:[-–]|\\bto\\b)\\s*(${numericToken}))?\\s*(.*)$`, 'i');
const qualitativeUnit = /^(?:(?:a\s+)?(?:pinch|dash)\b.*|to taste|as needed)$/i;

function asciiFractions(value: string): string {
    return value.replace(/(\d)\s*([¼½¾⅐⅑⅒⅓⅔⅕⅖⅗⅘⅙⅚⅛⅜⅝⅞])/g, '$1 $2')
        .replace(/[¼½¾⅐⅑⅒⅓⅔⅕⅖⅗⅘⅙⅚⅛⅜⅝⅞]/g, char => vulgar[char]);
}

function scalar(value: string): number | null {
    const raw = asciiFractions(value.trim());
    const fraction = raw.match(/^(?:(\d+)\s+)?(\d+)\s*\/\s*(\d+)$/);
    let result: number;
    if (fraction) {
        if (Number(fraction[3]) === 0) return null;
        result = Number(fraction[1] || 0) + Number(fraction[2]) / Number(fraction[3]);
    } else {
        if (!/^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)) return null;
        result = Number(raw);
    }
    return Number.isFinite(result) && result > 0 ? result : null;
}

/** Parse the entire quantity token before conversion; malformed/zero is absent. */
export function parseIngredientAmount(ingredient: IngredientInput): IngredientAmount | null {
    const structured = ingredient.quantity !== undefined;
    const value = structured ? ingredient.quantity : ingredient.amount;
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    const raw = String(value).trim();
    // N8/B16: the recipe form saves salt as a blank quantity with the unit "to taste"
    // or "Pinch"; an imported recipe may hold 0. Then the unit is the amount: 1 x
    // that unit. Number('') is 0, so one check covers blank and zero.
    const formUnit = structured && typeof ingredient.unit === 'string' ? ingredient.unit.trim() : '';
    if (Number(raw) === 0 && qualitativeUnit.test(formUnit)) {
        return { min: 1, max: 1, unit: formUnit, quantityText: '', separator: '', qualitative: true };
    }
    if (!raw) return null;
    if (qualitativeUnit.test(raw)) {
        return { min: 1, max: 1, unit: raw, quantityText: '', separator: '', qualitative: true };
    }
    const match = asciiFractions(raw).match(numericPrefix);
    if (!match || (structured && match[4])) return null;
    const min = scalar(match[1].replace(',', '.'));
    const max = match[3] === undefined ? min : scalar(match[3].replace(',', '.'));
    if (min === null || max === null || max < min) return null;
    const unit = structured ? formUnit : match[4].trim();
    // Legacy suffixes may start with descriptive punctuation, e.g. ", juice
    // and zest" or "(14 oz) cans", but never a broken numeric continuation.
    if (!structured && (/^[\d./+\-–]|^,\s*\d|^to\b/i.test(unit))) return null;
    const separator = match[2]?.replace(match[3], '') || '';
    // Preserve the original spelling (including Unicode and range separators)
    // at the recipe's base yield. Only the numeric prefix is scaled in views.
    const quantityText = structured ? raw : raw.slice(0, raw.length - match[4].length).trim();
    return { min, max, unit: unit || 'pcs', quantityText, separator, qualitative: false };
}

export function recipeServings(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 1;
}

export function scaleIngredientAmount(amount: IngredientAmount, factor: number): IngredientAmount {
    if (!Number.isFinite(factor) || factor <= 0) throw new Error('Invalid ingredient serving scale');
    if (amount.qualitative) return amount;
    const min = amount.min * factor;
    const max = amount.max * factor;
    if (!Number.isFinite(min) || !Number.isFinite(max) || min <= 0 || max <= 0) throw new Error('Ingredient quantity is outside the supported range');
    return { ...amount, min, max, quantityText: factor === 1 ? amount.quantityText : '' };
}

/** Round the whole value; common exact fractions retain cooking notation. */
export function formatQuantity(value: number | string): string {
    const number = typeof value === 'number' ? value : scalar(value);
    if (number === null || !Number.isFinite(number)) return '';
    if (number === 0) return '0';
    const whole = Math.floor(number);
    const part = number - whole;
    const fractions: [number, string][] = [[0.125, '1/8'], [0.25, '1/4'], [1 / 3, '1/3'], [0.375, '3/8'], [0.5, '1/2'], [0.625, '5/8'], [2 / 3, '2/3'], [0.75, '3/4'], [0.875, '7/8']];
    const fraction = fractions.find(([n]) => Math.abs(part - n) < 1e-8)?.[1];
    if (fraction) return whole > 0 ? `${whole} ${fraction}` : fraction;
    const rounded = Math.round((number + Number.EPSILON) * 100) / 100;
    return String(rounded === 0 && number > 0 ? Number(number.toPrecision(3)) : rounded);
}

export function formatIngredientAmount(ingredient: IngredientInput, factor = 1): string {
    const parsed = parseIngredientAmount(ingredient);
    if (!parsed) {
        // Views retain unrecognized legacy wording; groceries never fabricate a
        // number from it. An explicitly invalid structured value stays visible.
        return ingredient.quantity !== undefined
            ? [ingredient.quantity, ingredient.unit].filter(v => typeof v === 'string' || typeof v === 'number').join(' ').trim()
            : (typeof ingredient.amount === 'string' ? ingredient.amount.trim() : '');
    }
    const amount = scaleIngredientAmount(parsed, factor);
    if (amount.qualitative) return amount.unit;
    const quantity = amount.quantityText || (amount.separator
        ? `${formatQuantity(amount.min)}${amount.separator}${formatQuantity(amount.max)}`
        : formatQuantity(amount.max));
    return `${quantity} ${amount.unit}`;
}

const aliases: Record<string, string> = {
    cup: 'cups', cups: 'cups', tablespoon: 'tbsp', tablespoons: 'tbsp', tbsp: 'tbsp', teaspoon: 'tsp', teaspoons: 'tsp', tsp: 'tsp',
    gram: 'g', grams: 'g', g: 'g', kilogram: 'kg', kilograms: 'kg', kg: 'kg', pound: 'lbs', pounds: 'lbs', lb: 'lbs', lbs: 'lbs',
    ounce: 'oz', ounces: 'oz', oz: 'oz', milliliter: 'ml', milliliters: 'ml', ml: 'ml', liter: 'l', liters: 'l', l: 'l',
    clove: 'cloves', cloves: 'cloves', egg: 'eggs', eggs: 'eggs', piece: 'pcs', pieces: 'pcs', pc: 'pcs', pcs: 'pcs',
    unit: 'pcs', units: 'pcs', stick: 'sticks', sticks: 'sticks',
    // The recipe form uses size labels as countable units. Keep sizes distinct;
    // registering them also lets quick-add recognize the same vocabulary.
    large: 'large', medium: 'medium', small: 'small',
    can: 'cans', cans: 'cans', slice: 'slices', slices: 'slices', stalk: 'stalks', stalks: 'stalks',
    // GA11/GA12: short forms people type in quick add, and two more things bought whole.
    tbs: 'tbsp', tbsps: 'tbsp', tsps: 'tsp', bunch: 'bunches', bunches: 'bunches', head: 'heads', heads: 'heads',
};

export function normalizeIngredientUnit(unit: string): string {
    const clean = unit.trim().toLowerCase().replace(/\s+/g, ' ');
    // A leading package size describes one unit; normalize the count noun only.
    // GA11: a known unit word loses one trailing dot ("tsp." is "tsp"); an unknown word keeps it.
    return clean.replace(/^(\([^)]*\)\s*)?([a-z]+)\b(\.?)/, (_match, size, word, dot) => `${size || ''}${Object.hasOwn(aliases, word) ? aliases[word] : word + dot}`);
}

export function groceryIngredientKey(name: string, unit: string): string {
    const normalized = normalizeIngredientUnit(unit);
    // Share identity for complete packaged counts without changing display units.
    const leading = normalized.match(/^(\([^()]+\))\s*([a-z]+)$/);
    const trailing = normalized.match(/^([a-z]+)\s*(\([^()]+\))$/);
    const countUnit = leading?.[2] ?? trailing?.[1];
    const packageSize = leading?.[1] ?? trailing?.[2];
    const identityUnit = countUnit && packageSize && countable(countUnit)
        ? `${countUnit} ${packageSize}` : normalized;
    return JSON.stringify([name.trim().toLowerCase().replace(/\s+/g, ' '), identityUnit]);
}

function countable(unit: string): boolean {
    const countUnit = unit.replace(/^\([^)]*\)\s*/, '');
    return /^(?:pcs|cloves|eggs|cans|slices|stalks|sticks|large|medium|small|heads|bunches)\b/.test(countUnit) || unit.startsWith(',');
}

function roundedGroceryQuantity(quantity: number, unit: string): number {
    return countable(unit) ? Math.ceil(quantity - Math.min(1e-9, quantity * Number.EPSILON * 8)) : quantity;
}

export interface IngredientTotal { name: string; quantity: number; unit: string; aisle: string }

/** Full-precision portion totals; countable rounding happens once at the end. */
export function aggregateIngredients(entries: { ingredient: IngredientInput; factor: number }[]): { items: IngredientTotal[]; skippedCount: number } {
    const totals = new Map<string, IngredientTotal>();
    let skippedCount = 0;
    for (const { ingredient, factor } of entries) {
        if (!ingredient || typeof ingredient !== 'object' || Array.isArray(ingredient)) {
            skippedCount++;
            continue;
        }
        const parsed = parseIngredientAmount(ingredient);
        if (!parsed || typeof ingredient.item !== 'string') {
            skippedCount++;
            continue;
        }
        const name = ingredient.item.trim().replace(/\s+/g, ' ');
        const unit = normalizeIngredientUnit(parsed.unit);
        if (!name || name.length > 200 || !unit || unit.length > 50) {
            skippedCount++;
            continue;
        }
        let amount: IngredientAmount;
        try {
            amount = scaleIngredientAmount(parsed, factor);
        } catch {
            skippedCount++;
            continue;
        }
        const key = groceryIngredientKey(name, unit);
        const prior = totals.get(key);
        const quantity = amount.qualitative ? 1 : (prior?.quantity || 0) + amount.max;
        // Check the value that would be written before accepting this contribution.
        // Keep full precision in totals so valid countable amounts round only once.
        if (!Number.isFinite(quantity) || quantity <= 0 || roundedGroceryQuantity(quantity, unit) > 100000) {
            skippedCount++;
            continue;
        }
        totals.set(key, { name: prior?.name || name, quantity, unit, aisle: guessAisle(name) });
    }
    const items = [...totals.values()].map(item => ({ ...item,
        quantity: roundedGroceryQuantity(item.quantity, item.unit),
    }));
    return { items, skippedCount };
}

export function guessAisle(name: string): string {
    const words = name.toLowerCase().replace(/[^a-z]+/g, ' ').trim();
    if (/\bfresh\b/.test(words) && /\b(?:(?:thyme|oregano|basil|parsley|cilantro|coriander|mint|dill|sage|chive|ginger)s?|rosemary|rosemaries)\b/.test(words)) return 'Produce';
    if (/\b(?:yogurts?|kefirs?)\b/.test(words)) return 'Dairy';
    if (/\b(?:black pepper|white pepper|peppercorns?|peanut butter|almond butter|canned|spices?|oils?|vinegars?|powders?|pastes?|broths?|stocks?|sweeteners?|extracts?|sauces?|soups?|seeds?|crushed tomatoes|coconut milk|ground cloves?|honey|baking soda|bay leaves|potato starch(?:es)?)\b/.test(words)) return 'Pantry';
    if (/\b(?:cumins?|corianders?|turmerics?|paprikas?|achiotes?|cinnamons?|nutmegs?|cardamoms?|cayennes?|allspices?|dried|ground (?:ginger|thyme|basil|parsley|rosemary|oregano)s?)\b/.test(words)) return 'Pantry';
    // These are food families (blueberry/berries, whitefish, walnuts), rather
    // than arbitrary substring matches such as "egg" inside "eggplant".
    if (/\b[a-z]*(?:berry|berries)\b/.test(words)) return 'Produce';
    if (/\b(?:apples?|bananas?|spinach|avocados?|fruits?|vegetables?|lemons?|limes?|onions?|garlic|tomatoes|tomato|potatoes|potato|carrots?|peppers?|cilantro|herbs?|lettuce|salad|berries|blueberries|strawberries|raspberries|eggplants?)\b/.test(words)) return 'Produce';
    if (/\b(?:celery|celeries|mushrooms?|romaines?|kiwis?|scallions?|pineapples?|cucumbers?|zucchinis?|cabbages?|broccolis?|cauliflowers?|kales?|mango(?:e?s)?|peach(?:es)?|pears?|grapes?|gingers?)\b/.test(words)) return 'Produce';
    if (/\b(?:greens|shallots?|oranges?|thymes?|basils?|parsleys?|rosemary|rosemaries|oreganos?)\b/.test(words)) return 'Produce';
    if (/\b[a-z]*fish\b/.test(words)) return 'Proteins';
    if (/\b(?:chicken|beef|pork|tofu|eggs?|fish|salmon|tuna|steak|turkey|meat|sausages?|bacon|shrimps?)\b/.test(words)) return 'Proteins';
    if (/\b(?:salts?|(?:corn)?starch(?:es)?|gelatins?|mustards?|cookies?|crackers?|alluloses?|citrates?)\b/.test(words)) return 'Pantry';
    if (/\b(?:oatmeal|almonds?|[a-z]*nuts?|[a-z]*beans?|[a-z]*seeds?)\b/.test(words)) return 'Pantry';
    if (/\b(?:rice|pasta|bread|cereal|oats?|quinoa|flour|sugar|oils?|sauces?|cans?|beans?|lentils?|nuts?|seeds?)\b/.test(words)) return 'Pantry';
    if (/\b(?:milk|cheese|butter|cream|mozzarellas?|parmesans?|cotijas?|ghees?|fetas?|ricottas?|cheddars?)\b/.test(words)) return 'Dairy';
    return 'Other';
}

export function parseGroceryInput(text: string): IngredientTotal | null {
    const raw = text.trim();
    if (!raw) return null;
    if (!/^[\d.+\-¼½¾⅐⅑⅒⅓⅔⅕⅖⅗⅘⅙⅚⅛⅜⅝⅞]/.test(raw)) return { name: raw, quantity: 1, unit: 'pcs', aisle: guessAisle(raw) };
    const parsed = parseIngredientAmount({ item: '', amount: raw });
    if (!parsed) return null;
    const tail = parsed.unit;
    // GA11: the unit word may end in one dot ("1 lb. ground beef").
    const first = tail.match(/^((?:\([^)]*\)\s*)?([a-z]+)\.?(?:\s+\([^)]*\))?)\s+(.+)$/i);
    const unit = first && Object.hasOwn(aliases, first[2].toLowerCase()) ? first[1] : 'pcs';
    const name = unit === 'pcs' && !first?.[2].match(/^(?:pcs?|pieces?)$/i) ? tail : first![3];
    if (tail === 'pcs' || !name.trim()) return null;
    return aggregateIngredients([{ ingredient: { item: name, quantity: parsed.max, unit }, factor: 1 }]).items[0] || null;
}

// Display copy only: canonical plural units still own saved totals and identity.
const grocerySingularUnits: Record<string, string> = {
    cups: 'cup', tablespoons: 'tablespoon', teaspoons: 'teaspoon', grams: 'gram', kilograms: 'kilogram',
    pounds: 'pound', lbs: 'lb', ounces: 'ounce', milliliters: 'milliliter', liters: 'liter',
    cloves: 'clove', eggs: 'egg', pieces: 'piece', pcs: 'pc', units: 'unit', sticks: 'stick',
    cans: 'can', slices: 'slice', stalks: 'stalk', heads: 'head', bunches: 'bunch',
    pinches: 'pinch', sprigs: 'sprig', leaves: 'leaf', envelopes: 'envelope',
};

const sizeNouns: Record<string, string> = {
    eggs: 'egg', 'egg yolks': 'egg yolk', 'egg whites': 'egg white', onions: 'onion', lemons: 'lemon', limes: 'lime',
    oranges: 'orange', avocados: 'avocado', potatoes: 'potato', 'sweet potatoes': 'sweet potato', tomatoes: 'tomato',
    cucumbers: 'cucumber', carrots: 'carrot', shallots: 'shallot', apples: 'apple', bananas: 'banana', pears: 'pear',
    peaches: 'peach', 'bell peppers': 'bell pepper', tortillas: 'tortilla', 'flour tortillas': 'flour tortilla',
};

function numberForms(singularWords: Record<string, string>) {
    return new Map(Object.entries(singularWords).flatMap(([plural, singular]) => {
        const forms = { singular, plural };
        return [[singular, forms], [plural, forms]] as const;
    }));
}

const unitNumberForms = numberForms(grocerySingularUnits);
const sizeNounNumberForms = numberForms(sizeNouns);

function numberWord(word: string, quantity: number, forms: ReadonlyMap<string, { singular: string; plural: string }>): string {
    const pair = forms.get(word.toLowerCase());
    if (!pair) return word;
    const target = quantity > 0 && quantity <= 1 ? pair.singular : pair.plural;
    if (target === word.toLowerCase()) return word;

    // Only the final word changes in a name like "Egg Yolks".
    const start = word.lastIndexOf(' ') + 1;
    const ending = word.slice(start);
    let replacement = target.slice(target.lastIndexOf(' ') + 1);
    if (ending === ending.toUpperCase()) replacement = replacement.toUpperCase();
    else if (ending[0] === ending[0].toUpperCase()) replacement = replacement[0].toUpperCase() + replacement.slice(1);
    return word.slice(0, start) + replacement;
}

const kitchenUnitWord = /^(\s*(?:\([^)]*\)\s*|\[[^\]]*\]\s*)?(?:(?:large|medium|small)\s+)?(?:(?:loosely|lightly|firmly|filled|packed|heaping|level|scant|generous)\s+)*)([a-z]+)\b(?!-)/i;

export function formatKitchenUnit(quantity: number, unit: string): string {
    if (typeof unit !== 'string') return unit;
    return unit.replace(kitchenUnitWord, (_match, prefix: string, word: string) => {
        // Keep short forms as written while retaining the existing labels for saved lbs and pcs.
        if (/^(?:lb|pc)$/i.test(word)) return prefix + word;
        return prefix + numberWord(word, quantity, unitNumberForms);
    });
}

export function isSizeOnlyUnit(unit: string): boolean {
    return typeof unit === 'string' && !/\p{N}/u.test(unit)
        && /^(?:large|medium|small|extra-large|jumbo)(?:\s*(?:\([^()]*\)|\[[^\]]*\]))?$/i.test(unit.trim());
}

export function formatSizedIngredientName(quantity: number, unit: string, item: string): string {
    if (typeof item !== 'string' || !isSizeOnlyUnit(unit)) return item;
    const boundary = item.search(/[,([]/);
    const name = boundary === -1 ? item : item.slice(0, boundary);
    const noun = name.trim();
    const shownQuantity = roundGroceryKitchenQuantity(quantity);
    const display = numberWord(noun, shownQuantity, sizeNounNumberForms);
    return display === noun ? item : name.replace(noun, display) + item.slice(name.length);
}

const metricWhole = new Intl.NumberFormat('en-US', { useGrouping: false, maximumFractionDigits: 0 });
const metricTenths = new Intl.NumberFormat('en-US', { useGrouping: false, maximumFractionDigits: 1 });
const metricThousandths = new Intl.NumberFormat('en-US', { useGrouping: false, maximumFractionDigits: 3 });
const metricSmall = new Intl.NumberFormat('en-US', { useGrouping: false, maximumSignificantDigits: 2 });

function roundGroceryKitchenQuantity(quantity: number): number {
    // The allowed kitchen fractions are the union of steps of 1/8 and 1/3.
    const nearestEighth = Math.round(quantity * 8) / 8;
    const nearestThird = Math.round(quantity * 3) / 3;
    if (nearestEighth !== 0 && Math.abs(quantity - nearestEighth) <= 1e-9) return nearestEighth;
    if (nearestThird !== 0 && Math.abs(quantity - nearestThird) <= 1e-9) return nearestThird;
    const lowerThird = Math.floor(quantity * 3);
    const nextThird = lowerThird / 3 >= quantity ? lowerThird / 3 : (lowerThird + 1) / 3;
    return Math.min(Math.ceil(quantity * 8) / 8, nextThird);
}

export function formatGroceryAmount(quantity: number, unit: string): string {
    if (quantity === 1 && qualitativeUnit.test(unit)) return unit;
    const metric = typeof unit === 'string' && Number.isFinite(quantity) && unit.trim().toLowerCase();
    if (metric === 'g' || metric === 'ml') {
        if (quantity > 0 && quantity < 0.1) return `${metricSmall.format(quantity)} ${unit}`;
        return `${(quantity < 10 ? metricTenths : metricWhole).format(quantity)} ${unit}`;
    }
    if (metric === 'kg' || metric === 'l') {
        const amount = metricThousandths.format(quantity);
        return `${quantity > 0 && amount === '0' ? 'less than 0.001' : amount} ${unit}`;
    }

    const shownQuantity = roundGroceryKitchenQuantity(quantity);
    return `${formatQuantity(shownQuantity)} ${formatKitchenUnit(shownQuantity, unit)}`;
}
