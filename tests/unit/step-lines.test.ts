import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stepLines } from '../../src/features/recipes/step-lines.ts';

const lines = (text: string) => stepLines(text).map(line => line.text);
const joined = (text: string) => stepLines(text).map(line => line.text + line.gap).join('');

test('a step is cut at the end of each sentence', () => {
    assert.deepEqual(lines('Heat the pan. Add the oats and stir! Is it thick? 2 more minutes are enough.'), [
        'Heat the pan.', 'Add the oats and stir!', 'Is it thick?', '2 more minutes are enough.',
    ]);
    assert.deepEqual(lines('Stir. Serve.'), ['Stir.', 'Serve.']);
    assert.deepEqual(lines('Mezcla bien. Ábrelo. ¿Está listo? “Sí.” Sirve.'), [
        'Mezcla bien.', 'Ábrelo.', '¿Está listo?', '“Sí.”', 'Sirve.',
    ]);
    assert.deepEqual(lines('Cook 10 min. Remove the pan.'), ['Cook 10 min.', 'Remove the pan.']);
});

test('a line break the writer made is kept as a cut', () => {
    assert.deepEqual(lines('chop the kale\n- fry the oats\n\nserve'), ['chop the kale', '- fry the oats', 'serve']);
    assert.deepEqual(lines('Mix (keep the lid\non it. Then stir'), ['Mix (keep the lid', 'on it.', 'Then stir']);
});

test('text stays whole where a cut is not sure', () => {
    for (const text of [
        'Mix the glaze (2 Tbsp. honey, 1 tsp. salt. Taste it first) into the bowl.',
        'Add 2 Tbsp. Dijon mustard and 1 oz. Parmesan.',
        'Add 1 tsp. (5 ml) at a time.',
        'Slice it 3/4 in. (2 cm) thick.',
        'Use a No. 5 disher.',
        'Cook approx. 5 minutes in a 5.5 qt. Dutch oven.',
        'Season with Mrs. Dash or a mild blend, e.g. Old Bay.',
        'Use U.S. Grade A eggs.',
        'Rest 5 to 7 minutes ... then serve',
    ]) {
        assert.deepEqual(lines(text), [text]);
    }
    assert.deepEqual(lines('1. Heat the pan. 2. Add the oats.'), ['1. Heat the pan.', '2. Add the oats.']);
    assert.deepEqual(lines('Fold the egg whites in. Bake it.'), ['Fold the egg whites in.', 'Bake it.']);
    assert.deepEqual(lines('Add the salt (2 tsp.). Stir.'), ['Add the salt (2 tsp.).', 'Stir.']);
});

test('the pieces of a step join back to exactly the saved text', () => {
    for (const text of [
        'Heat the pan.  Add oats.\r\n\r\nServe.  ',
        '  Two leading spaces. Then text.\n',
        'One (open bracket. Never closed. Still one.',
        'No end mark',
        '',
        ' \n ',
        '5. 6. 7.',
        'Heat to 400°F (204°C). Cook 12 to 15 minutes.\tServe.',
    ]) {
        assert.equal(joined(text), text.trim(), JSON.stringify(text));
        for (const line of stepLines(text)) {
            assert.equal(line.text, line.text.trim(), 'the white space belongs to the gap');
            assert.match(line.gap, /^\s*$/);
            assert.notEqual(line.text, '');
        }
    }
    assert.deepEqual(lines(' \n '), []);
});

test('short forms of hand typed recipes do not start a new line', () => {
    const texts = (step: string) => stepLines(step).map(({ text }) => text);
    assert.deepEqual(texts('Preheat to 350 deg. F. Bake.'), ['Preheat to 350 deg. F.', 'Bake.']);
    assert.deepEqual(texts('Add 1 c. Greek yogurt and 2 T. Butter. Stir.'), ['Add 1 c. Greek yogurt and 2 T. Butter.', 'Stir.']);
    assert.deepEqual(texts('Heat to 180 C. Add 1 pkt. Ranch and 1 sm. Onion.'), ['Heat to 180 C.', 'Add 1 pkt. Ranch and 1 sm. Onion.']);
    assert.deepEqual(texts('Add \u00bd c. Greek yogurt. Slice it \u00bd in. (1 cm) thick.'), ['Add \u00bd c. Greek yogurt.', 'Slice it \u00bd in. (1 cm) thick.']);
    assert.deepEqual(texts('Step 1. Heat the pan. Stir.'), ['Step 1. Heat the pan.', 'Stir.']);
});
