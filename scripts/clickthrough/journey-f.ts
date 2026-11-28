import type { Locator, Page } from 'playwright';
import {
  createMeeting,
  enterOwnRoom,
  guestPerson,
  inviteLink,
  joinAsGuest,
  launch,
  Run,
  speakLine,
  signedInPerson,
  stamp,
  withJourneyLock,
  closeBrowser,
} from './lib';

const JOURNEY = 'f';
const SAMPLE_ID = 'sample-nanyang-kopi';

async function step(run: Run, page: Page, where: string, action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    const shot = await run.shot(page, `failed-${where.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`).catch(() => '');
    run.finding('ERROR', where, `step threw: ${error instanceof Error ? error.message : String(error)}`, shot);
  }
}

const MISSED = 'What did I miss?';
const RECORDS = 'What do our workspace records say about the supplier delivery window?';

/** The seat's private Wingman panel; its root class is unique, unlike the "Wingman" aria labels. */
function wingman(page: Page): Locator {
  return page.locator('.kd-wingman');
}

/** The answer card for one question: the server names the asker and time on its trigger line. */
function answerNote(page: Page, question: string): Locator {
  return wingman(page)
    .locator('.kd-wingman-note[data-kind="answer"]')
    .filter({ hasText: question })
    .first();
}

async function ask(page: Page, question: string): Promise<void> {
  const panel = wingman(page);
  const box = panel.getByLabel('Ask Kaki about this meeting');
  await box.fill(question);
  await panel.getByRole('button', { name: 'Ask', exact: true }).click();
  const note = answerNote(page, question);
  await note.waitFor({ timeout: 90_000 }).catch(async (error) => {
    const text = (await panel.innerText().catch(() => '')).replace(/\s+/g, ' ');
    throw new Error(`${error instanceof Error ? error.message : String(error)}; panel said: ${text.slice(0, 400)}`);
  });
  // A long answer is clamped behind More, which also hides its facts and source line.
  const more = note.getByRole('button', { name: 'More', exact: true });
  if (await more.isVisible().catch(() => false)) await more.click();
}

async function noteText(page: Page, question: string): Promise<string> {
  return (await answerNote(page, question).innerText()).replace(/\s+/g, ' ');
}

async function main(): Promise<void> {
  const run = new Run(JOURNEY);
  const browser = await launch();
  const suffix = stamp();
  const ownerName = `Wingman Owner ${suffix}`;
  const guestName = `Wingman Guest ${suffix}`;

  try {
    const owner = await signedInPerson(browser, run, {
      name: ownerName,
      email: `owner6-${suffix}@clickthrough.test`,
    });
    const page = owner.page;

    let link = '';
    await step(run, page, 'meeting in the sample workspace', async () => {
      link = await createMeeting(page, `Wingman clickthrough ${suffix}`, { workspaceId: SAMPLE_ID });
      await enterOwnRoom(page, link);
      await page.getByRole('button', { name: 'Leave', exact: true }).waitFor({ timeout: 60_000 });
      const shot = await run.shot(page, 'owner-room');
      run.pass(`Owner is in a started real meeting in the sample workspace (${shot}).`);
    });
    if (link === '') return;

    await step(run, page, 'speak meeting facts', async () => {
      await speakLine(page, `We agreed to move the launch to Friday (${suffix}).`);
      await speakLine(page, 'The supplier delivery window is three working days, per our supplier SOP.');
      await page.getByText(`We agreed to move the launch to Friday (${suffix}).`).first().waitFor({ state: 'attached', timeout: 20_000 });
      const shot = await run.shot(page, 'meeting-facts-spoken');
      run.pass(`Owner spoke the facts the Wingman must ground its answer in (${shot}).`);
    });

    await step(run, page, 'owner asks what they missed', async () => {
      await ask(page, MISSED);
      const text = await noteText(page, MISSED);
      const sources = await answerNote(page, MISSED).locator('.kd-wingman-sources').innerText().catch(() => '');
      const shot = await run.shot(page, 'owner-wingman-answer');
      if (sources.trim() === '') {
        run.finding(
          'ERROR',
          '/m/:id/room Wingman (owner)',
          `the owner's answer has no sources: "${text.slice(0, 220)}"`,
          shot,
        );
      } else {
        run.pass(`Owner's "what did I miss?" answer came with sources: "${text.slice(0, 160)}" (${shot}).`);
      }
    });

    await step(run, page, 'owner asks about workspace records', async () => {
      await ask(page, RECORDS);
      const text = await noteText(page, RECORDS);
      const shot = await run.shot(page, 'owner-wingman-records');
      if (/couldn't read this meeting/i.test(text)) {
        run.finding('ERROR', '/m/:id/room Wingman (owner)', `the workspace question failed: "${text.slice(0, 220)}"`, shot);
      } else {
        run.pass(`Owner's workspace-record question got an answer instead of hanging on "reading": "${text.slice(0, 160)}" (${shot}).`);
      }
    });

    const invite = await inviteLink(page);
    await page.getByRole('button', { name: 'Invite', exact: true }).click();
    const guest = await guestPerson(browser, run);
    await step(run, guest.page, 'guest joins', async () => {
      await joinAsGuest(guest.page, invite, guestName);
      const shot = await run.shot(guest.page, 'guest-room');
      run.pass(`Guest is in the same real meeting under their own name (${shot}).`);
    });

    await step(run, guest.page, 'guest asks what they missed', async () => {
      await ask(guest.page, MISSED);
      const text = await noteText(guest.page, MISSED);
      const sources = await answerNote(guest.page, MISSED).locator('.kd-wingman-sources').innerText().catch(() => '');
      const shot = await run.shot(guest.page, 'guest-wingman-answer');
      const combined = `${text} ${sources}`;
      const leaked = /wiki|gitea|mattermost|mailpit|calendar/i.test(combined);
      const facts = await wingman(guest.page).locator('.kd-wingman-facts').count();
      if (leaked || facts > 0) {
        run.finding(
          'ERROR',
          '/m/:id/room Wingman (guest)',
          `a guest was shown workspace records: facts=${facts} "${combined.slice(0, 240)}"`,
          shot,
        );
      } else {
        run.pass(`Guest's answer is meeting-only with no workspace records: "${text.slice(0, 160)}" (${shot}).`);
      }
    });

    await step(run, guest.page, 'guest asks about workspace records', async () => {
      await ask(guest.page, RECORDS);
      const text = await noteText(guest.page, RECORDS);
      const sources = await answerNote(guest.page, RECORDS).locator('.kd-wingman-sources').innerText().catch(() => '');
      const shot = await run.shot(guest.page, 'guest-wingman-records');
      if (/wiki|gitea|mattermost|mailpit|calendar/i.test(`${text} ${sources}`)) {
        run.finding('ERROR', '/m/:id/room Wingman (guest)', `a guest's workspace question leaked a record source: "${text.slice(0, 240)}"`, shot);
      } else {
        run.pass(`Guest's workspace question stayed meeting-only (${shot}).`);
      }
    });
    await guest.context.close();
  } finally {
    run.save();
    await closeBrowser(browser);
  }
}

void withJourneyLock(JOURNEY, main).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
