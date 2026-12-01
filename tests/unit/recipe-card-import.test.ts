import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const fixtureDir = new URL('../fixtures/recipe-cards/', import.meta.url);
const fixture = (id: string) => readFileSync(new URL(`${id}.card.json`, fixtureDir));
const card = (id: string) => JSON.parse(fixture(id).toString('utf8'));
const jsonFile = (name: string, value: unknown) => new File([JSON.stringify(value)], name);
const cardFile = (id: string) => new File([new Uint8Array(fixture(id))], `${id}.card.json`);

function savedCard(id: string) {
    const original = card(id);
    return {
        card: original,
        title: original.title,
        description: original.description,
        mealType: original.mealType,
        tags: original.tags,
        servings: original.servings,
        ingredients: original.ingredients,
        instructions: original.instructions,
        cookTime: original.times.cookMinutes,
        calories: original.nutritionPerServing.calories,
        protein: original.nutritionPerServing.protein,
        carbs: original.nutritionPerServing.carbs,
        fat: original.nutritionPerServing.fat,
        source: 'imported',
        folders: [],
        imageUrl: '',
    };
}

test('U1 recipe import validates MOCK-A through C and rejects the unknown field on MOCK-D', async () => {
    const mod = await import('../../src/features/recipes/import/cardCheck.ts').catch(() => null);
    assert.ok(mod, 'recipe import module is missing');

    const files = ['MOCK-A', 'MOCK-B', 'MOCK-C', 'MOCK-D'].map(cardFile);
    const result = await mod.checkRecipeFiles(files);
    assert.deepEqual(result.cards.map(entry => entry.errors), [[], [], [], ['unknown field mystery']]);
    assert.deepEqual(result.cards.slice(0, 3).map(entry => entry.card), ['MOCK-A', 'MOCK-B', 'MOCK-C'].map(card));
});

test('U2 recipe import names bad fields, invalid UTF-8 and duplicate cards or photos', async () => {
    const mod = await import('../../src/features/recipes/import/cardCheck.ts').catch(() => null);
    assert.ok(mod, 'recipe import module is missing');

    const mutations = [
        ['unknown field times.mystery', { times: { ...card('MOCK-A').times, mystery: 1 } }],
        ['unknown field ingredients[1].mystery', {
            ingredients: card('MOCK-A').ingredients.map((item: object, index: number) =>
                index === 1 ? { ...item, mystery: true } : item),
        }],
        ['times.cookMinutes missing', { times: {} }],
        ['times.cookMinutes', { times: { cookMinutes: 1441 } }],
        ['nutritionPerServing.calories', { nutritionPerServing: { ...card('MOCK-A').nutritionPerServing, calories: null } }],
        ['nutritionPerServing.calories', { nutritionPerServing: { ...card('MOCK-A').nutritionPerServing, calories: 10001 } }],
        ['nutritionPerServing.protein', { nutritionPerServing: { ...card('MOCK-A').nutritionPerServing, protein: 1001 } }],
        ['servings', { servings: 0 }],
        ['title', { title: 'x'.repeat(201) }],
        ['id', { id: 'bad id' }],
    ] as const;
    for (const [path, change] of mutations) {
        const { cards: [entry] } = await mod.checkRecipeFiles([jsonFile('mutated.json', { ...card('MOCK-A'), ...change })]);
        assert.ok(entry.errors.some(error => error.startsWith(path)), `${path}: ${entry.errors.join(', ')}`);
    }

    const bytes = Uint8Array.from([34, 0xff, 34]);
    const broken = await mod.checkRecipeFiles([new File([bytes], 'broken.json')]);
    assert.match(broken.cards[0].errors.join(', '), /UTF-8/);

    const duplicate = await mod.checkRecipeFiles([cardFile('MOCK-A'), jsonFile('duplicate.json', card('MOCK-A'))]);
    assert.deepEqual(duplicate.cards.map(entry => entry.errors), [['duplicate id'], ['duplicate id']]);

    const photos = await mod.checkRecipeFiles([cardFile('MOCK-A'), new File(['photo'], 'MOCK-A.JPG'), new File(['photo'], 'MOCK-A.webp')]);
    assert.deepEqual(photos.cards[0].errors, ['two photos']);
});

test('U3 recipe import maps MOCK-A into the complete contract record', async () => {
    const mod = await import('../../src/features/recipes/import/cardMapper.ts').catch(() => null);
    assert.ok(mod, 'recipe import module is missing');

    const now = { seconds: 12, nanoseconds: 0 };
    const expected = { ...savedCard('MOCK-A'), createdAt: now, updatedAt: now };
    const mapped = mod.mapRecipeCard(card('MOCK-A'), now);
    assert.deepEqual(mapped, expected);
});

test('U4 recipe import compares independent card paths, preserving null and absent keys', async () => {
    const mod = await import('../../src/features/recipes/import/cardComparer.ts').catch(() => null);
    assert.ok(mod, 'recipe import module is missing');

    const savedA = savedCard('MOCK-A');
    assert.deepEqual(mod.compareRecipeCard(card('MOCK-A'), savedA), []);
    savedA.card.ingredients[0].altQuantity = '7';
    delete savedA.card.notes.tips;
    assert.deepEqual(mod.compareRecipeCard(card('MOCK-A'), savedA).sort(), [
        'card.ingredients[0].altQuantity',
        'card.notes.tips',
        'ingredients[0].altQuantity',
    ]);

    const savedC = savedCard('MOCK-C');
    assert.deepEqual(mod.compareRecipeCard(card('MOCK-C'), savedC), []);
    savedC.card.nutritionPerServing.sugars = 0;
    savedC.card.instructions[1].timer = 0;
    assert.deepEqual(mod.compareRecipeCard(card('MOCK-C'), savedC).sort(), [
        'card.instructions[1].timer',
        'card.nutritionPerServing.sugars',
        'instructions[1].timer',
    ]);
});

test('U5 recipe import reads from the server and reports a saved card it cannot check', async () => {
    const firestore = `data:text/javascript,${encodeURIComponent(`
        export const calls = [];
        export async function getDocFromServer(ref) {
            calls.push(['server', ref]);
            if (ref.error) throw Error('server unavailable');
            return { data: () => ref.record };
        }
        export async function getDoc(ref) {
            calls.push(['cache', ref]);
            return { data: () => ref.record };
        }
    `)}`;
    const hook = registerHooks({
        resolve(specifier, context, nextResolve) {
            if (specifier === 'firebase/firestore' && context.parentURL?.endsWith('/cardReadBack.ts')) {
                return { url: firestore, shortCircuit: true };
            }
            return nextResolve(specifier, context);
        },
    });
    try {
        const mod = await import('../../src/features/recipes/import/cardReadBack.ts').catch(() => null);
        assert.ok(mod, 'recipe import module is missing');

        const { calls } = await import(firestore);
        const valid = { record: savedCard('MOCK-A') };
        const offline = { ...valid, error: true };
        const value = card('MOCK-A');
        assert.deepEqual(await mod.readRecipeCard(valid, value, true), { matches: true, lines: [] });
        assert.deepEqual(await mod.readRecipeCard(offline, value, true), { matches: false, lines: ['MOCK-A: saved, not checked'] });
        assert.deepEqual(calls, [['server', valid], ['server', offline]]);
    } finally {
        hook.deregister();
    }
});

test('U6 recipe import rejects unsafe numbers and out-of-range timers by path', async () => {
    const { checkRecipeFiles } = await import('../../src/features/recipes/import/cardCheck.ts');
    const original = card('MOCK-A');
    const withTimer = (timer: string) => new File([
        JSON.stringify({ ...original, instructions: [{ step: 'Synthetic step', timer: 0 }] })
            .replace('"timer":0', `"timer":${timer}`),
    ], 'timer.json');
    const files = [
        withTimer('9007199254740993'), withTimer('-1'), withTimer('86401'), withTimer('1e400'),
        jsonFile('prep.json', { ...original, times: { ...original.times, prepMinutes: 1000001 } }),
        jsonFile('fiber.json', {
            ...original,
            nutritionPerServing: { ...original.nutritionPerServing, fiber: -1000001 },
        }),
    ];
    const paths = [
        'instructions[0].timer', 'instructions[0].timer', 'instructions[0].timer', 'instructions[0].timer',
        'times.prepMinutes', 'nutritionPerServing.fiber',
    ];
    for (const [index, file] of files.entries()) {
        const { cards: [entry] } = await checkRecipeFiles([file]);
        assert.ok(entry.errors.some(error => error.startsWith(paths[index])), `${paths[index]} should be rejected (${file.name}, case ${index + 1})`);
        assert.equal(entry.card, undefined);
    }
    for (const timer of ['0', '86400']) {
        const { cards: [entry] } = await checkRecipeFiles([withTimer(timer)]);
        assert.deepEqual(entry.errors, []);
    }
});
