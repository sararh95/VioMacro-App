import type { UserSettings } from '../../services/userService';

const GOAL_FIELDS = ['dailyCalorieTarget', 'macroMode', 'macroSplit', 'macroTargets'] as const;

/**
 * What a save on the Settings page sends: only what was touched on it. The page shows every
 * setting, and another device may have saved some of them since this page was opened. A goal is
 * one piece: the calories and the macros go together, as they stand on the screen.
 */
export function changedSettings(
    form: Partial<UserSettings>, touched: Iterable<keyof UserSettings>, stored: UserSettings | null,
): Partial<UserSettings> {
    const fields = new Set(touched);
    if (GOAL_FIELDS.some(field => fields.has(field))) GOAL_FIELDS.forEach(field => fields.add(field));
    // The page repairs an incomplete saved map (readMacroSettings). That goes along with any save.
    for (const field of ['macroSplit', 'macroTargets'] as const) {
        const map = stored?.[field];
        if (map && (['protein', 'carbs', 'fat'] as const).some(macro => !Number.isFinite(map[macro]))) fields.add(field);
    }
    return Object.fromEntries([...fields].map(field => [field, form[field]]));
}
