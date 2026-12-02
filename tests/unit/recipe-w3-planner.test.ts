import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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

const freezeNoteProbe = `
    import assert from 'node:assert/strict';
    import { freezeNote } from ${JSON.stringify(import.meta.resolve('../../src/features/meal-planning/lib/cook-day.ts'))};
    const [cookDate, ...week] = process.argv.slice(1);
    assert.deepEqual(week.map(day => freezeNote(day, cookDate)), [
        null, null, null,
        'Freeze on cook day', 'Freeze on cook day', 'Freeze on cook day', 'Freeze on cook day',
    ], 'seven calendar days have notes only on days 4 through 7');
`;

const freezeWeeks = [
    {
        name: 'U2 keeps Thursday when Santiago advances at midnight',
        tz: 'America/Santiago',
        cookDate: '2026-09-06',
        week: ['2026-09-07', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11', '2026-09-12', '2026-09-13'],
    },
    {
        name: 'U3 keeps four freeze notes after Los Angeles spring forward',
        tz: 'America/Los_Angeles',
        cookDate: '2026-03-08',
        week: ['2026-03-09', '2026-03-10', '2026-03-11', '2026-03-12', '2026-03-13', '2026-03-14', '2026-03-15'],
    },
    {
        name: 'U4 keeps four freeze notes after Los Angeles fall back',
        tz: 'America/Los_Angeles',
        cookDate: '2026-11-01',
        week: ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08'],
    },
];

for (const { name, tz, cookDate, week } of freezeWeeks) {
    test('recipe-w3-planner ' + name, () => {
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', freezeNoteProbe, cookDate, ...week], {
            env: { ...process.env, TZ: tz },
            encoding: 'utf8',
        });
        assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    });
}
