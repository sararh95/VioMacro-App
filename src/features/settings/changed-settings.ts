import type { UserSettings } from '../../services/userService';
import { GOAL_FIELDS } from '../meal-planning/lib/plan-goal.ts';

/** Fields that mean nothing without each other. When one of them changed, all of them are sent. */
const TOGETHER: readonly (readonly (keyof UserSettings)[])[] = [GOAL_FIELDS, ['measurementUnit', 'currentWeight', 'goalWeight']];

/**
 * What a save on the Settings page sends: only what was changed on it. The page shows every
 * setting, and another device may have saved some of them since this page was opened.
 */
export function changedSettings(form: Partial<UserSettings>, known: Partial<UserSettings>): Partial<UserSettings> {
    const changed = (Object.keys(form) as (keyof UserSettings)[])
        .filter(field => JSON.stringify(form[field]) !== JSON.stringify(known[field]));
    const groups = TOGETHER.filter(group => group.some(field => changed.includes(field)));
    return Object.fromEntries([...changed, ...groups.flat()].filter(field => field in form).map(field => [field, form[field]]));
}
