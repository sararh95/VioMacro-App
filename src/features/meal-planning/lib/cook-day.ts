import { addDays, parseLocalDateKey, toLocalDateKey } from '../../../shared/date-utils.ts';
import type { MealPlan } from '../planService';

function readDate(key?: string | null): Date | null {
    try {
        return key ? parseLocalDateKey(key) : null;
    } catch {
        return null;
    }
}

export function cookDateFor(weekStart: string): string {
    return toLocalDateKey(addDays(parseLocalDateKey(weekStart), -1));
}

export function freezeNote(dayDate?: string | null, cookDate?: string | null): string | null {
    if (!cookDate) return null;
    const day = readDate(dayDate);
    const cooked = readDate(cookDate);
    if (!day || !cooked) return null;
    return day >= addDays(cooked, 4) && day <= addDays(cooked, 7) ? 'Freeze on cook day' : null;
}

export function shiftCookDate(cookDate: string, days: number): string {
    const date = readDate(cookDate);
    return date ? toLocalDateKey(addDays(date, days)) : cookDate;
}

export function plannedMealCount(plan: MealPlan | null, recipeId: string): number {
    return plan?.days.reduce((total, day) => (
        total + day.meals.filter(meal => meal.recipeId === recipeId).length
    ), 0) ?? 0;
}
