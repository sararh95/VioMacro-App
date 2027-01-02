import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    PLANNER_WEEK_MEMORY_MS, encodePlannerWeekChoice, isPlannerWeekOutdated, readPlannerWeekChoice,
    renewPlannerWeekChoice, resolvePlannerWeek, stepPlannerWeek, wakingGestureClicks, WAKING_QUIET_MS,
} from '../../src/features/meal-planning/lib/planner-week.ts';
import { createEmptyPlan, generateWeekPlan } from '../../src/features/meal-planning/lib/plan-generator.ts';
import { toLocalDateKey } from '../../src/shared/date-utils.ts';

/**
 * 1.0 G17 (R9, N1): the Planner shows the right week.
 *
 * R9: the Planner opens on this week. A pick of another week is used only
 * while it is fresh. It used to be kept for the whole life of the browser tab.
 * N1: the week on screen, and every new plan, starts on a Monday.
 *
 * Every date here is built from local calendar parts, so the tests give the
 * same answer in any timezone.
 */

const HOUR = 60 * 60 * 1000;
// Friday 13 November 2026, 10:00. Its week starts on Monday 9 November.
const NOW = new Date(2026, 10, 13, 10, 0, 0);
const THIS_WEEK = '2026-11-09';
const NEXT_WEEK = '2026-11-16';
const record = (week: unknown, at: unknown, pick: unknown = true) => JSON.stringify({ week, at, pick });
const ago = (ms: number) => NOW.getTime() - ms;
const shown = (saved: string | null) => toLocalDateKey(resolvePlannerWeek(saved, NOW));

test('R9: with nothing saved the Planner opens this week', () => {
    assert.equal(shown(null), THIS_WEEK);
    assert.equal(shown(''), THIS_WEEK);
});

test('R9: a bare week from an older version has no age and is not used', () => {
    assert.equal(readPlannerWeekChoice('2026-10-26', NOW), null);
    assert.equal(shown('2026-10-26'), THIS_WEEK);
    assert.equal(shown(NEXT_WEEK), THIS_WEEK);
});

test('R9: a week picked less than 4 hours ago is kept', () => {
    assert.equal(PLANNER_WEEK_MEMORY_MS, 4 * HOUR);
    for (const age of [0, 60_000, 3 * HOUR, 4 * HOUR - 1]) {
        assert.equal(shown(record(NEXT_WEEK, ago(age))), NEXT_WEEK, `age ${age} ms`);
        assert.equal(shown(record('2026-10-26', ago(age))), '2026-10-26', `past week, age ${age} ms`);
        assert.equal(isPlannerWeekOutdated(record(NEXT_WEEK, ago(age)), NOW), false, `age ${age} ms`);
    }
});

test('R9: a week picked 4 hours ago or more opens this week', () => {
    for (const age of [4 * HOUR, 5 * HOUR, 24 * HOUR, 18 * 24 * HOUR]) {
        assert.equal(shown(record(NEXT_WEEK, ago(age))), THIS_WEEK, `age ${age} ms`);
        assert.equal(shown(record('2026-10-26', ago(age))), THIS_WEEK, `past week, age ${age} ms`);
        assert.equal(isPlannerWeekOutdated(record(NEXT_WEEK, ago(age)), NOW), true, `age ${age} ms`);
        assert.equal(renewPlannerWeekChoice(record(NEXT_WEEK, ago(age)), NOW), null, `age ${age} ms`);
    }
});

test('R9: a clock that steps back a little keeps the choice; a far future stamp is not trusted', () => {
    for (const ahead of [1, 60_000, 4 * HOUR - 1]) {
        const saved = record(NEXT_WEEK, NOW.getTime() + ahead);
        assert.equal(shown(saved), NEXT_WEEK, `stamp ${ahead} ms ahead`);
        assert.equal(isPlannerWeekOutdated(saved, NOW), false, `stamp ${ahead} ms ahead`);
        assert.deepEqual(JSON.parse(renewPlannerWeekChoice(saved, NOW)!), { week: NEXT_WEEK, at: NOW.getTime(), pick: true });
    }
    for (const ahead of [4 * HOUR, 30 * 24 * HOUR]) {
        const saved = record(NEXT_WEEK, NOW.getTime() + ahead);
        assert.equal(shown(saved), THIS_WEEK, `stamp ${ahead} ms ahead`);
        assert.equal(isPlannerWeekOutdated(saved, NOW), true, `stamp ${ahead} ms ahead`);
    }
});

test('R9: being on this week is not a pick, so it is never renewed or kept', () => {
    assert.deepEqual(JSON.parse(encodePlannerWeekChoice(new Date(2026, 10, 9), NOW)), { week: THIS_WEEK, at: NOW.getTime(), pick: false });
    assert.deepEqual(JSON.parse(encodePlannerWeekChoice(new Date(2026, 10, 15, 22), NOW)), { week: THIS_WEEK, at: NOW.getTime(), pick: false });
    for (const age of [0, 60_000, 3 * HOUR, 5 * HOUR]) {
        const saved = record(THIS_WEEK, ago(age), false);
        assert.deepEqual(readPlannerWeekChoice(saved, NOW), { week: THIS_WEEK, fresh: false }, `age ${age} ms`);
        assert.equal(renewPlannerWeekChoice(saved, NOW), null, `age ${age} ms`);
        assert.equal(isPlannerWeekOutdated(saved, NOW), false, `age ${age} ms`);
        assert.equal(shown(saved), THIS_WEEK, `age ${age} ms`);
    }
});

test('R9: a damaged record opens this week and never throws', () => {
    const damaged = [
        'null', '{}', '[]', '"2026-11-16"', '7', 'not json', '{"week":',
        record(5, ago(0)), record(NEXT_WEEK, String(ago(0))), record(NEXT_WEEK, null),
        record('2026-02-30', ago(0)), record('2026-13-01', ago(0)), record('16/11/2026', ago(0)),
        record('2026-11-16T00:00:00', ago(0)), JSON.stringify({ week: NEXT_WEEK, pick: true }),
        JSON.stringify({ at: ago(0), pick: true }), '{"week":"2026-11-16","at":1e999,"pick":true}',
        JSON.stringify({ week: NEXT_WEEK, at: ago(0) }), record(NEXT_WEEK, ago(0), 'true'), record(NEXT_WEEK, ago(0), 1),
    ];
    for (const saved of damaged) {
        assert.equal(readPlannerWeekChoice(saved, NOW), null, saved);
        assert.equal(shown(saved), THIS_WEEK, saved);
        assert.equal(renewPlannerWeekChoice(saved, NOW), null, saved);
        assert.equal(isPlannerWeekOutdated(saved, NOW), false, saved);
    }
});

test('N1: a stored day inside a week is read as that week\'s Monday', () => {
    for (const day of ['2026-11-16', '2026-11-17', '2026-11-21', '2026-11-22']) {
        assert.equal(shown(record(day, ago(0))), NEXT_WEEK, day);
        assert.deepEqual(readPlannerWeekChoice(record(day, ago(0)), NOW), { week: NEXT_WEEK, fresh: true }, day);
    }
});

test('R9 / N1: the stored record holds the Monday, the time and the pick, and reads back', () => {
    const wednesday = new Date(2026, 10, 18, 15, 30);
    const saved = encodePlannerWeekChoice(wednesday, NOW);
    assert.deepEqual(JSON.parse(saved), { week: NEXT_WEEK, at: NOW.getTime(), pick: true });
    assert.deepEqual(readPlannerWeekChoice(saved, NOW), { week: NEXT_WEEK, fresh: true });
    assert.equal(shown(saved), NEXT_WEEK);
    assert.deepEqual(JSON.parse(encodePlannerWeekChoice(new Date(2026, 10, 2), NOW)), { week: '2026-11-02', at: NOW.getTime(), pick: true });
});

test('R9: using the Planner again renews a fresh choice, never a stale one', () => {
    const picked = record(NEXT_WEEK, ago(3 * HOUR));
    const renewed = renewPlannerWeekChoice(picked, NOW);
    assert.deepEqual(JSON.parse(renewed!), { week: NEXT_WEEK, at: NOW.getTime(), pick: true });

    // 3 hours after the renewal the pick is 6 hours old, and still kept.
    const later = new Date(NOW.getTime() + 3 * HOUR);
    assert.equal(toLocalDateKey(resolvePlannerWeek(renewed, later)), NEXT_WEEK);
    assert.equal(toLocalDateKey(resolvePlannerWeek(picked, later)), THIS_WEEK);

    assert.equal(renewPlannerWeekChoice(record(NEXT_WEEK, ago(4 * HOUR)), NOW), null);
    assert.equal(renewPlannerWeekChoice('2026-11-16', NOW), null);
    assert.equal(renewPlannerWeekChoice(null, NOW), null);
});

test('R9: an open Planner is outdated only when its week is not kept and is another week', () => {
    assert.equal(isPlannerWeekOutdated(record(NEXT_WEEK, ago(5 * HOUR)), NOW), true);
    assert.equal(isPlannerWeekOutdated(record('2026-10-26', ago(5 * HOUR)), NOW), true);
    assert.equal(isPlannerWeekOutdated(record('2026-11-02', ago(0), false), NOW), true);
    assert.equal(isPlannerWeekOutdated(record(THIS_WEEK, ago(5 * HOUR)), NOW), false);
    assert.equal(isPlannerWeekOutdated(record(THIS_WEEK, ago(5 * HOUR), false), NOW), false);
    assert.equal(isPlannerWeekOutdated(record(NEXT_WEEK, ago(HOUR)), NOW), false);
    assert.equal(isPlannerWeekOutdated(null, NOW), false);
    assert.equal(isPlannerWeekOutdated('2026-10-26', NOW), false);
});

test('R9: a Planner that was on this week follows the calendar from Monday 00:00', () => {
    const sundayEvening = new Date(2026, 10, 15, 23, 0);
    const saved = encodePlannerWeekChoice(sundayEvening, sundayEvening);
    assert.deepEqual(JSON.parse(saved), { week: THIS_WEEK, at: sundayEvening.getTime(), pick: false });
    assert.equal(isPlannerWeekOutdated(saved, new Date(2026, 10, 15, 23, 59, 59)), false);
    assert.equal(renewPlannerWeekChoice(saved, new Date(2026, 10, 15, 23, 30)), null);

    // Used again minutes or hours later: it must not stay on last week.
    for (const later of [new Date(2026, 10, 16, 0, 0), new Date(2026, 10, 16, 0, 10), new Date(2026, 10, 16, 1, 0), new Date(2026, 10, 16, 7, 0)]) {
        assert.equal(isPlannerWeekOutdated(saved, later), true, later.toString());
        assert.equal(renewPlannerWeekChoice(saved, later), null, later.toString());
        assert.equal(toLocalDateKey(resolvePlannerWeek(saved, later)), NEXT_WEEK, later.toString());
    }
});

test('R9: a week picked on purpose stays across Monday 00:00 while it is fresh', () => {
    const sundayEvening = new Date(2026, 10, 15, 23, 0);
    const justAfterMidnight = new Date(2026, 10, 16, 0, 10);

    // On Sunday evening the user went back to the week of 2 November.
    const earlier = encodePlannerWeekChoice(new Date(2026, 10, 2), sundayEvening);
    assert.equal(isPlannerWeekOutdated(earlier, justAfterMidnight), false);
    assert.equal(toLocalDateKey(resolvePlannerWeek(earlier, justAfterMidnight)), '2026-11-02');

    // Just after midnight the user goes back one week to tick Sunday's dinner.
    const backToSunday = encodePlannerWeekChoice(new Date(2026, 10, 9), justAfterMidnight);
    assert.deepEqual(readPlannerWeekChoice(backToSunday, new Date(2026, 10, 16, 1, 0)), { week: THIS_WEEK, fresh: true });
    assert.deepEqual(readPlannerWeekChoice(backToSunday, new Date(2026, 10, 16, 4, 10)), { week: THIS_WEEK, fresh: false });

    // A pick of next week, still in use when that week starts, is then simply this week.
    const ahead = encodePlannerWeekChoice(new Date(2026, 10, 16), sundayEvening);
    const renewed = renewPlannerWeekChoice(ahead, justAfterMidnight);
    assert.deepEqual(JSON.parse(renewed!), { week: NEXT_WEEK, at: justAfterMidnight.getTime(), pick: true });
    const mondayMorning = new Date(2026, 10, 16, 9, 0);
    assert.equal(isPlannerWeekOutdated(renewed, mondayMorning), false);
    assert.equal(toLocalDateKey(resolvePlannerWeek(renewed, mondayMorning)), NEXT_WEEK);
});

test('R9: whether a week was picked is stored, not worked out again from the time', () => {
    // On this week, stored on Sunday at 23:00. Read later in a timezone where
    // that instant is already Monday, the time alone would call it a pick of
    // last week. The stored answer still says it was not a pick.
    const sundayEvening = new Date(2026, 10, 15, 23, 0);
    const saved = encodePlannerWeekChoice(sundayEvening, sundayEvening);
    const asIfFurtherEast = JSON.parse(saved);
    asIfFurtherEast.at += 2 * HOUR;
    const mondayEarly = new Date(2026, 10, 16, 2, 0);
    assert.deepEqual(readPlannerWeekChoice(JSON.stringify(asIfFurtherEast), mondayEarly), { week: THIS_WEEK, fresh: false });
    assert.equal(isPlannerWeekOutdated(JSON.stringify(asIfFurtherEast), mondayEarly), true);
    assert.equal(renewPlannerWeekChoice(JSON.stringify(asIfFurtherEast), mondayEarly), null);
});

// The waking gesture. Times are event time stamps in milliseconds; the Planner woke at 1000.
const WOKE = 1000;

test('R9: the click of the touch that woke the Planner is dropped, however late the finger lifts', () => {
    assert.equal(WAKING_QUIET_MS, 400);
    for (const lift of [1, 80, 399, 400, 900, 5000]) {
        const gesture = wakingGestureClicks(WOKE, true);
        assert.equal(gesture.isFromWakingGesture(WOKE + lift), true, `finger lifts after ${lift} ms`);
    }
});

test('R9: after the waking touch, a click with no new touch is the user\'s own once the quiet time is over', () => {
    const gesture = wakingGestureClicks(WOKE, true);
    assert.equal(gesture.isFromWakingGesture(WOKE + 60), true);
    assert.equal(gesture.isFromWakingGesture(WOKE + 399), true, 'still in the quiet time');
    assert.equal(gesture.isFromWakingGesture(WOKE + 400), false);
    assert.equal(gesture.isFromWakingGesture(WOKE + 900), false);
});

test('R9: a click into a background window: focus wakes the Planner and the pointer follows', () => {
    for (const [down, lift] of [[5, 90], [0, 30], [399, 460], [300, 2400]]) {
        const gesture = wakingGestureClicks(WOKE, false);
        gesture.pointerDown(WOKE + down);
        assert.equal(gesture.isFromWakingGesture(WOKE + lift), true, `pointer down after ${down} ms, click after ${lift} ms`);
    }
    // A pointer stamped a little before the focus event is the same gesture.
    const early = wakingGestureClicks(WOKE, false);
    early.pointerDown(WOKE - 10);
    assert.equal(early.isFromWakingGesture(WOKE + 500), true);
});

test('R9: a pointer that goes down after the quiet time is the user\'s own', () => {
    for (const down of [400, 401, 650, 5000]) {
        const gesture = wakingGestureClicks(WOKE, false);
        gesture.pointerDown(WOKE + down);
        assert.equal(gesture.isFromWakingGesture(WOKE + down + 50), false, `pointer down after ${down} ms`);
    }
    // The same after a waking touch that made no click (a scroll).
    const scrolled = wakingGestureClicks(WOKE, true);
    scrolled.pointerDown(WOKE + 700);
    assert.equal(scrolled.isFromWakingGesture(WOKE + 750), false);
});

test('R9: a click made with no pointer is dropped only in the quiet time', () => {
    for (const [at, dropped] of [[0, true], [200, true], [399, true], [400, false], [1300, false]] as const) {
        assert.equal(wakingGestureClicks(WOKE, false).isFromWakingGesture(WOKE + at), dropped, `click after ${at} ms`);
    }
});

test('R9: a double tap that wakes the Planner loses both clicks, and a later tap is kept', () => {
    const gesture = wakingGestureClicks(WOKE, true);
    assert.equal(gesture.isFromWakingGesture(WOKE + 50), true, 'first tap');
    gesture.pointerDown(WOKE + 150);
    assert.equal(gesture.isFromWakingGesture(WOKE + 200), true, 'second tap 150 ms after the first');
    gesture.pointerDown(WOKE + 380);
    assert.equal(gesture.isFromWakingGesture(WOKE + 440), true, 'third tap went down in the quiet time');
    gesture.pointerDown(WOKE + 700);
    assert.equal(gesture.isFromWakingGesture(WOKE + 750), false, 'a tap after the quiet time');
});

test('R9 known limit: a second tap that goes down after the quiet time is kept', () => {
    const gesture = wakingGestureClicks(WOKE, true);
    assert.equal(gesture.isFromWakingGesture(WOKE + 50), true);
    gesture.pointerDown(WOKE + 450);
    assert.equal(gesture.isFromWakingGesture(WOKE + 500), false);
});

test('N1: the arrows move whole weeks from any day and always land on a Monday', () => {
    const cases: [Date, string, string][] = [
        [new Date(2026, 10, 9), '2026-11-16', '2026-11-02'],          // Monday
        [new Date(2026, 10, 10, 14, 45), '2026-11-16', '2026-11-02'], // Tuesday afternoon
        [new Date(2026, 10, 15, 23, 59), '2026-11-16', '2026-11-02'], // Sunday night
        [new Date(2026, 11, 9), '2026-12-14', '2026-11-30'],          // a Wednesday after a month step
        [new Date(2026, 11, 28), '2027-01-04', '2026-12-21'],         // across the new year
        [new Date(2026, 2, 2), '2026-03-09', '2026-02-23'],           // US clocks go forward on 8 March
        [new Date(2026, 9, 26), '2026-11-02', '2026-10-19'],          // US clocks go back on 1 November
        [new Date(2026, 2, 23), '2026-03-30', '2026-03-16'],          // EU clocks go forward on 29 March
    ];
    for (const [from, next, prev] of cases) {
        for (const [direction, expected] of [['next', next], ['prev', prev]] as const) {
            const result = stepPlannerWeek(from, direction);
            assert.equal(toLocalDateKey(result), expected, `${from.toDateString()} ${direction}`);
            assert.equal(result.getDay(), 1, 'a week starts on Monday');
            assert.equal(result.getHours(), 0, 'a week starts at local midnight');
        }
    }
});

test('N1: seven arrow steps there and back return to the same Monday', () => {
    let date = new Date(2026, 9, 12);
    for (let i = 0; i < 7; i++) date = stepPlannerWeek(date, 'next');
    assert.equal(toLocalDateKey(date), '2026-11-30');
    for (let i = 0; i < 7; i++) date = stepPlannerWeek(date, 'prev');
    assert.equal(toLocalDateKey(date), '2026-10-12');
});

const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const NEXT_WEEK_DATES = ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21', '2026-11-22'];

test('N1: an empty plan starts on its week\'s Monday whatever day it is given', () => {
    for (const given of [new Date(2026, 10, 16), new Date(2026, 10, 17, 9, 30), new Date(2026, 10, 22, 23, 59)]) {
        const plan = createEmptyPlan(given, null);
        assert.equal(plan.weekStart, NEXT_WEEK, given.toDateString());
        assert.equal(plan.weekEnd, '2026-11-22', given.toDateString());
        assert.deepEqual(plan.days.map(day => day.date), NEXT_WEEK_DATES, given.toDateString());
        assert.deepEqual(plan.days.map(day => day.dayName), DAY_NAMES, given.toDateString());
        assert.ok(plan.days.every(day => day.meals.length === 0 && day.totalCalories === 0));
    }
});

test('N1: a generated plan starts on its week\'s Monday whatever day it is given', () => {
    for (const given of [new Date(2026, 10, 16), new Date(2026, 10, 18, 12), new Date(2026, 10, 22)]) {
        const plan = generateWeekPlan([], null, given);
        assert.equal(plan.weekStart, NEXT_WEEK, given.toDateString());
        assert.equal(plan.weekEnd, '2026-11-22', given.toDateString());
        assert.deepEqual(plan.days.map(day => day.date), NEXT_WEEK_DATES, given.toDateString());
        assert.deepEqual(plan.days.map(day => day.dayName), DAY_NAMES, given.toDateString());
    }
});

const legacyMacroSettingsCases = [
    {
        name: 'P1 Planner fills missing gram targets with zeros',
        settings: { macroMode: 'grams', macroTargets: { protein: 160 }, dailyCalorieTarget: 2000 },
        expected: { calories: 2000, protein: 160, carbs: 0, fat: 0 },
    },
    {
        name: 'P2 Planner uses the full default split for partial percentages',
        settings: { macroMode: 'percentage', macroSplit: { protein: 40 }, dailyCalorieTarget: 2000 },
        expected: { calories: 2000, protein: 150, carbs: 175, fat: 78 },
    },
    {
        name: 'P3 Planner keeps zero from a complete percentage split',
        settings: { macroMode: 'percentage', macroSplit: { protein: 0, carbs: 50, fat: 50 }, dailyCalorieTarget: 2000 },
        expected: { calories: 2000, protein: 0, carbs: 250, fat: 111 },
    },
] as const;

for (const { name, settings, expected } of legacyMacroSettingsCases) {
    test(`G34 ${name}`, () => {
        const stored = settings as NonNullable<Parameters<typeof createEmptyPlan>[1]>;
        const given = new Date(2026, 10, 16);
        assert.deepEqual({
            empty: createEmptyPlan(given, stored).dailyTargets,
            generated: generateWeekPlan([], stored, given).dailyTargets,
        }, { empty: expected, generated: expected });
    });
}

for (const [phase, goal] of [['maintenance', 'Maintenance'], ['fat-loss', 'Fat Loss'], ['muscle-gain', 'Muscle Gain']] as const) {
    test(`PLAN-L8 a new week is named after the phase ${phase}, not after the two weights`, () => {
        // By the weights alone the first and the third would be Fat Loss, the second Muscle Gain.
        const weights = phase === 'fat-loss' ? { currentWeight: 70, goalWeight: 75 } : { currentWeight: 75, goalWeight: 70 };
        const stored = { ...weights, phase, dailyCalorieTarget: 2000 } as NonNullable<Parameters<typeof createEmptyPlan>[1]>;
        const given = new Date(2026, 10, 16);
        assert.deepEqual([createEmptyPlan(given, stored).goal, generateWeekPlan([], stored, given).goal], [goal, goal]);
    });
}

test('PLAN-L8 without a known phase a new week is named after the two weights, as before', () => {
    const stored = { currentWeight: 75, goalWeight: 70, dailyCalorieTarget: 2000 } as NonNullable<Parameters<typeof createEmptyPlan>[1]>;
    assert.equal(createEmptyPlan(new Date(2026, 10, 16), stored).goal, 'Fat Loss');
    assert.equal(createEmptyPlan(new Date(2026, 10, 16), null).goal, 'Maintenance');
    // Saved settings are not checked when they are read. A week without a real name could not be saved.
    for (const phase of ['cut', 'constructor', '__proto__']) {
        assert.equal(createEmptyPlan(new Date(2026, 10, 16), { ...stored, phase: phase as 'maintenance' }).goal, 'Fat Loss');
    }
});
