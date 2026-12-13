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
    const dayKey = toLocalDateKey(day);
    const firstFreezeDay = toLocalDateKey(addDays(cooked, 4));
    const lastFreezeDay = toLocalDateKey(addDays(cooked, 7));
    return dayKey >= firstFreezeDay && dayKey <= lastFreezeDay ? 'Freeze on cook day' : null;
}

export function shiftCookDate(cookDate: string, days: number): string {
    const date = readDate(cookDate);
    return date ? toLocalDateKey(addDays(date, days)) : cookDate;
}

export function plannedMealCount(plan: MealPlan | null, recipeId: string): number {
    return plan?.days.reduce((total, day) => (
        total + (Array.isArray(day.meals) ? day.meals.filter(meal => meal.recipeId === recipeId).length : 0)
    ), 0) ?? 0;
}
