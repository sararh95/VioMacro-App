import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markStepText } from '../../src/shared/step-marks.ts';

const marks = (text: string, options = {}) => markStepText(text, { amounts: true, ...options })
    .filter(mark => mark.type !== 'text').map(mark => mark.type + ': ' + mark.content);

test('times are marked with their whole range', () => {
    assert.deepEqual(marks('Roast about 12 to 15 minutes, then rest for 5 more minutes.'), ['time: about 12 to 15 minutes', 'time: 5 more minutes']);
    assert.deepEqual(marks('Soak 1 1/2 hours, 6-7 minutes, 30–45 secs, a 10-minute rest or up to 3 days.'), [
        'time: 1 1/2 hours', 'time: 6-7 minutes', 'time: 30–45 secs', 'time: 10-minute', 'time: 3 days',
    ]);
    assert.deepEqual(marks('Wait ½ hour.'), ['time: ½ hour']);
});

test('temperatures are marked with a degree sign and with their second unit', () => {
    assert.deepEqual(marks('Heat to 400°F (204°C), or 180 C, or 350°F/177°C.'), ['temp: 400°F (204°C)', 'temp: 180 C', 'temp: 350°F/177°C']);
    assert.deepEqual(marks('Freeze at 0°F (-18°C). Cook to 160 to 165 °F.'), ['temp: 0°F (-18°C)', 'temp: 160 to 165 °F']);
});

test('amounts are marked, and the grams after them apart', () => {
    assert.deepEqual(marks('Add the oats (about 2 Tbsp. plus 2 1/2 tsp., 42 g) and milk 1 tsp. (5 ml) at a time.'), [
        'amount: about 2 Tbsp. plus 2 1/2 tsp.', 'metric: , 42 g', 'amount: 1 tsp.', 'metric:  (5 ml',
    ]);
    assert.deepEqual(marks('Use broth (405 g if thick, or 1 3/4 cups, 420 g, if not), 1½ cups water and ½ cup oil.'), [
        'amount: 405 g', 'amount: 1 3/4 cups', 'metric: , 420 g', 'amount: 1½ cups', 'amount: ½ cup',
    ]);
    assert.deepEqual(marks('Mix 1,400 g kale, salt (1/4 tsp. plus 1 small pinch, 1.8 g) and 2 to 3 cloves garlic.'), [
        'amount: 1,400 g', 'amount: 1/4 tsp. plus 1 small pinch', 'metric: , 1.8 g', 'amount: 2 to 3 cloves',
    ]);
    assert.deepEqual(marks('Use a 9 × 13-inch pan, 2 dishes and step 4.'), []);
});

test('amounts are left plain when they do not fit the chosen portions', () => {
    assert.deepEqual(marks('Add 2 cups oats and cook 5 minutes at 180 C.', { amounts: false }), ['time: 5 minutes', 'temp: 180 C']);
});

test('ingredient names are marked only when they are given, the longest name first', () => {
    assert.deepEqual(marks('Fry red onion and Onion.', { ingredients: ['onion', 'red onion', 'at'] }), ['ingredient: red onion', 'ingredient: Onion']);
    assert.deepEqual(marks('Fry red onion.'), []);
});

test('marking never changes the text', () => {
    for (const text of ['', 'Plain.', 'Add 1 cup (240 ml) milk; cook 5 min at 350°F (177°C).\n Rest 2 days.', '1/2', '5 minutes']) {
        assert.equal(markStepText(text, { amounts: true, ingredients: ['milk'] }).map(mark => mark.content).join(''), text);
    }
});
