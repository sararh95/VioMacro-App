import type { TimedGoal, UserSettings } from '../../../services/userService';
import type { MealPlan, MealPlanDay } from '../planService';
import { toLocalDateKey } from '../../../shared/date-utils.ts';
import { readMacroSettings } from '../../../shared/macro-settings.ts';

export type DailyTargets = NonNullable<MealPlan['dailyTargets']>;
type Goals = Pick<UserSettings, 'goalHistory'> | null;
type GoalDay = Pick<MealPlanDay, 'date' | 'ownGoal'>;

const MACROS = ['protein', 'carbs', 'fat'];
const GOAL_FIELDS = ['dailyCalorieTarget', 'macroMode', 'macroSplit', 'macroTargets'] as const;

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

/** A goal that belongs to one day: set for its week in the planner, or kept from before new meals. */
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
    if (day.ownGoal && day.ownGoal.at >= (changed?.at ?? 0)) return day.ownGoal;
    // 0 calories means that the goal was cleared: the week keeps the goal it was planned with.
    return changed?.calories ? changed : plan.dailyTargets;
}

/** The average goal of these days, to compare with the average of their meals. */
export function weekGoal(settings: Goals, plan: MealPlan, days: MealPlanDay[] = plan.days): DailyTargets | undefined {
    const goals = days.map(day => goalOn(settings, plan, day)).filter(goal => !!goal);
    if (!goals.length) return plan.dailyTargets;
    const average = (key: keyof DailyTargets) => Math.round(goals.reduce((sum, goal) => sum + (goal[key] || 0), 0) / goals.length);
    return { calories: average('calories'), protein: average('protein'), carbs: average('carbs'), fat: average('fat') };
}

/** New meals for a week change neither the goal of its past days nor the goal set for this week. */
export function keepGoals(settings: Goals, plan: MealPlan, replaced: MealPlan | null, now = new Date()): MealPlan {
    return { ...plan, days: plan.days.map(day => {
        const old = replaced?.days.find(item => item.date === day.date);
        const past = replaced && old && old.date < toLocalDateKey(now) ? goalOn(settings, replaced, old) : undefined;
        return { ...day, ownGoal: old?.ownGoal ?? (past && ownGoal(past, now.getTime())) };
    }) };
}

/**
 * What a Settings save sends. A changed goal goes with the day it counts from, in one write.
 * An unchanged goal is not sent: this page may have been open since before a change on another
 * device. While another save still waits for the network nobody knows what is stored, so then
 * the goal always goes along and the last save wins.
 */
export function withGoalStart(
    before: UserSettings | null, settings: Partial<UserSettings>, saving: boolean, now = new Date(),
): Partial<UserSettings> {
    const fields = GOAL_FIELDS.filter(field => field in settings);
    if (!saving && fields.every(field => JSON.stringify(before?.[field], MACROS) === JSON.stringify(settings[field], MACROS))) {
        const rest = { ...settings };
        for (const field of fields) delete rest[field];
        return rest;
    }
    const goal = (value: UserSettings | null) => getGoalTargets(value, value?.dailyCalorieTarget || 0);
    const targets = goal({ ...before, ...settings });
    if (!fields.length || (!saving && JSON.stringify(goal(before)) === JSON.stringify(targets))) return settings;
    return { ...settings, goalHistory: { [toLocalDateKey(now)]: { ...targets, at: now.getTime() } } };
}
