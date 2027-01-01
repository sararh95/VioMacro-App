import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test as base, type Page } from '@playwright/test';
import { deleteApp, initializeApp } from 'firebase/app';
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from 'firebase/auth';
import { connectFirestoreEmulator, doc, getDocFromServer, initializeFirestore, setDoc, type Firestore } from 'firebase/firestore';
import { readEmulatorConfig } from '../../scripts/emulator-config.mjs';
import { assertNoUnexpectedAiCalls, installAiCallableGuard } from './helpers/mock-ai';

// The name starts with "safari" so that this file runs in Chrome and also on Safari's engine: each draws and turns photos itself.
const fixturePath = (id: string) => 'tests/fixtures/recipe-cards/' + id + '.card.json';

const test = base.extend<{ account: { db: Firestore; uid: string } }>({
  account: async ({ page }, provideAccount) => {
    const config = readEmulatorConfig();
    const label = 'recipe-photo-size-' + randomUUID();
    const app = initializeApp(config.firebase, label);
    try {
      const auth = getAuth(app);
      connectAuthEmulator(auth, 'http://' + config.host + ':' + config.ports.auth, { disableWarnings: true });
      const db = initializeFirestore(app, {});
      connectFirestoreEmulator(db, config.host, config.ports.firestore);
      const email = label + '@example.com';
      const password = '123456';
      const { user } = await createUserWithEmailAndPassword(auth, email, password);
      await setDoc(doc(db, 'users', user.uid), {
        settings: {
          onboardingCompleted: true, measurementUnit: 'imperial', dailyCalorieTarget: 2400,
          macroSplit: { protein: 30, carbs: 40, fat: 30 }, dietaryTags: [], allergies: [], phase: 'maintenance',
        },
      });
      await installAiCallableGuard(page);
      await page.goto('/auth');
      await page.getByPlaceholder('name@example.com').fill(email);
      await page.locator('input[type="password"]').fill(password);
      await page.getByRole('button', { name: /^Log In$/ }).last().click();
      await expect(page.getByRole('heading', { name: 'Hydration', exact: true })).toBeVisible();
      await page.goto('/recipes');
      await expect(page.getByRole('button', { name: 'Import recipe files', exact: true })).toBeVisible();
      await provideAccount({ db, uid: user.uid });
      assertNoUnexpectedAiCalls(page);
    } finally {
      await deleteApp(app);
    }
  },
});

type Picture = { width: number; height: number; type: 'image/jpeg' | 'image/png'; clearCorner?: boolean };

/** A made-up picture: red on the left, blue on the right, with grain as in a real photo. */
async function picture(page: Page, options: Picture): Promise<Buffer> {
  const base64 = await page.evaluate(({ width, height, type, clearCorner }) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#d02020';
    context.fillRect(0, 0, width / 2, height);
    context.fillStyle = '#2020d0';
    context.fillRect(width / 2, 0, width / 2, height);
    const grain = context.getImageData(0, 0, width, height);
    for (let i = 0, seed = 7; i < grain.data.length; i += 1) {
      seed = (seed * 48271) % 2147483647;
      if (i % 4 !== 3) grain.data[i] += seed % 48;
    }
    context.putImageData(grain, 0, 0);
    if (clearCorner) context.clearRect(0, 0, 40, 40);
    return canvas.toDataURL(type, 0.95).split(',')[1];
  }, options);
  return Buffer.from(base64, 'base64');
}

/** Adds the phone camera's note "turn this picture a quarter to the right" to a JPEG. */
function turnedByCamera(jpeg: Buffer): Buffer {
  const note = Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000600000000000000', 'hex');
  return Buffer.concat([jpeg.subarray(0, 2), note, jpeg.subarray(2)]);
}

async function stored(page: Page, url: string) {
  const response = await fetch(url);
  expect(response.status).toBe(200);
  const bytes = Buffer.from(await response.arrayBuffer());
  const type = response.headers.get('content-type') ?? '';
  const seen = await page.evaluate(async source => {
    const image = new Image();
    image.src = source;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    const main = (x: number, y: number) => {
      const [red, , blue] = context.getImageData(Math.round(x * canvas.width), Math.round(y * canvas.height), 1, 1).data;
      return red > blue ? 'red' : 'blue';
    };
    return { width: canvas.width, height: canvas.height, left: main(0.1, 0.5), right: main(0.9, 0.5), top: main(0.5, 0.1), bottom: main(0.5, 0.9) };
  }, `data:${type};base64,${bytes.toString('base64')}`);
  return { bytes, type, name: decodeURIComponent(new URL(url).pathname).split('/').pop()!, ...seen };
}

test('imported card photos are stored at 1200 pixels at most, upright, and small ones stay as they are', async ({ page, account }) => {
  const camera = turnedByCamera(await picture(page, { width: 1600, height: 1000, type: 'image/jpeg' }));
  const drawn = await picture(page, { width: 1536, height: 1024, type: 'image/png' });
  const small = await picture(page, { width: 600, height: 400, type: 'image/jpeg' });

  await page.getByRole('button', { name: 'Import recipe files', exact: true }).click();
  const panel = page.getByRole('dialog', { name: 'Import recipe files', exact: true });
  const files = ['MOCK-A', 'MOCK-B', 'MOCK-C'].map(id => ({
    name: `${id}.card.json`, mimeType: 'application/json', buffer: readFileSync(fixturePath(id)),
  }));
  await panel.getByLabel('Choose recipe files', { exact: true }).setInputFiles([
    ...files,
    { name: 'MOCK-A.jpg', mimeType: 'image/jpeg', buffer: camera },
    { name: 'MOCK-B.png', mimeType: 'image/png', buffer: drawn },
    { name: 'MOCK-C.jpeg', mimeType: 'image/jpeg', buffer: small },
  ]);
  await panel.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(panel.getByText('3 of 3 match their cards', { exact: true })).toBeVisible();
  const photo = async (id: string) => stored(page, (await getDocFromServer(doc(account.db, 'users', account.uid, 'recipes', 'card-' + id))).data()!.imageUrl);

  const fromCamera = await photo('MOCK-A');
  expect(fromCamera).toMatchObject({ type: 'image/jpeg', width: 750, height: 1200, top: 'red', bottom: 'blue' });
  expect(fromCamera.name).toMatch(/^card-MOCK-A-[0-9a-f-]{36}\.jpg$/);
  expect(fromCamera.bytes.length).toBeLessThan(camera.length);

  const fromDrawing = await photo('MOCK-B');
  expect(fromDrawing).toMatchObject({ type: 'image/jpeg', width: 1200, height: 800, left: 'red', right: 'blue' });
  expect(fromDrawing.name).toMatch(/^card-MOCK-B-[0-9a-f-]{36}\.jpg$/);

  const untouched = await photo('MOCK-C');
  expect(untouched.name).toMatch(/^card-MOCK-C-[0-9a-f-]{36}\.jpeg$/);
  expect(untouched.bytes.equals(small)).toBe(true);
});

test('a photo from the recipe form is stored at 1200 pixels at most, and a see-through picture stays as it is', async ({ page, account }) => {
  expect(account.uid).toBeTruthy();
  const large = await picture(page, { width: 2400, height: 1600, type: 'image/jpeg' });
  const seeThrough = await picture(page, { width: 1400, height: 1400, type: 'image/png', clearCorner: true });

  await page.getByRole('button', { name: 'New Recipe', exact: true }).click();
  const link = page.getByLabel('Recipe Image', { exact: true });
  const upload = async (name: string, mimeType: string, buffer: Buffer) => {
    await link.fill('');
    await page.locator('form input[type="file"][accept="image/*"]').setInputFiles({ name, mimeType, buffer });
    await expect(link).toHaveValue(/^http/);
    return stored(page, await link.inputValue());
  };

  const shrunk = await upload('my soup.photo.jpeg', 'image/jpeg', large);
  expect(shrunk).toMatchObject({ type: 'image/jpeg', width: 1200, height: 800, left: 'red', right: 'blue' });
  expect(shrunk.name).toMatch(/\.jpg$/);
  expect(shrunk.bytes.length).toBeLessThan(large.length);

  const kept = await upload('logo.png', 'image/png', seeThrough);
  expect(kept.type).toBe('image/png');
  expect(kept.bytes.equals(seeThrough)).toBe(true);

  // The name says JPG, but the picture is a see-through PNG.
  const misnamed = await upload('logo.jpg', 'image/jpeg', seeThrough);
  expect(misnamed.bytes.equals(seeThrough)).toBe(true);
});
