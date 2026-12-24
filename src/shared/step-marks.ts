export type StepMarkType = 'text' | 'temp' | 'time' | 'amount' | 'metric' | 'ingredient';

export interface StepMark {
    type: StepMarkType;
    content: string;
}

const fraction = '[¼½¾⅓⅔⅛⅜⅝⅞]';
const parts = String.raw`\d+\s?[/⁄]\s?\d+`;
const number = String.raw`(?:${parts}|\d+(?:,\d{3})*(?:\.\d+)?(?:(?:\s(?:(?:and|&)\s)?|[-–])(?:${parts}|${fraction})|${fraction})?|\.\d+|${fraction})`;
const range = String.raw`${number}(?:(?:\s?(?:to|or|[-–])\s?|-(?:to|or)-)${number})?`;
const start = String.raw`(?:\b|(?=\.\d|${fraction}))`;
// A dash after another temperature is not a minus: "40°F-45°F".
const minus = String.raw`(?:(?<![\w°)])[-−])?`;
const degrees = String.raw`${minus}\b\d{1,4}(?:\s?°?\s?(?:to\s?[-−]?|[-–]\s?)\d{1,4})?\s?(?:°|degrees?|deg\.?)\s?(?:[CF]|Fahrenheit|Celsius)\b`;
const temp = String.raw`${degrees}(?:\s?\(${degrees}\)|\s?\/\s?${degrees})?|${minus}\b(?:\d{1,3}\s?(?:to\s?[-−]?|[-–]\s?))?\d{2,3}\s*[CF]\b`;
const time = String.raw`(?:\babout\s)?${start}${range}[\s-]?(?:more\s)?(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)\b`;
const unit = String.raw`(?:(?:tsps?|tbsps?|oz|lbs?)\b\.?|(?:teaspoons?|tablespoons?|ounces?|pounds?|cups?|g|grams?|kg|ml|pinch(?:es)?|cloves?|sprigs?|slices?|packets?|envelopes?)\b)`;
const measure = String.raw`(?:(?:about|scant|heaping|up\sto)\s)?${range}\s?(?:(?:small|medium|large)\s)?${unit}`;
const amount = String.raw`${start}${measure}(?:\splus\s${measure})*`;
const metric = String.raw`(?:,\s|\s\()(?:about\s)?${number}\s?(?:g|kg|ml)\b`;

/** A number with the word right after it, so that "1 1/2 tsp." is never split into "1" and "1/2 tsp." */
export const numberWithUnit = new RegExp(String.raw`(${number}(?:\s?°\s?[CF]|[\s-]?\p{L}+\.?)?)`, 'u');

// "1,5 cups" or "1:30 hours": a mark on only the end of a number would show a wrong amount.
const cutNumber = /\d[.,:]$|\d\s?[/⁄–-]\s?$/;
// "12 c. broth" is cups. "74 c" and "-18 c" are temperatures.
const cups = /^(?:\d{1,2}\s?(?:to|[-–])\s?)?[12]\d\s*c$/;

/** Finds what a cook looks for in a step. The marks join back to exactly the given text. */
export function markStepText(text: string, { amounts = false, ingredients = [] }: { amounts?: boolean; ingredients?: readonly string[] } = {}): StepMark[] {
    const names = ingredients
        // An old saved ingredient can be without a name.
        .map(name => name?.trim() ?? '')
        .filter(name => name.length > 2)
        .sort((a, b) => b.length - a.length)
        .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const pattern = new RegExp([
        ...(names.length ? [String.raw`(?<ingredient>\b(?:${names.join('|')})\b)`] : []),
        `(?<temp>${temp})`,
        `(?<time>${time})`,
        ...(amounts ? [`(?<amount>${amount})(?<metric>${metric})?`] : []),
    ].join('|'), 'gi');

    const marks: StepMark[] = [];
    let cursor = 0;
    for (const match of text.matchAll(pattern)) {
        if (cutNumber.test(text.slice(cursor, match.index)) || cups.test(match.groups?.temp ?? '')) continue;
        if (match.index > cursor) marks.push({ type: 'text', content: text.slice(cursor, match.index) });
        for (const [type, content] of Object.entries(match.groups ?? {})) {
            if (content) marks.push({ type: type as StepMarkType, content });
        }
        cursor = match.index + match[0].length;
    }
    if (cursor < text.length) marks.push({ type: 'text', content: text.slice(cursor) });
    return marks;
}
