import type { Timestamp } from 'firebase/firestore';
import type { UserSettings } from '../../../services/userService';
import type { MealPlan, MealPlanDay } from '../planService';
import { readMacroSettings } from '../../../shared/macro-settings.ts';
import { getSavedPlanVersion, sameSavedPlanVersion, type SavedPlanVersion } from '../plan-drafts.ts';

export type DailyTargets = NonNullable<MealPlan['dailyTargets']>;

export type GoalChange = {
    targets: DailyTargets;
    /** The new goal counts from this day on. */
    today: string;
    /** The first week that takes the new goal: the week of `today`. */
    weekStart: string;
    /** The saved weeks that took it: the version each one had, and its new time. */
    saved: { replaced: SavedPlanVersion; updatedAt: Timestamp }[];
};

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

/** The goal of one day. Only a day from before a change in the same week has its own. */
export function dayTargets(plan: Pick<MealPlan, 'dailyTargets'>, day: Pick<MealPlanDay, 'dailyTargets'>): DailyTargets | undefined {
    return day.dailyTargets ?? plan.dailyTargets;
}

export function withNewGoal(plan: MealPlan, targets: DailyTargets, today: string): MealPlan {
    return {
        ...plan,
        dailyTargets: targets,
        days: plan.days.map(day => day.date < today && plan.dailyTargets
            ? { ...day, dailyTargets: day.dailyTargets ?? plan.dailyTargets } : day),
    };
}

/** The version of a saved week after the change, for a copy that was made from the version before it. */
export function versionAfterGoal(version: SavedPlanVersion | null, { saved }: GoalChange): SavedPlanVersion | null {
    const own = saved.find(item => sameSavedPlanVersion(item.replaced, version));
    return own ? { id: own.replaced.id, seconds: own.updatedAt.seconds, nanoseconds: own.updatedAt.nanoseconds } : version;
}

/** The same change in a copy of a week on this device. A copy of another version keeps its old time, so Confirm Plan still asks. */
export function followNewGoal(plan: MealPlan, change: GoalChange): MealPlan {
    if (plan.weekStart < change.weekStart) return plan;
    const own = change.saved.find(item => sameSavedPlanVersion(item.replaced, getSavedPlanVersion(plan)));
    return { ...withNewGoal(plan, change.targets, change.today), ...(own && { updatedAt: own.updatedAt }) };
}
