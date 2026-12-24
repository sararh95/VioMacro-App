export interface StepLine {
    text: string;
    /** The white space that follows the line in the saved step. */
    gap: string;
}

const possibleEnd = /([.!?]["”’]*)\s+(?=["“‘(¡¿]*[\p{Lu}\p{N}])|\s*\n\s*/gu;
// "2 Tbsp. Dijon", "Dr. Oetker", "U.S. Grade A": the next capital letter does not start a sentence.
const shortForm = /(?:^|[\s(])(?:tsps?|tbsps?|tbs|oz|lbs?|fl|qts?|pts?|gal|pkgs?|pkts?|env|sm|med|lg|deg|mrs?|ms|dr|st|vs|approx|(?:\p{L}\.)+\p{L})\.$|^step \d+\.$/iu;
// "1 c. Greek yogurt", "2 T. Butter". A large C is a temperature: "Heat to 180 C."
const oneLetterUnit = /\p{N}\s[ctT]\.$/u;
// "No. 5", "3/4 in. (2 cm)": only a number right after it continues the sentence.
const shortFormBeforeNumber = /(?:^|[\s(])(?:no|nos|max|mins?|hrs?|secs?|temp)\.$|\p{N}\s*in\.$/iu;

function isSentenceEnd(line: string, rest: string): boolean {
    const openBrackets = line.split('(').length - line.split(')').length;
    if (openBrackets > 0 || !/\p{L}/u.test(line) || shortForm.test(line) || oneLetterUnit.test(line)) return false;
    return !(shortFormBeforeNumber.test(line) && /^\(?\p{N}/u.test(rest));
}

/**
 * Cuts a saved step into one line per sentence, for reading only. Where an end is
 * not sure the text stays whole. The lines and their gaps join back to the saved text.
 */
export function stepLines(step: string | undefined): StepLine[] {
    // An old saved recipe can hold a step without any text.
    const text = step?.trim() ?? '';
    const lines: StepLine[] = [];
    let start = 0;
    for (const match of text.matchAll(possibleEnd)) {
        const end = match.index + (match[1]?.length ?? 0);
        const next = match.index + match[0].length;
        const line = text.slice(start, end);
        const gap = text.slice(end, next);
        if (!gap.includes('\n') && !isSentenceEnd(line, text.slice(next))) continue;
        lines.push({ text: line, gap });
        start = next;
    }
    if (start < text.length) lines.push({ text: text.slice(start), gap: '' });
    return lines;
}
