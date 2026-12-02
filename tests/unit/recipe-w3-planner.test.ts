import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planSaveInput } from '../../src/features/meal-planning/plan-drafts.ts';

test('recipe-w3-planner U1 saves cookDate only when the meal has one', () => {
    const manualMeal = {
        id: 'manual-dinner', name: 'Test dinner', type: 'dinner' as const,
        calories: 200, protein: 10, carbs: 20, fat: 5,
    };
    const batchMeal = { ...manualMeal, id: 'batch-dinner', cookDate: '2026-11-29' };
    const saved = planSaveInput({
        weekStart: '2026-11-30', weekEnd: '2026-12-06', goal: 'Test week',
        days: [{
            date: '2026-11-30', dayName: 'Monday', totalCalories: 400,
            meals: [batchMeal, manualMeal],
        }],
    });

    assert.deepEqual(
        saved.days[0].meals.map(meal => 'cookDate' in meal ? { cookDate: meal.cookDate } : {}),
        [{ cookDate: '2026-11-29' }, {}],
    );
});
