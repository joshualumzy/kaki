import type { Page } from 'playwright';
import {
  createMeeting,
  enterOwnRoom,
  launch,
  Run,
  speakLine,
  signedInPerson,
  stamp,
  withJourneyLock,
  closeBrowser,
} from './lib';

async function step(run: Run, page: Page, where: string, action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    const shot = await run.shot(page, `failed-${where.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`).catch(() => '');
    run.finding('ERROR', where, `step threw: ${error instanceof Error ? error.message : String(error)}`, shot);
  }
}

async function bodyText(page: Page): Promise<string> {
  return (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ');
}

const JOURNEY = 'g';
const SAMPLE_ID = 'sample-nanyang-kopi';

async function main(): Promise<void> {
  const run = new Run(JOURNEY);
  const browser = await launch();
  const suffix = stamp();
  try {
    const owner = await signedInPerson(browser, run, { name: `Notes Owner ${suffix}`, email: `owner-g-${suffix}@clickthrough.test` });
    const page = owner.page;
    let link = '';
    await step(run, page, 'meeting and lines', async () => {
      link = await createMeeting(page, `Minutes ${suffix}`, { workspaceId: SAMPLE_ID });
      await enterOwnRoom(page, link);
      await page.getByRole('button', { name: 'Leave', exact: true }).waitFor({ timeout: 60_000 });
      await speakLine(page, `We agreed to move the launch to Friday (${suffix}).`);
      await speakLine(page, 'I will send the supplier the updated order by Friday.');
      await page.getByText('updated order by Friday').first().waitFor({ state: 'attached', timeout: 20_000 });
      run.pass(`Owner is in a real meeting and spoke two lines (${await run.shot(page, 'spoken')}).`);
    });
    if (link === '') return;

    await step(run, page, 'end the meeting', async () => {
      await page.getByRole('button', { name: 'End for everyone' }).click();
      await page.getByRole('button', { name: 'End the meeting' }).click();
      await page.getByText(/meeting has ended|Meeting ended/i).first().waitFor({ timeout: 30_000 });
      run.pass(`Owner ended the meeting (${await run.shot(page, 'ended')}).`);
    });

    let minutesOnHistory = false;
    await step(run, page, 'minutes on the history page', async () => {
      // The ended room's panel points at the meeting's history page, where the minutes are read and
      // (in a workspace that allows it) published.
      const link = page.getByRole('link', { name: 'See the meeting minutes' });
      const linkShown = await link.waitFor({ timeout: 90_000 }).then(() => true).catch(() => false);
      const endedShot = await run.shot(page, 'after-end');
      if (!linkShown) {
        run.finding('DEAD-END', '/m/:id/room after End', `the ended screen has no "See the meeting minutes" link: "${(await bodyText(page)).slice(0, 300)}"`, endedShot);
        return;
      }
      await link.click();
      await page.waitForURL(/\/workspaces\/[^/]+\/meetings\/[^/]+/, { timeout: 20_000 });
      await page.getByRole('heading', { name: `Minutes ${suffix}` }).waitFor({ timeout: 30_000 });
      minutesOnHistory = true;
      const end = Date.now() + 90_000;
      let body = '';
      while (Date.now() < end) {
        body = await page.locator('main').innerText().catch(() => '');
        if (/updated order by Friday/.test(body)) break;
        await page.waitForTimeout(2_000);
      }
      const shot = await run.shot(page, 'minutes-history');
      if (/updated order by Friday/.test(body)) {
        run.pass(`The ended meeting's minutes are on its history page (${shot}).`);
      } else {
        run.finding('ERROR', 'meeting history minutes', `the minutes page never showed the spoken line: "${body.replace(/\s+/g, ' ').slice(0, 240)}"`, shot);
      }
    });

    await step(run, page, 'publish the minutes', async () => {
      if (!minutesOnHistory) return;
      const approve = page.getByRole('button', { name: /Approve & publish|Retry publishing/ }).first();
      const shown = await approve.waitFor({ timeout: 30_000 }).then(() => true).catch(() => false);
      if (!shown) {
        // The sample workspace is read-only on purpose, so its history page offers no publish button
        // even though its wiki is connected. Say so in the report rather than report a dead end.
        run.note(
          'The sample workspace is read-only, so its history page offers no "Approve & publish"; the minutes were read but publishing could not be exercised.',
        );
        return;
      }
      await approve.click();
      const end = Date.now() + 45_000;
      let answer = '';
      while (Date.now() < end) {
        const text = await bodyText(page);
        const m = /[^.]*(?:Published to the team wiki|Publishing the minutes|Could not publish|No wiki is connected|draft-only|nothing was sent|not sent)[^.]*/i.exec(text);
        if (m !== null) { answer = m[0].trim(); break; }
        await page.waitForTimeout(2_000);
      }
      const after = await run.shot(page, 'after-approve');
      if (answer === '') run.finding('DEAD-END', 'minutes approve', 'after Approve & publish nothing says published or failed', after);
      else run.pass(`Approving answered: "${answer.slice(0, 160)}" (${after}).`);
    });
  } finally {
    run.save();
    await closeBrowser(browser);
  }
}

void withJourneyLock(JOURNEY, main).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
