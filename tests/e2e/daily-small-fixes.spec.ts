import { randomUUID } from 'node:crypto';
import { expect, test as base, type Page } from '@playwright/test';
import { deleteApp, initializeApp } from 'firebase/app';
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from 'firebase/auth';
import { connectFirestoreEmulator, doc, getDocFromServer, initializeFirestore, setDoc, Timestamp, type Firestore } from 'firebase/firestore';
import { readEmulatorConfig } from '../../scripts/emulator-config.mjs';

const password = '123456';
const dayKey = (daysAgo: number) => {
  const day = new Date();
  day.setDate(day.getDate() - daysAgo);
  return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
};

const test = base.extend<{ account: { db: Firestore; uid: string; email: string } }>({
  account: async ({ page }, provideAccount) => {
    expect(page).toBeTruthy();
    const config = readEmulatorConfig();
    const label = 'daily-small-' + randomUUID();
    const app = initializeApp(config.firebase, label);
    try {
      const auth = getAuth(app);
      connectAuthEmulator(auth, 'http://' + config.host + ':' + config.ports.auth, { disableWarnings: true });
      const db = initializeFirestore(app, {});
      connectFirestoreEmulator(db, config.host, config.ports.firestore);
      const email = label + '@example.com';
      const { user } = await createUserWithEmailAndPassword(auth, email, password);
      await setDoc(doc(db, 'users', user.uid), {
        settings: {
          onboardingCompleted: true, measurementUnit: 'metric', dailyCalorieTarget: 2400, currentWeight: 80,
          macroSplit: { protein: 30, carbs: 40, fat: 30 }, dietaryTags: [], allergies: [], phase: 'maintenance',
        },
      });
      await provideAccount({ db, uid: user.uid, email });
    } finally {
      await deleteApp(app);
    }
  },
});

async function signIn(page: Page, email: string, withEnter = false) {
  await page.goto('/auth');
  await page.getByPlaceholder('name@example.com').fill(email);
  await page.locator('input[type="password"]').fill(password);
  if (withEnter) await page.locator('input[type="password"]').press('Enter');
  else await page.getByRole('button', { name: /^Log In$/ }).last().click();
  await expect(page.getByRole('heading', { name: 'Hydration', exact: true })).toBeVisible();
}

test('Enter in the password field signs in', async ({ page, account }) => {
  await signIn(page, account.email, true);
  await expect(page).toHaveURL(/\/$/);
});

test('the Dashboard draws the weight line and the day bars when some days have no weigh-in', async ({ page, account }) => {
  const log = (daysAgo: number, data: Record<string, number>) => setDoc(
    doc(account.db, 'users', account.uid, 'weightHistory', dayKey(daysAgo)),
    { date: dayKey(daysAgo), timestamp: Timestamp.now(), ...data },
  );
  await log(5, { weight: 82 });
  await log(4, { waterMl: 2500, sleepHours: 9 });
  await log(3, { weight: 81 });
  await log(1, { waterMl: 1250 });
  // The sleep card shows its bars only when today has a sleep value.
  await log(0, { sleepHours: 4.5 });
  await signIn(page, account.email);

  const card = page.getByRole('heading', { name: 'Weight History', exact: true }).locator('xpath=ancestor::div[contains(@class,"bg-surface-dark")][1]');
  await card.scrollIntoViewIfNeeded();
  // "L" or "C" is a drawn piece between two weigh-ins. Single points give only "M" and "Z".
  await expect(card.locator('path.recharts-area-curve')).toHaveAttribute('d', /[LC]/);
  await expect(card).toContainText('81 kg');
  await expect(card).toContainText('-1.0 kg');

  const heights = (heading: string) => page.getByRole('heading', { name: heading, exact: true })
    .locator('xpath=ancestor::div[contains(@class,"rounded-xl")][1]').locator('.group\\/bar > div:first-child > div')
    .evaluateAll(bars => bars.map(bar => Math.round(bar.getBoundingClientRect().height)));
  // A bar is 32 px high. It grows to its height, so wait for the end. 2,500 ml and 9 hours are full bars.
  await expect.poll(() => heights('Hydration')).toEqual([0, 0, 32, 0, 0, 16, 0]);
  await expect.poll(() => heights('Sleep')).toEqual([0, 0, 32, 0, 0, 0, 16]);
});

for (const [from, to] of [[81, 81.1], [81, 82], [444, 444.4]]) {
  test('the weight scale shows each number once and whole, from ' + from + ' to ' + to, async ({ page, account }) => {
    for (const [daysAgo, weight] of [[4, from], [1, to]]) {
      await setDoc(doc(account.db, 'users', account.uid, 'weightHistory', dayKey(daysAgo)), { date: dayKey(daysAgo), timestamp: Timestamp.now(), weight });
    }
    await signIn(page, account.email);
    const chart = page.locator('.recharts-wrapper').filter({ has: page.locator('path.recharts-area-curve') });
    await chart.scrollIntoViewIfNeeded();
    const numbers = chart.locator('.recharts-yAxis-tick-labels .recharts-cartesian-axis-tick-value');
    await expect.poll(() => numbers.count()).toBeGreaterThan(2);
    const scale = await numbers.allTextContents();
    expect(new Set(scale).size, 'scale ' + scale.join(' ')).toBe(scale.length);
    const edge = (await chart.boundingBox())!.x;
    const starts = await numbers.evaluateAll(all => all.map(one => one.getBoundingClientRect().x));
    expect(Math.min(...starts), 'the numbers start inside the chart').toBeGreaterThanOrEqual(edge);
  });
}

test('signing out asks first while a change is not saved yet', async ({ page, context, account }) => {
  await signIn(page, account.email);
  await context.setOffline(true);
  await page.getByRole('button', { name: '+250ml', exact: true }).click();
  await expect(page.getByText(/^Not saved yet/)).toBeVisible();

  const questions: string[] = [];
  page.once('dialog', dialog => { questions.push(dialog.message()); void dialog.dismiss(); });
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect.poll(() => questions).toEqual(['Some changes are not saved yet. If you sign out now, they can be lost. Sign out anyway?']);
  await expect(page.getByRole('heading', { name: 'Hydration', exact: true })).toBeVisible();

  await context.setOffline(false);
  await expect.poll(async () => (await getDocFromServer(doc(account.db, 'users', account.uid, 'weightHistory', dayKey(0)))).data()?.waterMl, { timeout: 30_000 }).toBeGreaterThan(0);
  await expect(page.getByText(/^Not saved yet/)).toBeHidden();

  page.on('dialog', dialog => { questions.push(dialog.message()); void dialog.accept(); });
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page).toHaveURL(/\/auth$/);
  expect(questions).toHaveLength(1);
});
