import { type MealPlan } from '../meal-planning/planService';
import { type Recipe, getRecipe } from '../recipes/recipeService';
import { replaceGeneratedGroceryItems } from './shoppingService';
import type { CardGroceryEntry } from './card-groceries';

import { aggregateIngredients, recipeServings, type IngredientInput } from '../../shared/ingredients';

/**
 * G-D: a planned recipeId that can never be a recipe document id names no
 * recipe. A by-id read of one throws ("/" fails SDK path validation or leaves
 * the recipes collection; ".", ".." and "__x__" are refused by Firestore),
 * which would abort the whole list. Such meals are skipped, as they were when
 * this looked ids up in a map. Real read failures still throw before writing.
 */
function isRecipeDocumentId(id: string): boolean {
    return !id.includes('/') && id !== '.' && id !== '..' && !/^__.*__$/.test(id);
}

export async function generateGroceryList(
    userId: string,
    weekPlan: MealPlan,
    options?: { allowReplaceOtherWeeks?: boolean },
):
    Promise<{ success: boolean; count: number; skippedCount: number; message?: string; missingRecipeMeals?: number }> {
    console.log("Generating grocery list for user:", userId);

    // Count card meals before deciding how many batches to buy.
    const plannedIds = weekPlan.days.flatMap(day => Array.isArray(day?.meals)
        ? day.meals.flatMap(meal => meal.recipeId ? [meal.recipeId] : []) : []);
    const recipeMealCounts = new Map<string, number>();
    for (const id of plannedIds) recipeMealCounts.set(id, (recipeMealCounts.get(id) ?? 0) + 1);
    const recipeIds = [...recipeMealCounts.keys()];

    console.log("Found recipe IDs in plan:", recipeIds);

    if (recipeIds.length === 0) {
        console.warn("No recipe IDs found in meal plan.");
        return { success: false, count: 0, skippedCount: 0, message: "No recipes in plan" };
    }

    try {
        // 2. G-D: fetch only the planned recipes, by id. Reading the whole
        // library missed every recipe past its first page, and cost one read
        // per recipe owned instead of one per recipe planned.
        const plannedRecipes = await Promise.all(recipeIds.filter(isRecipeDocumentId).map(id => getRecipe(userId, id)));

        // AUD-032: demo recipes used to be preloaded into this map on EVERY run,
        // not as a fallback. Any meal whose recipeId matched a demo id resolved to
        // fabricated ingredients, which were then written into the user's real
        // grocery list. Only recipes the user actually owns are looked up now.
        const recipeMap = new Map<string, Recipe>();
        plannedRecipes.forEach(r => {
            if (r?.id) recipeMap.set(r.id, r);
        });

        console.log("Total recipes available for lookup:", recipeMap.size);

        // Keep legacy contributions in meal order, and buy each card's batch once.
        const entries: { ingredient: IngredientInput; factor: number }[] = [];
        const cardEntries: CardGroceryEntry[] = [];
        const cardGroceries = plannedRecipes.some(recipe => recipe?.card) ? await import('./card-groceries') : undefined;
        // N6: a planned meal whose recipe was deleted adds nothing. Count those
        // meals so the Planner can say so. An id that can never be a recipe
        // (see isRecipeDocumentId) is skipped without a word, as before.
        let missingRecipeMeals = 0;
        let skippedCardIngredients = 0;
        for (const id of plannedIds) {
            const recipe = recipeMap.get(id);
            if (!recipe) {
                if (isRecipeDocumentId(id)) missingRecipeMeals++;
                continue;
            }
            if (recipe.card && cardGroceries) {
                const meals = recipeMealCounts.get(id);
                if (meals === undefined) continue;
                const { entries: additions, skippedCount } = cardGroceries.cardGroceryEntries(recipe, meals);
                for (const entry of additions) {
                    entries.push(entry);
                    cardEntries.push(entry);
                }
                skippedCardIngredients += skippedCount;
                recipeMealCounts.delete(id);
                continue;
            }
            const factor = 1 / recipeServings(recipe.servings);
            for (const ingredient of recipe.ingredients || []) entries.push({ ingredient, factor });
        }
        cardGroceries?.useCommonCardMetric(cardEntries);
        const { items: totals, skippedCount: skippedByAggregate } = aggregateIngredients(entries);
        const skippedCount = skippedCardIngredients + skippedByAggregate;
        // The count is in the result only when there is something to say.
        const missing = missingRecipeMeals ? { missingRecipeMeals } : {};

        // 4. Save to Firestore
        if (totals.length === 0) {
            return { success: false, count: 0, skippedCount, message: 'No addable ingredients found. Your shopping list has not changed.', ...missing };
        }

        const items = totals.map(item => {
            // Keep validated positive amounts positive (e.g. 0.01 tsp).
            const payload = {
                name: item.name,
                quantity: item.quantity,
                unit: item.unit,
                aisle: item.aisle,
                isChecked: false,
                // GA2: an unsaved draft has no id yet. A new week's plan is saved
                // under its week start (planService), so the draft's list and the
                // confirmed plan's list share one key and a tick is carried over.
                mealPlanId: weekPlan.id ?? weekPlan.weekStart,
                source: 'generated' as const
            };
            return payload;
        });

        await replaceGeneratedGroceryItems(
            userId,
            items,
            options ? { currentPlanId: weekPlan.id ?? weekPlan.weekStart, allowReplaceOtherWeeks: options.allowReplaceOtherWeeks } : undefined,
        );
        console.log(`Successfully saved ${items.length} items to Firestore.`);
        return { success: true, count: items.length, skippedCount, ...missing };

    } catch (error) {
        console.error("Failed to generate grocery list", error);
        throw error;
    }
}
