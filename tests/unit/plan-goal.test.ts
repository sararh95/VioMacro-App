import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getGoalTargets, goalOn, keepGoals, ownGoal, weekGoal, withGoalStart } from '../../src/features/meal-planning/lib/plan-goal.ts';
import { patchPlanDraftWeek, planDraftStorageKey, planSaveInput, readPlanDraftState } from '../../src/features/meal-planning/plan-drafts.ts';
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
function save(settings: UserSettings, change: Partial<UserSettings>, date: string, saving = false): UserSettings {
    const sent = withGoalStart(settings, { ...settings, goalHistory: undefined, ...change }, saving, noon(date));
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

test('MVP-3: a save sends the goal and its first day together, and an unchanged goal not at all', () => {
    const goal = withGoalStart(before, { ...before, dailyCalorieTarget: 1900 }, false, noon('2026-10-28'));
    assert.equal(goal.dailyCalorieTarget, 1900);
    assert.deepEqual(goal.goalHistory, { '2026-10-28': { calories: 1900, protein: 143, carbs: 166, fat: 74, at: noon('2026-10-28').getTime() } });

    const stored = { ...before, macroSplit: { fat: 35, protein: 30, carbs: 35 } };
    assert.deepEqual(withGoalStart(stored, { ...before, allergies: ['Peanuts'] }, false), { allergies: ['Peanuts'] },
        'a page that was open for long does not bring an old goal back');
    assert.deepEqual(withGoalStart(before, { bottleSize: 750 }, true), { bottleSize: 750 });

    const bare: UserSettings = { dailyCalorieTarget: 2130 };
    assert.equal(withGoalStart(bare, { ...bare, macroMode: 'percentage', macroSplit: split }, false).goalHistory, undefined, 'the same grams are no new goal');
    assert.ok(withGoalStart(before, { ...before, macroMode: 'grams', macroTargets: { protein: 200, carbs: 150, fat: 70 } }, false).goalHistory, 'new grams are');
});

test('MVP-3: while another save waits for the network the goal is always sent, so the last one wins', () => {
    const back = withGoalStart(before, { ...before }, true, noon('2026-10-28'));
    assert.equal(back.dailyCalorieTarget, 2130);
    assert.equal(back.goalHistory?.['2026-10-28'].calories, 2130);
});

test('MVP-3: a cleared goal leaves the planned weeks with the goal they were planned with', () => {
    const cleared = save(save(before, { dailyCalorieTarget: 1900 }, '2026-10-28'), { dailyCalorieTarget: 0 }, '2026-10-30');
    assert.deepEqual(calories(cleared, week()), [2130, 2130, 1900, 1900, 2130, 2130, 2130]);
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

test('MVP-3: new meals for a week do not change the goal of its past days or its own goal', () => {
    const settings = save(before, { dailyCalorieTarget: 1900 }, '2026-10-28');
    const fresh = week({ id: undefined, dailyTargets: { calories: 1900, protein: 143, carbs: 166, fat: 74 } });
    const kept = keepGoals(settings, fresh, week(), noon('2026-10-28'));
    assert.deepEqual(calories(settings, kept), [2130, 2130, 1900, 1900, 1900, 1900, 1900]);
    assert.ok(kept.days.slice(2).every(day => !day.ownGoal));

    const special = week({ days: week().days.map(day => ({ ...day, ownGoal: ownGoal({ ...oldGoal, calories: 2250 }, noon('2026-10-28').getTime()) })) });
    assert.deepEqual(calories(settings, keepGoals(settings, fresh, special, noon('2026-10-28'))), Array(7).fill(2250));

    const cloned = week({ days: special.days });
    assert.deepEqual(calories(settings, keepGoals(settings, cloned, null, noon('2026-10-25'))), [2130, 2130, 1900, 1900, 1900, 1900, 1900],
        'the own goal of the week it was cloned from stays there');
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
    broken.days[0].ownGoal = { ...own, calories: 'many' };
    values.set(planDraftStorageKey('user'), JSON.stringify({ [dates[0]]: { schema: 2, plan: broken, metadata } }));
    assert.ok(readPlanDraftState('user', device).warning, 'a damaged goal is not restored');
});
