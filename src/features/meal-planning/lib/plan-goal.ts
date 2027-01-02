import type { TimedGoal, UserSettings } from '../../../services/userService';
import type { MealPlan, MealPlanDay } from '../planService';
import { toLocalDateKey } from '../../../shared/date-utils.ts';
import { readMacroSettings } from '../../../shared/macro-settings.ts';

export type DailyTargets = NonNullable<MealPlan['dailyTargets']>;
type Goals = Pick<UserSettings, 'goalHistory'> | null;
type GoalDay = Pick<MealPlanDay, 'date' | 'ownGoal'>;

export function getGoalTargets(settings: UserSettings | null, calories: number): DailyTargets {
    const { macroSplit, macroTargets } = readMacroSettings(settings);
    if (settings?.macroMode === 'grams' && macroTargets) {
        return { calories, ...macroTargets };
    }

    return {
        calories,
        protein: Math.round((calories * macroSplit.protein) / 100 / 4),
        carbs: Math.round((calories * macroSplit.carbs) / 100 / 4),
        fat: Math.round((calories * macroSplit.fat) / 100 / 9),
    };
}

/** The name of the goal of a new week: the phase chosen in Settings. Without a known phase: from the two weights. */
export function getGoalName(settings: UserSettings | null): string {
    switch (settings?.phase) {
        case 'fat-loss': return 'Fat Loss';
        case 'maintenance': return 'Maintenance';
        case 'muscle-gain': return 'Muscle Gain';
    }
    if (!settings?.goalWeight || !settings.currentWeight) return 'Maintenance';
    return settings.goalWeight < settings.currentWeight ? 'Fat Loss' : 'Muscle Gain';
}

/** A goal that belongs to one day: set for its week in the planner, or kept when a past day got new meals. */
export function ownGoal(goal: DailyTargets, at: number): TimedGoal {
    return { calories: goal.calories || 0, protein: goal.protein || 0, carbs: goal.carbs || 0, fat: goal.fat || 0, at };
}

/**
 * MVP-3: the goal of one day. A new goal in Settings counts from the day it was saved, so no
 * saved week has to be rewritten. The day's own goal counts until the next change in Settings.
 */
export function goalOn(settings: Goals, plan: Pick<MealPlan, 'dailyTargets'>, day: GoalDay): DailyTargets | undefined {
    const history = settings?.goalHistory ?? {};
    const start = Object.keys(history).filter(date => date <= day.date).sort().at(-1);
    const changed = start ? history[start] : undefined;
    if (changed && changed.at > (day.ownGoal?.at ?? -1)) return changed;
    return day.ownGoal ?? plan.dailyTargets;
}

/** The average goal of these days, to compare with the average of their meals. */
export function weekGoal(settings: Goals, plan: MealPlan, days: MealPlanDay[] = plan.days): DailyTargets | undefined {
    const goals = days.map(day => goalOn(settings, plan, day)).filter(goal => !!goal);
    if (!goals.length) return plan.dailyTargets;
    const average = (key: keyof DailyTargets) => Math.round(goals.reduce((sum, goal) => sum + (goal[key] || 0), 0) / goals.length);
    return { calories: average('calories'), protein: average('protein'), carbs: average('carbs'), fat: average('fat') };
}

/**
 * New meals for a week do not change the goal of its past days. The kept goal has the time it was
 * set, 0 when nobody knows, so a newer goal that this page does not know yet still counts.
 */
export function keepPastGoals(settings: Goals, plan: MealPlan, replaced: MealPlan | null, now = new Date()): MealPlan {
    const today = toLocalDateKey(now);
    return { ...plan, days: plan.days.map(day => {
        const old = day.date < today ? replaced?.days.find(item => item.date === day.date) : undefined;
        const goal: (DailyTargets & { at?: number }) | undefined = replaced && old ? goalOn(settings, replaced, old) : undefined;
        return { ...day, ownGoal: goal && ownGoal(goal, goal.at ?? 0) };
    }) };
}

/**
 * A save with a goal also says from which day it counts. Both go in one write. A cleared goal
 * (0 calories) changes nothing in the weeks that are planned.
 */
export function withGoalStart(before: UserSettings | null, settings: Partial<UserSettings>, now = new Date()): Partial<UserSettings> {
    if (!settings.dailyCalorieTarget) return settings;
    const targets = getGoalTargets({ ...before, ...settings }, settings.dailyCalorieTarget);
    return { ...settings, goalHistory: { [toLocalDateKey(now)]: { ...targets, at: now.getTime() } } };
}
