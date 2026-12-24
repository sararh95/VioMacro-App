import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import type { ImportCard } from '../../src/features/recipes/import/cardCheck.ts';
import type { Recipe } from '../../src/features/recipes/recipeService.ts';

const require = createRequire(import.meta.url);
function sourceModule(path: string): string {
    const absolute = resolve(path);
    const code = ts.transpileModule(readFileSync(absolute, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
    }).outputText.replace(/from\s+(['"])([^'"]+)\1/g, (_all, _quote, specifier: string) => {
        if (!specifier.startsWith('.')) return `from ${JSON.stringify(pathToFileURL(require.resolve(specifier)).href)}`;
        const target = resolve(dirname(absolute), specifier);
        const file = ['', '.ts', '.tsx'].map(ext => target + ext).find(existsSync);
        assert.ok(file, `missing source import ${target}`);
        return `from ${JSON.stringify(sourceModule(file))}`;
    });
    return `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
}

const { default: Detail } = await import(sourceModule('src/features/recipes/components/RecipeDetail.tsx'));
const fixtureIds = ['MOCK-A', 'MOCK-B', 'MOCK-C'];
type FixtureCard = ImportCard & Required<Pick<ImportCard, 'headnote' | 'ingredients' | 'instructions'>>;

function savedCard(id: string) {
    const original = JSON.parse(readFileSync(new URL(`../fixtures/recipe-cards/${id}.card.json`, import.meta.url), 'utf8')) as FixtureCard;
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
    } satisfies Recipe;
}

const oldRecipe = {
    title: 'Old test bowl', mealType: 'dinner', folders: [], imageUrl: '', servings: 2,
    cookTime: 0, calories: 200, protein: 10, carbs: 20, fat: 5,
};

function render(recipe: Omit<Recipe, 'tags'> & Partial<Pick<Recipe, 'tags'>>) {
    return renderToStaticMarkup(createElement(Detail, { recipe, onClose() {}, onStartCooking() {} }));
}

const privateFields = ['id', 'status', 'sourceRecord'];
const otherAssertions = ['quantity', 'unit', 'altQuantity', 'altUnit', 'scale'];

function savedStrings(value: unknown, path = ''): { path: string; text: string }[] {
    if (typeof value === 'string') return value ? [{ path, text: value }] : [];
    if (!value || typeof value !== 'object') return [];
    return Object.entries(value).flatMap(([key, field]) => (
        [...privateFields, ...otherAssertions].includes(key) ? [] : savedStrings(field, `${path}.${key}`)
    ));
}

const htmlEntities: Record<string, string> = { amp: '&', apos: "'", quot: '"', lt: '<', gt: '>' };

function renderedText(html: string) {
    const text = Array.from(html.matchAll(/<[^<>]*>|([^<]+)/g), ([, value]) => value ?? '').join('');
    return text.replace(/&(#\d+|amp|apos|quot|lt|gt);/g, (_, entity: string) => (
        entity.startsWith('#') ? String.fromCodePoint(Number(entity.slice(1))) : htmlEntities[entity]
    ));
}

function visibleText(html: string) {
    return renderedText(html.replace(/<span class="[^"]*group-hover\/tooltip:opacity-100[^"]*">[^<]*<\/span>/g, ''))
        .replace(/\s+/g, ' ').trim();
}

function numberedSteps(html: string) {
    return Array.from(html.matchAll(/<h4\b[^<>]*>(Step \d+)<\/h4>(?:(?!<h4\b).)*?<div data-testid="step-lines"[^<>]*>(.*?)<\/div>/gs),
        ([, heading, body]) => ({ heading, body }));
}

// The lines of a step have a circle to tick as well, so the ingredient rows end where the steps begin.
function ingredientRowsHtml(html: string) {
    return Array.from(html.split('>Preparation</h3>')[0].matchAll(/<label\b[^>]*>(.*?)<\/label>/gs), ([, row]) => row);
}

function mealTypeValues(html: string) {
    return Array.from(html.matchAll(/<dt\b[^>]*>Meal type<\/dt>\s*<dd\b[^>]*>(.*?)<\/dd>/gs),
        ([, value]) => visibleText(value));
}

test('U1 recipe card page displays the saved strings from all three cards', () => {
    const missing = fixtureIds.flatMap(id => {
        const recipe = savedCard(id);
        const html = render(recipe);
        const steps = numberedSteps(html).map(({ heading, body }) => ({ heading, text: visibleText(body) }));
        assert.deepEqual(steps, recipe.card.instructions.map(({ step }, index) => ({
            heading: `Step ${index + 1}`,
            text: step.replace(/\s+/g, ' ').trim(),
        })), `${id} numbered steps must match the saved instructions in order`);
        const pageText = visibleText(html);
        const mealTypes = mealTypeValues(html);
        return savedStrings(recipe.card)
            .filter(({ path, text }) => {
                if (path.startsWith('.instructions.')) return false;
                if (path === '.mealType') return mealTypes.length !== 1 || mealTypes[0] !== text;
                return !pageText.includes(text.replace(/\s+/g, ' '));
            })
            .map(({ path, text }) => `${id}${path}: ${text}`);
    });
    assert.deepEqual(missing, [], 'Saved card text missing from recipe detail');
});

test('U2 recipe card page preserves nutrition zero, unknowns and the one lower bound', () => {
    const recipe = savedCard('MOCK-C');
    const html = render(recipe);
    const list = html.match(/<dl\b[^>]*data-testid="recipe-card-nutrition"[^>]*>([\s\S]*?)<\/dl>/)?.[1] ?? '';
    const rows = [...list.matchAll(/<dt\b[^>]*>(.*?)<\/dt>\s*<dd\b[^>]*>(.*?)<\/dd>/g)]
        .map(([, label, value]) => [visibleText(label), visibleText(value)]);
    assert.deepEqual(rows.filter(([, value]) => value === 'not known yet').map(([label]) => label), ['Sugars', 'Sodium'], 'Only Sugars and Sodium should be unknown');
    assert.deepEqual(rows.filter(([, value]) => value.startsWith('at least ')).map(([label]) => label), ['Protein'], 'Only Protein should carry the lower bound');
    assert.ok(rows.some(([label, value]) => label === 'Fiber' && /^0(?:\s|$)/.test(value)), 'Fiber must display its saved zero');
    assert.doesNotMatch(visibleText(list), /undefined|null|NaN/);
    const pageText = visibleText(html);
    assert.ok(pageText.includes('Per 1 glass (about 280 ml)'), 'Saved nutrition heading is missing');
    assert.ok(recipe.card.nutritionPerServing.sureness);
    assert.ok(pageText.includes(recipe.card.nutritionPerServing.sureness), 'Saved nutrition sureness line is missing');
});

test('U3 recipe card page preserves imported amounts, grams and blank units verbatim', () => {
    const recipe = savedCard('MOCK-A');
    const extra = { quantity: '5', unit: '', item: 'test wedges', altQuantity: '95', altUnit: 'g' };
    recipe.ingredients.push(extra);
    const html = render(recipe);
    const pageText = visibleText(html);
    const rows = ingredientRowsHtml(html).map(renderedText);
    const salt = rows.find(line => line.includes('smoked sea salt')) ?? '';
    const wedges = rows.find(line => line.includes('test wedges')) ?? '';
    const missing = ['1,814 g without shells', 'scant 1/2', 'about 1/3 cup plus 1', 'lb.', 'Tbsp.']
        .filter(text => !pageText.includes(text));
    assert.deepEqual({ missing, wedges: wedges.replace(' (95 g)', '') }, { missing: [], wedges: '5 test wedges' }, 'Saved grams or exact primary amount changed');
    assert.equal(wedges, '5 (95 g) test wedges');
    assert.doesNotMatch(wedges, /pcs/);
    assert.match(salt, /^smoked sea salt\b/);
    assert.doesNotMatch(salt, /\(\)| {2}/);
});

test('U4 recipe card page shows each ingredient group heading once and hides empty lists', () => {
    const html = render(savedCard('MOCK-A'));
    const headings = [...html.matchAll(/<h[1-6]\b[^>]*>(.*?)<\/h[1-6]>/g)];
    for (const [group, items] of [
        ['Hearth Pot', ['fresh green starbeans', 'pearl barley', 'smoked sea salt']],
        ['Sauce for 7', ['cold-pressed walnut oil', 'chopped meadow parsley']],
    ] as const) {
        const matches = headings.filter(([, text]) => visibleText(text) === group);
        assert.equal(matches.length, 1, `Expected one heading for ${group}`);
        for (const item of items) {
            assert.ok(html.indexOf(item, matches[0].index) > matches[0].index, `${group} must come before ${item}`);
        }
    }
    assert.doesNotMatch(render(savedCard('MOCK-C')), /<h[1-6]\b[^>]*>Do ahead<\/h[1-6]>/);
});

test('U5 legacy recipe detail omits invented labels, time, description and bars', () => {
    const html = render(oldRecipe);
    const invented = ['High Protein', 'Quick Prep', 'Difficulty', 'Medium', 'metabolism', 'Prep Time', '15 Mins'];
    const bars = ['100%', '85%', '30%', '45%'];
    assert.deepEqual([
        ...invented.filter(text => visibleText(html).includes(text)),
        ...bars.filter(width => html.includes(`style="width:${width}"`)),
    ], [], 'Legacy recipe detail shows invented content');
    const withTime = visibleText(render({ ...oldRecipe, cookTime: 20 }));
    assert.ok(withTime.includes('Cook time') && withTime.includes('20 min'), 'Legacy recipe detail should show the saved cook time');
});

test('U4 recipe card page displays original servings and keeps scaling controls on legacy and scalable cards', () => {
    const card = render(savedCard('MOCK-A'));
    const legacy = render(oldRecipe);
    for (const name of ['Increase servings', 'Decrease servings']) {
        assert.ok(card.includes(`aria-label="${name}"`), `Scalable card is missing ${name}`);
        assert.ok(legacy.includes(`aria-label="${name}"`), `Legacy recipe is missing ${name}`);
    }
    assert.ok(visibleText(card).includes('7 servings'), 'Imported servings should be visible as plain text');
});

test('U7 recipe card page uses the edited title and keeps the saved headnote', () => {
    const title = 'Edited test card title';
    const recipe = savedCard('MOCK-A');
    const pageText = visibleText(render({ ...recipe, title }));
    assert.ok(pageText.includes(title), 'Edited app title is missing');
    assert.ok(!pageText.includes(recipe.card.title), 'Original card title should not override the edited title');
    assert.ok(pageText.includes(recipe.card.headnote), 'Saved headnote is missing after the app title edit');
});

test('U8 recipe card page shows saved grams only beside the original ingredient and amount', () => {
    const recipe = savedCard('MOCK-A');
    const [starbeans, ...unchanged] = recipe.ingredients;
    const edits = [
        { ingredient: { ...starbeans, quantity: '2' }, text: '2 lb. fresh green starbeans' },
        { ingredient: { ...starbeans, unit: 'oz' }, text: '4 oz fresh green starbeans' },
        { ingredient: { ...starbeans, item: 'test beans' }, text: '4 lb. test beans' },
    ];

    for (const { ingredient, text } of edits) {
        const pageText = visibleText(render({ ...recipe, ingredients: [ingredient, ...unchanged] }));
        assert.ok(!pageText.includes('1,814'), `Stale grams shown after editing ${text}`);
        assert.ok(pageText.includes(text), `Edited ingredient is missing: ${text}`);
        assert.ok(pageText.includes('scant 1/2 cup (95 g) pearl barley'), 'Unchanged barley lost its saved grams');
    }

    const [barley, ...rest] = unchanged;
    const starbeansText = '4 lb. (1,814 g without shells) fresh green starbeans – shelled and rinsed before cooking';
    const barleyText = 'scant 1/2 cup (95 g) pearl barley – rinsed well in cold water';
    const inserted = { ...barley, item: 'test millet', quantity: '1', altQuantity: '777', note: '' };
    const oats = { group: 'Dry mix', item: 'test oats', quantity: '1', unit: 'cup', note: 'toast first', altQuantity: '40', altUnit: 'g' };
    const soakedOats = { ...oats, note: 'soak overnight', altQuantity: '55' };
    const topping = { ...oats, group: 'Topping', altQuantity: '65' };
    const duplicateOats = { ...oats, altQuantity: '75' };
    const withoutOptionalFields = { item: 'test oats', quantity: '1', unit: 'cup', altQuantity: '40', altUnit: 'g' };

    function ingredientRows(ingredients: typeof recipe.ingredients, saved = recipe.card.ingredients) {
        const html = render({ ...recipe, ingredients, card: { ...recipe.card, ingredients: saved } });
        return ingredientRowsHtml(html).map(visibleText);
    }

    const cases = [
        {
            name: '(a) removing starbeans',
            actual: ingredientRows(unchanged).slice(0, 1),
            expected: [barleyText],
        },
        {
            name: '(b) inserting a new line',
            actual: ingredientRows([starbeans, inserted, ...unchanged]).slice(0, 3),
            expected: [starbeansText, '1 cup test millet', barleyText],
        },
        {
            name: '(c) swapping starbeans and barley',
            actual: ingredientRows([barley, starbeans, ...rest]).slice(0, 2),
            expected: [barleyText, starbeansText],
        },
        {
            name: '(d) swapping lines with different notes',
            actual: ingredientRows([soakedOats, oats], [oats, soakedOats]),
            expected: ['1 cup (55 g) test oats – soak overnight', '1 cup (40 g) test oats – toast first'],
        },
        {
            name: '(e) swapping lines in different groups',
            actual: ingredientRows([topping, oats], [oats, topping]),
            expected: ['1 cup (65 g) test oats – toast first', '1 cup (40 g) test oats – toast first'],
        },
        {
            name: 'using each identical saved line once in order',
            actual: ingredientRows([oats, duplicateOats, oats], [oats, duplicateOats]),
            expected: ['1 cup (40 g) test oats – toast first', '1 cup (75 g) test oats – toast first', '1 cup test oats – toast first'],
        },
        {
            name: 'matching empty fields to missing fields',
            actual: ingredientRows([{ ...withoutOptionalFields, group: '', note: '' }], [withoutOptionalFields]),
            expected: ['1 cup (40 g) test oats'],
        },
    ];
    const mismatches = cases.filter(({ actual, expected }) => (
        actual.length !== expected.length || actual.some((line, index) => line !== expected[index])
    ));
    assert.deepEqual(mismatches, [], 'Saved grams must follow matching ingredient lines');
});

test('U9 card steps show their full text without ingredient tips and legacy steps keep tips', () => {
    const recipe = savedCard('MOCK-A');
    const ingredients = [
        { item: 'cold water', quantity: '1/2', unit: 'cup', altQuantity: '120', altUnit: 'g' },
        { item: 'cold water', quantity: '3', unit: 'Tbsp.', altQuantity: '45', altUnit: 'ml' },
    ];
    const instructions = [
        { step: 'Pour the cold water (3 Tbsp., 45 ml) in.' },
        { step: 'Heat to 180 C for 5 minutes.' },
    ];
    const twoWaterLines = { ...recipe, ingredients, instructions, card: { ...recipe.card, ingredients, instructions } };
    const tooltipNode = /\bgroup\/tooltip\b|\brole="tooltip"|\bpopover(?=[\s=>])/;
    const issues = [recipe, savedCard('MOCK-C'), twoWaterLines].flatMap(imported => {
        const steps = numberedSteps(render(imported));
        assert.equal(steps.length, imported.card.instructions.length, imported.card.id + ' step count');
        return steps.flatMap(({ heading, body }, index) => {
            const text = renderedText(body);
            const tooltip = tooltipNode.test(body);
            return tooltip || text !== imported.card.instructions[index].step
                ? [{ card: imported.card.id, heading, tooltip, text }] : [];
        });
    });
    assert.deepEqual(issues, [], 'Card steps must contain exact text and no tooltip nodes');

    const [waterStep, heatingStep] = numberedSteps(render(twoWaterLines));
    assert.doesNotMatch(renderedText(waterStep.body), /1\/2 cup|120 g/);
    // Color is never the only sign: a temperature and a time also have an icon.
    assert.match(heatingStep.body, /\bfont-bold text-orange-700\b[^>]*><span\b[^>]*><svg\b.*?<\/svg>180 C<\/span>/);
    assert.match(heatingStep.body, /\bfont-bold text-amber-700\b[^>]*><span\b[^>]*><svg\b.*?<\/svg>5 minutes<\/span>/);

    const [legacyStep] = numberedSteps(render({ ...oldRecipe, ingredients: ingredients.slice(0, 1), instructions }));
    assert.match(legacyStep.body, /group\/tooltip[^"]*">cold water<span\b[^>]*>1\/2 cup cold water<\/span>/,
        'A legacy step must keep its ingredient tip');
});

test('U10 card detail displays meal type independently of tags and description', () => {
    const dinner = savedCard('MOCK-A');
    const tags = ['meal prep'];
    const withDifferentTags = { ...dinner, tags, card: { ...dinner.card, tags } };
    const smoothie = savedCard('MOCK-C');
    assert.deepEqual({
        dinner: mealTypeValues(render(withDifferentTags)).map(type => type.toLowerCase()),
        smoothie: mealTypeValues(render(smoothie)),
        edited: mealTypeValues(render({ ...withDifferentTags, mealType: 'lunch' })),
    }, {
        dinner: ['dinner'],
        smoothie: ['smoothie'],
        edited: ['lunch'],
    }, 'Card detail must show each meal type in its own element');
});

function descriptionRows(html: string) {
    return new Map(Array.from(html.matchAll(/<dt\b[^>]*>(.*?)<\/dt>\s*<dd\b[^>]*>(.*?)<\/dd>/gs),
        ([, label, value]) => [visibleText(label), visibleText(value)]));
}

test('U11 recipe card ingredient twins keep their own alternate amounts after deletion', () => {
    const recipe = savedCard('MOCK-A');
    const first = { group: 'Dry mix', item: 'test oats', quantity: '1', unit: 'cup', note: 'toast first', altQuantity: '40', altUnit: 'g' };
    const second = { ...first, altQuantity: '75' };
    const third = { ...second, altUnit: 'ml' };
    const card = { ...recipe.card, ingredients: [first, second, third] };

    const remainingLabel = (ingredient: typeof first) => {
        const html = render({ ...recipe, card, ingredients: [ingredient] });
        return ingredientRowsHtml(html).map(visibleText);
    };

    assert.deepEqual(remainingLabel(second), ['1 cup (75 g) test oats – toast first']);
    assert.deepEqual(remainingLabel(third), ['1 cup (75 ml) test oats – toast first']);
});

test('U12 recipe card detail shows edited servings, cook time and tags alongside card values', () => {
    const recipe = savedCard('MOCK-A');
    const servingsNote = 'Changed in the app. The card says 7 servings.';
    const cookNote = "Cook time changed in the app. The card says 55 min; the other times are the card's.";
    const detailText = (html: string) => visibleText(html).replaceAll('&#x27;', "'");
    const original = detailText(render(recipe));
    assert.ok(!original.includes(servingsNote));
    assert.ok(!original.includes(cookNote));

    const edited = render({ ...recipe, servings: 5, cookTime: 12, tags: ['quick'] });
    const text = detailText(edited);
    const tags = edited.match(/<ul\b[^>]*aria-label="Recipe tags"[^>]*>(.*?)<\/ul>/s)?.[1] ?? '';
    assert.deepEqual({
        servings: /<span\b[^>]*>5 servings<\/span>/.test(edited),
        servingsNote: text.includes(servingsNote),
        cook: descriptionRows(edited).get('Cook'),
        cookNote: text.includes(cookNote),
        tags: Array.from(tags.matchAll(/<li\b[^>]*>(.*?)<\/li>/gs), ([, tag]) => visibleText(tag)),
    }, {
        servings: true, servingsNote: true, cook: '12 min', cookNote: true, tags: ['quick'],
    });

    const missingCook = { ...recipe.card.times, cookMinutes: undefined };
    for (const times of [undefined, missingCook]) {
        const html = render({ ...recipe, cookTime: 12, card: { ...recipe.card, times } });
        assert.equal(descriptionRows(html).get('Cook'), '12 min');
        assert.doesNotMatch(visibleText(html), /NaN|Cook time changed in the app\./);
    }
});

test('U13 recipe card nutrition drops the card lower bound after a protein edit', () => {
    const recipe = savedCard('MOCK-C');
    const original = render(recipe);
    assert.equal(descriptionRows(original).get('Protein'), 'at least 6 g');
    assert.equal((visibleText(original).match(/at least 6 g/g) ?? []).length, 1);

    const edited = render({ ...recipe, protein: 20 });
    assert.equal(descriptionRows(edited).get('Protein'), '20 g');
});

test('U14 recipe card numbers are shown next to their labels on all three unedited cards', () => {
    const durations = [
        ['prepMinutes', 'Prep'], ['cookMinutes', 'Cook'], ['restMinutes', 'Rest'],
        ['totalMinutes', 'Total'], ['activeMinutes', 'Active'], ['firstServingMinutes', 'First serving'],
    ] as const;
    const nutrients = [
        ['calories', 'Calories', 'kcal'], ['protein', 'Protein', 'g'], ['carbs', 'Carbs', 'g'],
        ['fat', 'Fat', 'g'], ['fiber', 'Fiber', 'g'], ['sugars', 'Sugars', 'g'],
        ['saturatedFat', 'Saturated fat', 'g'], ['sodium', 'Sodium', 'mg'],
    ] as const;

    for (const id of fixtureIds) {
        const recipe = savedCard(id);
        const html = render(recipe);
        const rows = descriptionRows(html);
        const card = recipe.card;
        assert.ok(html.includes('>' + card.servings + ' servings</span>'), id + ' servings');
        for (const [field, label] of durations) {
            const minutes = card.times[field];
            const expected = minutes === undefined ? undefined : minutes + ' min';
            assert.equal(rows.get(label), field === 'cookMinutes' && minutes === 0 ? 'No cooking' : expected, id + ' ' + label);
        }
        for (const [field, label, unit] of nutrients) {
            const value = card.nutritionPerServing[field];
            const lowerBound = card.nutritionPerServing.atLeast?.includes(field) ? 'at least ' : '';
            assert.equal(rows.get(label), value == null ? 'not known yet' : lowerBound + value + ' ' + unit, id + ' ' + label);
        }
    }
});

test('U15 recipe card nutrition explains edited amounts before the original notes', () => {
    const recipe = savedCard('MOCK-C');
    const originalNotes = [recipe.card.nutritionPerServing.sureness, recipe.card.notes?.nutrition];
    const paragraphs = (html: string) => {
        const belowRows = html.match(/data-testid="recipe-card-nutrition"[^>]*>.*?<\/dl>(.*?)<\/section>/s)?.[1] ?? '';
        return Array.from(belowRows.matchAll(/<p\b[^>]*>(.*?)<\/p>/gs),
            ([, line]) => renderedText(line).replaceAll('&#x27;', "'"));
    };
    const expected = "Changed in the app: Protein. The card says at least 6 g. The notes below are about the card's numbers.";

    const edited = { ...recipe, protein: 20 };
    const html = render(edited);
    assert.equal(descriptionRows(html).get('Protein'), '20 g');
    assert.deepEqual(paragraphs(html), [expected, ...originalNotes],
        'edited protein puts a card-value note before the unchanged card notes');

    const [multiple, ...multipleNotes] = paragraphs(render({ ...edited, calories: 300 }));
    assert.match(multiple, /^Changed in the app: Calories, Protein\./);
    assert.match(multiple, /185 kcal/);
    assert.match(multiple, /at least 6 g/);
    assert.deepEqual(multipleNotes, originalNotes);

    const [carbsAndFat] = paragraphs(render({ ...recipe, carbs: 30, fat: 8 }));
    assert.match(carbsAndFat, /^Changed in the app: Carbs, Fat\./);
    assert.match(carbsAndFat, /28 g/);
    assert.match(carbsAndFat, /5 g/);

    for (const protein of [null, undefined]) {
        const card = {
            ...recipe.card,
            nutritionPerServing: { ...recipe.card.nutritionPerServing, protein },
        } as unknown as Recipe['card'];
        assert.deepEqual(paragraphs(render({ ...edited, card })), [
            expected.replace('at least 6 g', 'not known yet'), ...originalNotes,
        ]);
    }

    const withoutNutrition = { ...recipe.card, nutritionPerServing: undefined };
    assert.deepEqual(paragraphs(render({ ...edited, card: withoutNutrition })), [recipe.card.notes?.nutrition]);
    for (const id of fixtureIds) {
        const card = savedCard(id).card;
        assert.deepEqual(paragraphs(render(savedCard(id))), [card.nutritionPerServing.sureness, card.notes?.nutrition], id);
    }
});
