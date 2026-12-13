import { Bytes, DocumentReference, GeoPoint, refEqual, Timestamp, VectorValue } from 'firebase/firestore';
import type { ImportCard } from './cardCheck';

const directFields = ['title', 'description', 'mealType', 'tags', 'servings', 'ingredients', 'instructions'] as const;
const macros = ['calories', 'protein', 'carbs', 'fat'] as const;
const allowedRecordFields = new Set<string>([
    'card', ...directFields, 'cookTime', ...macros, 'source', 'imageUrl',
    'folders', 'isFavorite', 'createdAt', 'updatedAt', 'embedding', 'micronutrients',
]);

function isMap(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && (
        Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null
    );
}

export function differentFields(expected: unknown, saved: unknown, path: string): string[] {
    if (Object.is(expected, saved)) return [];
    if (expected instanceof Timestamp) return saved instanceof Timestamp && expected.isEqual(saved) ? [] : [path];
    if (expected instanceof VectorValue) return saved instanceof VectorValue && expected.isEqual(saved) ? [] : [path];
    if (expected instanceof Bytes) return saved instanceof Bytes && expected.isEqual(saved) ? [] : [path];
    if (expected instanceof GeoPoint) return saved instanceof GeoPoint && expected.isEqual(saved) ? [] : [path];
    if (expected instanceof DocumentReference) return saved instanceof DocumentReference && refEqual(expected, saved) ? [] : [path];
    if (Array.isArray(expected) && Array.isArray(saved)) {
        return Array.from({ length: Math.max(expected.length, saved.length) }, (_, index) =>
            differentFields(expected[index], saved[index], `${path}[${index}]`),
        ).flat();
    }
    if (isMap(expected) && isMap(saved)) {
        const keys = new Set([...Object.keys(expected), ...Object.keys(saved)]);
        return [...keys].flatMap(key => {
            const field = `${path}.${key}`;
            if (!Object.hasOwn(expected, key) || !Object.hasOwn(saved, key)) return [field];
            return differentFields(expected[key], saved[key], field);
        });
    }
    return [path];
}

export function compareRecipeCard(card: ImportCard, saved: Record<string, unknown>): string[] {
    const differences = differentFields(card, saved.card, 'card');
    for (const field of directFields) {
        differences.push(...differentFields(card[field], saved[field], field));
    }
    differences.push(...differentFields(card.times.cookMinutes, saved.cookTime, 'cookTime'));
    for (const macro of macros) {
        differences.push(...differentFields(card.nutritionPerServing[macro], saved[macro], macro));
    }
    differences.push(...differentFields('imported', saved.source, 'source'));
    differences.push(...Object.keys(saved).filter(field => !allowedRecordFields.has(field)));
    return differences;
}
