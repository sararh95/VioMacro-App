import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Timestamp } from 'firebase/firestore';
import { draftBaseVersion, matchesOwnSavedTicks, planOnScreen, readPlanDrafts, writePlanDrafts } from '../../src/features/meal-planning/plan-drafts.ts';

function storage() {
    const values = new Map<string, string>();
    return {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => { values.set(key, value); },
    };
}

const draft = (weekStart: string) => ({
    weekStart, weekEnd: weekStart, goal: 'Maintenance',
    days: [{ date: weekStart, dayName: 'Monday', totalCalories: 400, meals: [{
        id: 'draft-dinner', name: 'Draft Dinner', type: 'dinner' as const,
        calories: 400, protein: 30, carbs: 40, fat: 10, isEaten: true,
    }] }],
});

test('B12 local drafts restore ticks and independent weeks after serialization', () => {
    const device = storage();
    const plans = { '2026-11-09': draft('2026-11-09'), '2026-11-16': draft('2026-11-16') };
    writePlanDrafts('user-a', plans, device);
    const restored = readPlanDrafts('user-a', device);
    assert.deepEqual(restored, plans);
    delete restored['2026-11-09'];
    writePlanDrafts('user-a', restored, device);
    assert.deepEqual(readPlanDrafts('user-a', device), { '2026-11-16': plans['2026-11-16'] });
});

test('B12 local drafts are isolated by user on the same device', () => {
    const device = storage();
    writePlanDrafts('user-a', { '2026-11-09': draft('2026-11-09') }, device);
    assert.deepEqual(readPlanDrafts('user-b', device), {});
    writePlanDrafts('user-b', {}, device);
    assert.equal(readPlanDrafts('user-a', device)['2026-11-09'].days[0].meals[0].isEaten, true);
});

test('B12 invalid storage and failed writes surface errors instead of reporting success', () => {
    const device = storage();
    device.setItem('viomacro:plan-drafts:user-a', '{');
    assert.throws(() => readPlanDrafts('user-a', device));
    device.setItem('viomacro:plan-drafts:user-a', JSON.stringify({ '2026-11-09': { weekStart: '2026-11-09' } }));
    assert.throws(() => readPlanDrafts('user-a', device), /Invalid local plan draft/);
    assert.throws(() => writePlanDrafts('user-a', {}, {
        getItem: () => null,
        setItem: () => { throw new Error('Storage full'); },
    }), /Storage full/);
});

test('G35 a tick taken off by this device matches the saved plan, where "not eaten" is left out', () => {
    const week = (eaten: boolean | undefined, status: Record<string, boolean>) => {
        const plan = draft('2026-12-21');
        const meal: Partial<typeof plan.days[0]['meals'][0]> = { ...plan.days[0].meals[0] };
        return { ...plan, id: 'saved', mealStatus: status, days: [{ ...plan.days[0], meals: [{ ...meal, isEaten: eaten } as typeof plan.days[0]['meals'][0]] }] };
    };
    const before = week(true, { 'draft-dinner': true });
    const ticks = new Map([['draft-dinner', false]]);
    assert.equal(matchesOwnSavedTicks(before, week(undefined, { 'draft-dinner': false }), ticks), true);
    assert.equal(matchesOwnSavedTicks(before, week(true, { 'draft-dinner': true }), ticks), false, 'a tick that is still saved is a difference');
    const renamed = week(undefined, { 'draft-dinner': false });
    renamed.days[0].meals[0].name = 'Changed on another device';
    assert.equal(matchesOwnSavedTicks(before, renamed, ticks), false, 'a changed meal is a difference');
    // An earlier tick on screen is on the meal only until the week is read again.
    assert.equal(matchesOwnSavedTicks(week(true, {}), week(true, { 'draft-dinner': true }), new Map()), true, 'an answered tick asks nothing');
    assert.equal(matchesOwnSavedTicks(week(true, {}), week(true, { gone: true }), new Map()), false, 'a tick on another meal is a difference');
});

test('G35 the copy a tick made is shown only until the week was read with another saved version', () => {
    const saved = (seconds: number | null, id = 'week') => ({ ...draft('2026-12-21'), id,
        ...(seconds !== null && { updatedAt: { seconds, nanoseconds: 0 } as Timestamp }) });
    const copy = saved(20);
    for (const [read, shown, why] of [
        [null, 'copy', 'nothing was read yet'],
        [saved(20), 'copy', 'the read is the version the tick started from'],
        [saved(30), 'read', 'another version was saved'],
        [saved(10), 'read', 'the clock of the other device is behind'],
        [saved(null), 'copy', 'a read made while a tick waits has no saved version'],
        [saved(20, 'other'), 'read', 'the week was saved again under another id'],
    ] as const) assert.equal(planOnScreen(copy, read), shown === 'copy' ? copy : read, why);
    const read = saved(30);
    assert.equal(planOnScreen(null, read), read);
    assert.equal(planOnScreen(saved(null), read), read, 'an old plan without a time was saved again');
    assert.equal(planOnScreen(null, null), null);
});

test('G35 a draft never gets the saved version of other content', () => {
    const week = (seconds: number | null, eaten = false, name = 'Draft Dinner') => {
        const plan = draft('2026-12-21');
        Object.assign(plan.days[0].meals[0], { name, isEaten: eaten });
        return { ...plan, id: 'week', ...(seconds !== null && { updatedAt: { seconds, nanoseconds: 0 } as Timestamp }) };
    };
    const at = (seconds: number) => ({ id: 'week', seconds, nanoseconds: 0 });
    const waiting = new Map([[week(1).days[0].meals[0].id, true]]);
    const verified = { version: at(20), ancestors: [at(10)], plan: week(20, true) };
    for (const [plan, base, own, expected, why] of [
        [week(10, true), undefined, verified, 20, 'the same content, one own tick later'],
        [week(10, false), undefined, verified, 10, 'the tick differs: an old copy, or another device ticked it'],
        [week(10, true, 'Other'), undefined, verified, 10, 'the meal differs'],
        [week(5, true), undefined, verified, 5, 'not a version this device started from'],
        [week(null, true), undefined, verified, 20, 'a read during the tick with the checked content'],
        [week(null, true), week(10), undefined, 10, 'a read during the tick counts from before the tick'],
        [week(null, true, 'Other'), week(10), undefined, null, 'other meals never get the version from before the tick'],
        [week(5, true, 'Other'), week(10), undefined, 5, 'an older copy on screen keeps its own version'],
    ] as const) assert.equal(draftBaseVersion(plan, base, own, waiting)?.seconds, expected, why);
    assert.equal(draftBaseVersion(null), null);
    const old = week(null, true); old.days[0].meals[0].id = 'ticked-elsewhere'; const base = week(10); base.days[0].meals[0].id = 'ticked-elsewhere';
    assert.equal(draftBaseVersion(old, base, undefined, waiting)?.seconds, null, 'a tick that is not a waiting one is other content');
});
