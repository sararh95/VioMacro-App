export type StepMarkType = 'text' | 'temp' | 'time' | 'amount' | 'metric' | 'ingredient';

export interface StepMark {
    type: StepMarkType;
    content: string;
}

const fraction = '[¼½¾⅓⅔⅛⅜⅝⅞]';
const number = String.raw`(?:\d+\/\d+|\d[\d,]*(?:\.\d+)?(?:\s\d+\/\d+|\s?${fraction})?|${fraction})`;
const range = String.raw`${number}(?:\s?(?:to|[-–])\s?${number})?`;
const degrees = String.raw`[-−]?\d{1,3}(?:\s?(?:to|[-–])\s?\d{1,3})?\s?°\s?[CF]\b`;
const temp = String.raw`${degrees}(?:\s?\(${degrees}\)|\s?\/\s?${degrees})?|\b\d{2,3}\s*(?:deg)?\s*[CF]\b`;
const time = String.raw`(?:\babout\s)?${range}[\s-]?(?:more\s)?(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)\b`;
const unit = String.raw`(?:(?:tsps?|tbsps?|oz|lbs?)\b\.?|(?:teaspoons?|tablespoons?|ounces?|pounds?|cups?|g|grams?|kg|ml|pinch(?:es)?|cloves?|sprigs?|slices?|packets?|envelopes?)\b)`;
const measure = String.raw`(?:(?:about|scant|heaping|up\sto)\s)?${range}\s?(?:(?:small|medium|large)\s)?${unit}`;
const amount = String.raw`(?:\b|(?=${fraction}))${measure}(?:\splus\s${measure})*`;
const metric = String.raw`(?:,\s|\s\()(?:about\s)?${number}\s?(?:g|kg|ml)\b`;

/** A number with the word right after it, so that "1 1/2 tsp." is never split into "1" and "1/2 tsp." */
export const numberWithUnit = new RegExp(String.raw`(${number}(?:\s?°\s?[CF]|[\s-]?\p{L}+\.?)?)`, 'u');

/** Finds what a cook looks for in a step. The marks join back to exactly the given text. */
export function markStepText(text: string, { amounts = false, ingredients = [] }: { amounts?: boolean; ingredients?: readonly string[] } = {}): StepMark[] {
    const names = ingredients
        .map(name => name.trim())
        .filter(name => name.length > 2)
        .sort((a, b) => b.length - a.length)
        .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const pattern = new RegExp([
        `(?<temp>${temp})`,
        `(?<time>${time})`,
        ...(amounts ? [`(?<amount>${amount})(?<metric>${metric})?`] : []),
        ...(names.length ? [String.raw`(?<ingredient>\b(?:${names.join('|')})\b)`] : []),
    ].join('|'), 'gi');

    const marks: StepMark[] = [];
    let cursor = 0;
    for (const match of text.matchAll(pattern)) {
        if (match.index > cursor) marks.push({ type: 'text', content: text.slice(cursor, match.index) });
        for (const [type, content] of Object.entries(match.groups ?? {})) {
            if (content) marks.push({ type: type as StepMarkType, content });
        }
        cursor = match.index + match[0].length;
    }
    if (cursor < text.length) marks.push({ type: 'text', content: text.slice(cursor) });
    return marks;
}
