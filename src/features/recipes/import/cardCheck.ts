import type { RecipeCard } from '../recipeService';

export type ImportCard = RecipeCard & Required<Pick<RecipeCard, 'mealType' | 'tags' | 'servings'>> & {
    times: NonNullable<RecipeCard['times']> & { cookMinutes: number };
    nutritionPerServing: NonNullable<RecipeCard['nutritionPerServing']> & Record<Macro, number>;
};

type Macro = 'calories' | 'protein' | 'carbs' | 'fat';
type JsonObject = Record<string, unknown>;
type Rule = (value: unknown, path: string, errors: string[]) => void;

export type RecipePhoto = { file: File; extension: string; contentType: string };
type CheckedFile =
    | { label: string; id?: string; errors: string[]; card?: undefined; photo?: undefined }
    | { label: string; id: string; errors: string[]; card: ImportCard; photo?: RecipePhoto };

const idPattern = /^[A-Za-z0-9_-]{1,40}(?![\s\S])/;
const photoExtensions = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

const isObject = (value: unknown): value is JsonObject =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const required = (check: Rule): Rule => (value, path, errors) => {
    if (value === undefined) errors.push(`${path} missing`);
    else check(value, path, errors);
};

const textField = (min = 0, max = Infinity): Rule => (value, path, errors) => {
    if (typeof value !== 'string') errors.push(`${path} must be text`);
    else if (value.length < min || value.length > max) errors.push(`${path} must be ${min} to ${max} characters`);
};

const numberField = (min = -1_000_000, max = 1_000_000): Rule => (value, path, errors) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`${path} must be a number`);
    else if (value < min || value > max) errors.push(`${path} must be ${min} to ${max}`);
};

const nullableNumber: Rule = (value, path, errors) => {
    if (value !== null) numberField()(value, path, errors);
};

const booleanField: Rule = (value, path, errors) => {
    if (typeof value !== 'boolean') errors.push(`${path} must be true or false`);
};

const oneOf = (...choices: string[]): Rule => (value, path, errors) => {
    if (typeof value !== 'string' || !choices.includes(value)) errors.push(`${path} must be one of ${choices.join(', ')}`);
};

const list = (check: Rule, max = Infinity): Rule => (value, path, errors) => {
    if (!Array.isArray(value)) {
        errors.push(`${path} must be a list`);
        return;
    }
    if (value.length > max) errors.push(`${path} must have at most ${max} entries`);
    value.forEach((item, index) => check(item, `${path}[${index}]`, errors));
};

const object = (fields: Record<string, Rule>): Rule => (value, path, errors) => {
    if (!isObject(value)) {
        errors.push(`${path || 'card'} must be an object`);
        return;
    }
    const prefix = path ? `${path}.` : '';
    for (const key of Object.keys(value)) {
        if (!Object.hasOwn(fields, key)) errors.push(`unknown field ${prefix}${key}`);
    }
    for (const [key, check] of Object.entries(fields)) check(value[key], `${prefix}${key}`, errors);
};

function optionalFields(fields: Record<string, Rule>): Record<string, Rule> {
    return Object.fromEntries(Object.entries(fields).map(([key, check]) => [
        key,
        (value: unknown, path: string, errors: string[]) => {
            if (value !== undefined) check(value, path, errors);
        },
    ]));
}

const text = textField();
const number = numberField();
const textList = list(text);

const checkCard = object({
    id: required((value, path, errors) => {
        if (typeof value !== 'string' || !idPattern.test(value)) {
            errors.push(`${path} must have 1 to 40 letters, digits, hyphens or underscores`);
        }
    }),
    title: required(textField(1, 200)),
    mealType: required(oneOf('breakfast', 'lunch', 'dinner', 'snack', 'smoothie')),
    tags: required(list(text, 50)),
    servings: required((value, path, errors) => {
        if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 100) {
            errors.push(`${path} must be greater than 0 and at most 100`);
        }
    }),
    times: required(object({
        cookMinutes: required(numberField(0, 1440)),
        ...optionalFields({
            prepMinutes: number, restMinutes: number, totalMinutes: number, activeMinutes: number,
            firstServingMinutes: number, includesMarinating: booleanField, timesAreEstimates: booleanField,
            summary: text, note: text,
        }),
    })),
    nutritionPerServing: required(object({
        calories: required(numberField(0, 10000)),
        protein: required(numberField(0, 1000)),
        carbs: required(numberField(0, 1000)),
        fat: required(numberField(0, 1000)),
        ...optionalFields({
            fiber: nullableNumber, sugars: nullableNumber, saturatedFat: nullableNumber,
            sodium: nullableNumber, atLeast: textList, sureness: text,
        }),
    })),
    ...optionalFields({
        description: textField(0, 3000),
        headnote: text,
        servingNote: text,
        nutritionHeading: text,
        status: text,
        sourceRecord: text,
        batchKind: oneOf('fixed', 'base'),
        ingredients: list(object({
            item: required(text),
            quantity: required(text),
            unit: required(text),
            ...optionalFields({
                group: text, altQuantity: text, altUnit: text, note: text, scale: oneOf('batch', 'portion', 'none'),
            }),
        }), 300),
        instructions: list(object({ step: required(text), ...optionalFields({ timer: numberField(0, 86400) }) }), 300),
        doAhead: textList,
        notes: object(optionalFields({
            tips: textList, whyItWorks: textList, storage: textList, safety: textList, nutrition: text,
        })),
    }),
});

export function isRecipeRecordTooLarge(record: Record<string, unknown>): boolean {
    return new TextEncoder().encode(JSON.stringify(record)).byteLength > 900_000;
}

async function checkCardFile(file: File): Promise<CheckedFile> {
    let content: string;
    try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    } catch {
        return { label: file.name, errors: ['could not read file as UTF-8'] };
    }

    let value: unknown;
    try {
        value = JSON.parse(content);
    } catch {
        return { label: file.name, errors: ['invalid JSON'] };
    }

    const errors: string[] = [];
    checkCard(value, '', errors);
    if (isObject(value) && Object.keys(value).length > 40) errors.push('card must have at most 40 fields');
    const id = isObject(value) && typeof value.id === 'string' && idPattern.test(value.id) ? value.id : undefined;
    if (errors.length || !id) return { label: id ?? file.name, id, errors };
    return { label: id, id, errors, card: value as ImportCard };
}

export async function checkRecipeFiles(files: File[]) {
    const cards = await Promise.all(files.filter(file => /\.json$/i.test(file.name)).map(checkCardFile));
    const idCounts = new Map<string, number>();
    for (const entry of cards) {
        if (entry.id) idCounts.set(entry.id, (idCounts.get(entry.id) ?? 0) + 1);
    }

    const photos = new Map<string, RecipePhoto[]>();
    const fileMessages: string[] = [];
    for (const file of files) {
        if (/\.json$/i.test(file.name)) continue;
        const match = /^(.*)\.(jpg|jpeg|png|webp)$/i.exec(file.name);
        if (!match) {
            fileMessages.push(`${file.name}: unsupported file; not uploaded`);
            continue;
        }
        const [, stem, suffix] = match;
        const extension = suffix.toLowerCase() as keyof typeof photoExtensions;
        const ids = idCounts.has(stem) ? [stem] : [...idCounts.keys()].filter(id => id.toLowerCase() === stem.toLowerCase());
        if (ids.length === 0) fileMessages.push(`photo ${file.name}: no card ${stem}; not uploaded`);
        else if (ids.length > 1) fileMessages.push(`photo ${file.name}: matches more than one card; not uploaded`);
        else {
            const id = ids[0];
            const matches = photos.get(id) ?? [];
            matches.push({ file, extension, contentType: photoExtensions[extension] });
            photos.set(id, matches);
        }
    }

    for (const entry of cards) {
        if (!entry.id) continue;
        if ((idCounts.get(entry.id) ?? 0) > 1) entry.errors.push('duplicate id');
        const matches = photos.get(entry.id) ?? [];
        if (matches.length > 1) entry.errors.push('two photos');
        else if (matches.length === 1) {
            const [photo] = matches;
            if (photo.file.size >= 10 * 1024 * 1024) entry.errors.push(`photo ${photo.file.name} must be under 10 MB`);
            else if (entry.card) entry.photo = photo;
        }
    }
    return { cards, fileMessages };
}
