import type { FieldValue } from 'firebase/firestore';
import type { ImportCard } from './cardCheck';

export function mapRecipeCard(card: ImportCard, now: FieldValue, previous?: Record<string, unknown>, photoUrl?: string) {
    return {
        card,
        title: card.title,
        mealType: card.mealType,
        tags: card.tags,
        servings: card.servings,
        ...(card.description === undefined ? {} : { description: card.description }),
        ...(card.ingredients === undefined ? {} : { ingredients: card.ingredients }),
        ...(card.instructions === undefined ? {} : { instructions: card.instructions }),
        cookTime: card.times.cookMinutes,
        calories: card.nutritionPerServing.calories,
        protein: card.nutritionPerServing.protein,
        carbs: card.nutritionPerServing.carbs,
        fat: card.nutritionPerServing.fat,
        source: 'imported',
        imageUrl: photoUrl ?? previous?.imageUrl ?? '',
        folders: previous?.folders ?? [],
        ...(previous && Object.hasOwn(previous, 'micronutrients') ? { micronutrients: previous.micronutrients } : {}),
        ...(previous && Object.hasOwn(previous, 'isFavorite') ? { isFavorite: previous.isFavorite } : {}),
        ...(previous && Object.hasOwn(previous, 'embedding') ? { embedding: previous.embedding } : {}),
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
    };
}
