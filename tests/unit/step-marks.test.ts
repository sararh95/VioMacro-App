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

test('a mark never holds only the end of a number', () => {
    assert.deepEqual(marks('Add .5 tsp salt, 1\u20442 cup milk, 1 / 2 cup oil and 1 and 1/2 cups oats.'), [
        'amount: .5 tsp', 'amount: 1\u20442 cup', 'amount: 1 / 2 cup', 'amount: 1 and 1/2 cups',
    ]);
    assert.deepEqual(marks('Divide between 2, 1/2 cup each. Use 1 or 2 cups. Rest .5 hours. Heat to 1000\u00b0F.'), [
        'amount: 1/2 cup', 'amount: 1 or 2 cups', 'time: .5 hours', 'temp: 1000\u00b0F',
    ]);
    assert.deepEqual(marks('Add 1,5 cups milk and rest 1:30 hours.'), [], 'an unknown way to write a number stays plain');
    assert.deepEqual(marks('Bake at 180 C/350 F, or 350 degrees F.'), ['temp: 180 C', 'temp: 350 F', 'temp: 350 degrees F']);
    assert.deepEqual(marks('Turn the pan 90 degrees.'), []);
});

test('a number written with a dash, "and" or "&" is marked whole or not at all', () => {
    assert.deepEqual(marks('Add 1-1/2 to 2 cups flour, 1 to 2-1/2 cups oats and 1-1/2 cups milk.'), [
        'amount: 1-1/2 to 2 cups', 'amount: 1 to 2-1/2 cups', 'amount: 1-1/2 cups',
    ]);
    assert.deepEqual(marks('Add 1 and \u00bd cups oats, 1 & 1/2 cups milk and 2-\u00bd tsp. salt.'), [
        'amount: 1 and \u00bd cups', 'amount: 1 & 1/2 cups', 'amount: 2-\u00bd tsp.',
    ]);
    assert.deepEqual(marks('Simmer 1-1/2 to 2 hours, then cook 5-to-7 minutes.'), ['time: 1-1/2 to 2 hours', 'time: 5-to-7 minutes']);
    assert.deepEqual(marks('Add 1 - 1/2 to 2 cups flour.'), [], 'it is not sure if 1 1/2 is meant');
    assert.deepEqual(marks('Use code 7-7-2 cups.'), [], 'only the end of a longer number stays plain');
});

test('a temperature without a degree sign keeps its range and its minus', () => {
    assert.deepEqual(marks('Bake at 350-375 F, 350 to 375 F or 180\u2013200 C. Freeze at -18 C.'), [
        'temp: 350-375 F', 'temp: 350 to 375 F', 'temp: 180\u2013200 C', 'temp: -18 C',
    ]);
    assert.deepEqual(marks('Bake at 350\u00b0 to 375\u00b0F or 180\u00b0-200\u00b0C.'), ['temp: 350\u00b0 to 375\u00b0F', 'temp: 180\u00b0-200\u00b0C']);
    assert.deepEqual(marks('Simmer 12 c. broth and 10 to 12 c. water. Bake at 350 f or 180 c.'), ['temp: 350 f', 'temp: 180 c'], 'a small c after a small number means cups');
    assert.deepEqual(marks('Cook the chicken to 74 c. Simmer at 85-90 c. Freeze at -18 c or -20 to -18 C.'), [
        'temp: 74 c', 'temp: 85-90 c', 'temp: -18 c', 'temp: -20 to -18 C',
    ]);
    assert.deepEqual(marks('Freeze at -20 to -18\u00b0C. Keep at 4 to 18 C. Add 8 to 12 c. broth.'), ['temp: -20 to -18\u00b0C', 'temp: 4 to 18 C']);
    assert.deepEqual(marks('Chill to 40 F-45 F or 4\u00b0C-7\u00b0C.'), ['temp: 40 F', 'temp: 45 F', 'temp: 4\u00b0C', 'temp: 7\u00b0C'], 'a dash between two temperatures is not a minus');
});

test('an ingredient without a name does not stop the marks', () => {
    assert.deepEqual(marks('Add salt.', { ingredients: [undefined as unknown as string, 'salt'] }), ['ingredient: salt']);
});

test('amounts are left plain when they do not fit the chosen portions', () => {
    assert.deepEqual(marks('Add 2 cups oats and cook 5 minutes at 180 C.', { amounts: false }), ['time: 5 minutes', 'temp: 180 C']);
});

test('ingredient names are marked only when they are given, the longest name first', () => {
    assert.deepEqual(marks('Fry red onion and Onion.', { ingredients: ['onion', 'red onion', 'at'] }), ['ingredient: red onion', 'ingredient: Onion']);
    assert.deepEqual(marks('Fry red onion.'), []);
    assert.deepEqual(marks('Fry 12 oz chicken breast.', { ingredients: ['12 oz chicken breast'] }), ['ingredient: 12 oz chicken breast']);
});

test('marking never changes the text', () => {
    for (const text of ['', 'Plain.', 'Add 1 cup (240 ml) milk; cook 5 min at 350°F (177°C).\n Rest 2 days.', '1/2', '5 minutes']) {
        assert.equal(markStepText(text, { amounts: true, ingredients: ['milk'] }).map(mark => mark.content).join(''), text);
    }
});
