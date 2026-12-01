import type { ImportCard } from './cardCheck';

function isMap(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function differentFields(expected: unknown, saved: unknown, path: string): string[] {
    if (expected === saved) return [];
    if (Array.isArray(expected) && Array.isArray(saved)) {
        return Array.from({ length: Math.max(expected.length, saved.length) }, (_, index) =>
            differentFields(expected[index], saved[index], `${path}[${index}]`),
        ).flat();
    }
    if (isMap(expected) && isMap(saved)) {
        const keys = new Set([...Object.keys(expected), ...Object.keys(saved)]);
        return [...keys].flatMap(key => differentFields(expected[key], saved[key], `${path}.${key}`));
    }
    return [path];
}

export function compareRecipeCard(card: ImportCard, saved: Record<string, unknown>): string[] {
    const differences = differentFields(card, saved.card, 'card');
    const directFields = ['title', 'description', 'mealType', 'tags', 'servings', 'ingredients', 'instructions'] as const;
    for (const field of directFields) {
        differences.push(...differentFields(card[field], saved[field], field));
    }
    differences.push(...differentFields(card.times.cookMinutes, saved.cookTime, 'cookTime'));
    for (const macro of ['calories', 'protein', 'carbs', 'fat'] as const) {
        differences.push(...differentFields(card.nutritionPerServing[macro], saved[macro], macro));
    }
    differences.push(...differentFields('imported', saved.source, 'source'));
    return differences;
}
