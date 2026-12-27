import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getGoalTargets, goalOn, keepPastGoals, ownGoal, weekGoal, withGoalStart } from '../../src/features/meal-planning/lib/plan-goal.ts';
import { patchPlanDraftWeek, planDraftStorageKey, planSaveInput, readPlanDraftState } from '../../src/features/meal-planning/plan-drafts.ts';
import { changedSettings } from '../../src/features/settings/changed-settings.ts';
import type { MealPlan } from '../../src/features/meal-planning/planService.ts';
import type { UserSettings } from '../../src/services/userService.ts';

const oldGoal = { calories: 2130, protein: 160, carbs: 186, fat: 83 };
const dates = ['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01'];
const split = { protein: 30, carbs: 35, fat: 35 };
const before: UserSettings = { dailyCalorieTarget: 2130, macroMode: 'percentage', macroSplit: split, allergies: [] };
const noon = (date: string) => new Date(`${date}T12:00:00`);

function week(extra: Partial<MealPlan> = {}): MealPlan {
    return {
        id: 'week', weekStart: dates[0], weekEnd: dates[6], goal: 'Fat Loss', dailyTargets: oldGoal,
        days: dates.map(date => ({ date, dayName: date, totalCalories: 400, meals: [{
            id: `meal-${date}`, name: 'Dinner', type: 'dinner' as const, calories: 400, protein: 30, carbs: 40, fat: 10,
        }] })),
        ...extra,
    };
}

/** Settings after a save, as the store and the database merge them. */
function save(settings: UserSettings, change: Partial<UserSettings>, date: string): UserSettings {
    const sent = withGoalStart(settings, change, noon(date));
    return { ...settings, ...sent, goalHistory: { ...settings.goalHistory, ...sent.goalHistory } };
}
const calories = (settings: UserSettings, plan: MealPlan) => plan.days.map(day => goalOn(settings, plan, day)?.calories);

test('MVP-3: a new goal counts from the day it was saved, in this week and in later weeks', () => {
    const settings = save(before, { dailyCalorieTarget: 1900 }, '2026-10-28');
    assert.deepEqual(calories(settings, week()), [2130, 2130, 1900, 1900, 1900, 1900, 1900]);
    const next = week({ days: week().days.map((day, index) => ({ ...day, date: `2026-11-0${index + 2}` })) });
    assert.deepEqual(calories(settings, next), Array(7).fill(1900));
    assert.deepEqual(calories(before, week()), Array(7).fill(2130), 'without a change the plan keeps its goal');
});

test('MVP-3: every goal of the week stays on its own days, and the last one of a day wins', () => {
    const wednesday = save(before, { dailyCalorieTarget: 1900 }, '2026-10-28');
    const friday = save(wednesday, { dailyCalorieTarget: 2000 }, '2026-10-30');
    assert.deepEqual(calories(friday, week()), [2130, 2130, 1900, 1900, 2000, 2000, 2000]);
    assert.deepEqual(calories(save(wednesday, { dailyCalorieTarget: 2000 }, '2026-10-28'), week()), [2130, 2130, 2000, 2000, 2000, 2000, 2000]);
});

test('MVP-3: a goal and the day it counts from are one save, other settings bring no goal', () => {
    const goal = withGoalStart(before, { dailyCalorieTarget: 1900 }, noon('2026-10-28'));
    assert.deepEqual(goal, { dailyCalorieTarget: 1900,
        goalHistory: { '2026-10-28': { calories: 1900, protein: 143, carbs: 166, fat: 74, at: noon('2026-10-28').getTime() } } });
    const grams = { protein: 200, carbs: 150, fat: 70 };
    assert.deepEqual(withGoalStart(before, { dailyCalorieTarget: 2030, macroMode: 'grams', macroTargets: grams }, noon('2026-10-28')).goalHistory?.['2026-10-28'],
        { calories: 2030, ...grams, at: noon('2026-10-28').getTime() });
    assert.deepEqual(withGoalStart(before, { bottleSize: 750 }), { bottleSize: 750 });
});

test('MVP-3: the Settings page sends only what was touched on it, and a goal as one piece', () => {
    // The page fills in a macro mode that this account never saved.
    const stored: UserSettings = { dailyCalorieTarget: 2130, macroSplit: { fat: 35, protein: 30, carbs: 35 }, currentWeight: 170 };
    const form: Partial<UserSettings> = { ...before, macroTargets: undefined, bottleSize: 500, currentWeight: 170, goalWeight: 150 };
    assert.deepEqual(changedSettings(form, ['allergies'], stored), { allergies: [] });
    assert.deepEqual(changedSettings(form, ['goalWeight'], stored), { goalWeight: 150 });
    const goal = { dailyCalorieTarget: 2130, macroMode: 'percentage', macroSplit: split, macroTargets: undefined };
    assert.deepEqual(changedSettings(form, ['macroSplit'], stored), goal);
    assert.deepEqual(changedSettings(form, ['dailyCalorieTarget', 'bottleSize'], null), { ...goal, bottleSize: 500 });
    assert.deepEqual(changedSettings(form, ['allergies'], { ...stored, macroSplit: { protein: 0 } } as UserSettings), { allergies: [], macroSplit: split },
        'an incomplete saved split is repaired, as before');
});

test('MVP-3: a cleared goal changes nothing in the weeks that are planned', () => {
    const cleared = save(save(before, { dailyCalorieTarget: 1900 }, '2026-10-28'), { dailyCalorieTarget: 0 }, '2026-10-30');
    assert.equal(cleared.dailyCalorieTarget, 0);
    assert.deepEqual(calories(cleared, week()), [2130, 2130, 1900, 1900, 1900, 1900, 1900]);
});

test('MVP-3: an old plan without a goal gets none for its past days', () => {
    const settings = save(before, { dailyCalorieTarget: 1900 }, '2026-10-28');
    assert.deepEqual(calories(settings, week({ dailyTargets: undefined })), [undefined, undefined, 1900, 1900, 1900, 1900, 1900]);
});

test('MVP-3: a goal for one week stays until the next change in Settings', () => {
    const wednesday = save(before, { dailyCalorieTarget: 1900 }, '2026-10-28');
    const special = { ...oldGoal, calories: 2250 };
    const plan = week({ dailyTargets: special, days: week().days.map(day => ({ ...day, ownGoal: ownGoal(special, noon('2026-10-29').getTime()) })) });
    assert.deepEqual(calories(wednesday, plan), Array(7).fill(2250));
    assert.deepEqual(calories(save(wednesday, { dailyCalorieTarget: 2000 }, '2026-10-30'), plan), [2250, 2250, 2250, 2250, 2000, 2000, 2000]);
});

test('MVP-3: new meals for a week do not change the goal of its past days', () => {
    const settings = save(before, { dailyCalorieTarget: 1900 }, '2026-10-28');
    const fresh = week({ id: undefined, dailyTargets: { calories: 1900, protein: 143, carbs: 166, fat: 74 } });
    const kept = keepPastGoals(settings, fresh, week(), noon('2026-10-28'));
    assert.deepEqual(calories(settings, kept), [2130, 2130, 1900, 1900, 1900, 1900, 1900]);
    assert.ok(kept.days.slice(2).every(day => !day.ownGoal));

    const special = week({ days: week().days.map(day => ({ ...day, ownGoal: ownGoal({ ...oldGoal, calories: 2250 }, noon('2026-10-28').getTime()) })) });
    assert.deepEqual(calories(settings, keepPastGoals(settings, fresh, special, noon('2026-10-28'))), [2250, 2250, 1900, 1900, 1900, 1900, 1900],
        'a goal for one week ends when the week is planned again');
    assert.ok(keepPastGoals(settings, week({ days: special.days }), null, noon('2026-10-25')).days.every(day => !day.ownGoal),
        'the own goal of the week it was cloned from stays there');
});

test('MVP-3: a page that does not know a newer goal cannot fix the old one to a past day', () => {
    // Wednesday: a new goal on the phone. Thursday: the desktop, open since Monday, plans the week again.
    const kept = keepPastGoals(before, week(), week(), noon('2026-10-29'));
    const settings = save(before, { dailyCalorieTarget: 1900 }, '2026-10-28');
    assert.deepEqual(calories(settings, kept), [2130, 2130, 1900, 1900, 1900, 1900, 1900]);
});

test('MVP-3: the goal of a week is the average of its days', () => {
    const settings = save(before, { dailyCalorieTarget: 1900 }, '2026-10-28');
    assert.equal(weekGoal(settings, week())?.calories, Math.round((2 * 2130 + 5 * 1900) / 7));
    assert.equal(weekGoal(settings, week(), week().days.slice(0, 1))?.calories, 2130);
    assert.equal(weekGoal(settings, week(), [])?.calories, 2130);
    assert.equal(weekGoal(null, week({ dailyTargets: undefined })), undefined);
});

test('MVP-3: the goal comes from the percentages or from the exact grams', () => {
    assert.deepEqual(getGoalTargets({ dailyCalorieTarget: 2000, macroSplit: { protein: 30, carbs: 40, fat: 30 } }, 2000),
        { calories: 2000, protein: 150, carbs: 200, fat: 67 });
    assert.deepEqual(getGoalTargets({ dailyCalorieTarget: 2110, macroMode: 'grams', macroTargets: { protein: 160, carbs: 210, fat: 70 } }, 2110),
        { calories: 2110, protein: 160, carbs: 210, fat: 70 });
});

test('MVP-3: saving a plan and a local draft keep the own goal of a day', () => {
    // An old plan may hold only a part of the numbers.
    const own = ownGoal({ calories: 2130 } as typeof oldGoal, 5);
    assert.deepEqual(own, { calories: 2130, protein: 0, carbs: 0, fat: 0, at: 5 });
    const plan = week();
    plan.days[0].ownGoal = own;
    const saved = planSaveInput(plan);
    assert.deepEqual(saved.days[0].ownGoal, own);
    assert.ok(saved.days.slice(1).every(day => !Object.hasOwn(day, 'ownGoal')), 'Firestore refuses undefined values');

    const values = new Map<string, string>();
    const device = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
    const metadata = { baseVersion: null, revision: 'r1', tickIntents: {} };
    patchPlanDraftWeek('user', dates[0], () => ({ plan, metadata }), device);
    assert.deepEqual(readPlanDraftState('user', device).drafts[dates[0]].days[0].ownGoal, own);

    const broken = structuredClone(plan) as unknown as { days: { ownGoal?: unknown }[] };
    for (const damaged of [{ ...own, calories: 'many' }, { ...own, at: undefined }]) {
        broken.days[0].ownGoal = damaged;
        values.set(planDraftStorageKey('user'), JSON.stringify({ [dates[0]]: { schema: 2, plan: broken, metadata } }));
        assert.ok(readPlanDraftState('user', device).warning, 'a damaged goal is not restored');
    }
});
