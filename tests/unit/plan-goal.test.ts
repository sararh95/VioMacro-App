import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Timestamp } from 'firebase/firestore';
import { dayTargets, followNewGoal, getGoalTargets, withNewGoal } from '../../src/features/meal-planning/lib/plan-goal.ts';
import { patchPlanDraftWeek, planDraftStorageKey, planSaveInput, readPlanDraftState } from '../../src/features/meal-planning/plan-drafts.ts';
import type { MealPlan } from '../../src/features/meal-planning/planService.ts';

const oldGoal = { calories: 2130, protein: 160, carbs: 186, fat: 83 };
const newGoal = { calories: 1900, protein: 143, carbs: 166, fat: 74 };
const dates = ['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01'];
const stamp = (seconds: number) => ({ seconds, nanoseconds: 0 }) as Timestamp;

function week(extra: Partial<MealPlan> = {}): MealPlan {
    return {
        id: 'week', weekStart: dates[0], weekEnd: dates[6], goal: 'Fat Loss', dailyTargets: oldGoal, updatedAt: stamp(100),
        days: dates.map(date => ({ date, dayName: date, totalCalories: 400, meals: [{
            id: `meal-${date}`, name: 'Dinner', type: 'dinner' as const, calories: 400, protein: 30, carbs: 40, fat: 10, isEaten: date < '2026-10-28',
        }] })),
        ...extra,
    };
}

test('MVP-3: a new goal counts from today on and past days keep the old goal', () => {
    const before = week();
    const after = withNewGoal(before, newGoal, '2026-10-28');
    assert.deepEqual(after.days.map(day => dayTargets(after, day)?.calories), [2130, 2130, 1900, 1900, 1900, 1900, 1900]);
    assert.deepEqual(after.dailyTargets, newGoal);
    assert.deepEqual(after.days.map(day => day.meals), before.days.map(day => day.meals), 'meals and ticks stay');
    assert.deepEqual(before, week(), 'the plan that came in is not changed');
});

test('MVP-3: a second change in the same week keeps every goal on its own days', () => {
    const wednesday = withNewGoal(week(), newGoal, '2026-10-28');
    const friday = withNewGoal(wednesday, { ...newGoal, calories: 2000 }, '2026-10-30');
    assert.deepEqual(friday.days.map(day => dayTargets(friday, day)?.calories), [2130, 2130, 1900, 1900, 2000, 2000, 2000]);
    const sameDay = withNewGoal(wednesday, { ...newGoal, calories: 2000 }, '2026-10-28');
    assert.deepEqual(sameDay.days.map(day => dayTargets(sameDay, day)?.calories), [2130, 2130, 2000, 2000, 2000, 2000, 2000]);
});

test('MVP-3: a later week takes the new goal for every day', () => {
    const next = withNewGoal(week(), newGoal, '2026-10-20');
    assert.deepEqual(next.days.map(day => dayTargets(next, day)), dates.map(() => newGoal));
    assert.ok(next.days.every(day => !Object.hasOwn(day, 'dailyTargets')), 'no extra field on days that need none');
});

test('MVP-3: the goal comes from the percentages or from the exact grams', () => {
    assert.deepEqual(getGoalTargets({ dailyCalorieTarget: 2000, macroSplit: { protein: 30, carbs: 40, fat: 30 } }, 2000),
        { calories: 2000, protein: 150, carbs: 200, fat: 67 });
    assert.deepEqual(getGoalTargets({ dailyCalorieTarget: 2110, macroMode: 'grams', macroTargets: { protein: 160, carbs: 210, fat: 70 } }, 2110),
        { calories: 2110, protein: 160, carbs: 210, fat: 70 });
});

test('MVP-3: saving a plan and a local draft keep the old goal of past days', () => {
    const changed = withNewGoal(week(), newGoal, '2026-10-28');
    const saved = planSaveInput(changed);
    assert.deepEqual(saved.days.map(day => day.dailyTargets?.calories), [2130, 2130, undefined, undefined, undefined, undefined, undefined]);
    assert.ok(saved.days.slice(2).every(day => !Object.hasOwn(day, 'dailyTargets')), 'Firestore refuses undefined values');

    const values = new Map<string, string>();
    const device = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
    const metadata = { baseVersion: null, revision: 'r1', tickIntents: {} };
    patchPlanDraftWeek('user', dates[0], () => ({ plan: changed, metadata }), device);
    assert.deepEqual(readPlanDraftState('user', device).drafts[dates[0]].days[0].dailyTargets, oldGoal);

    const broken = structuredClone(changed) as unknown as { days: { dailyTargets?: unknown }[] };
    broken.days[0].dailyTargets = { calories: 'many' };
    values.set(planDraftStorageKey('user'), JSON.stringify({ [dates[0]]: { schema: 2, plan: broken, metadata } }));
    assert.ok(readPlanDraftState('user', device).warning, 'a damaged goal is not restored');
});

test('MVP-3: the copy on this device takes the new goal and the new saved version', () => {
    const change = {
        targets: newGoal, today: '2026-10-28', weekStart: '2026-10-26',
        saved: [{ replaced: { id: 'week', seconds: 100, nanoseconds: 0 }, updatedAt: stamp(200) }],
    };
    const followed = followNewGoal(week(), change);
    assert.deepEqual(followed.dailyTargets, newGoal);
    assert.deepEqual(followed.updatedAt, stamp(200));
    assert.equal(followed.days[0].meals[0].isEaten, true, 'a tick on screen stays');

    const other = followNewGoal(week({ updatedAt: stamp(90) }), change);
    assert.deepEqual(other.dailyTargets, newGoal);
    assert.deepEqual(other.updatedAt, stamp(90), 'a copy of another version stays old, so Confirm Plan still asks');

    const past = week({ weekStart: '2026-10-19' });
    assert.equal(followNewGoal(past, change), past, 'a past week is not touched');
});
