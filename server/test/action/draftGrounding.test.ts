import { describe, expect, it } from 'vitest';
import {
  clockTimes,
  draftSourceText,
  groundableValues,
  unsupportedDraftDetails,
  unsupportedGroundedValues,
} from '../../src/action/draftGrounding';

describe('draft grounding', () => {
  it('allows a detail recorded in meeting memory and rejects an absent detail', () => {
    const task = { title: 'Send the plan', context: 'Tell the team the decision.' };
    const draft = 'The supplier will arrive at 9 AM.';
    expect(unsupportedDraftDetails(draft, draftSourceText(task, [], [
      { kind: 'invented', item: 'Prep', text: 'The supplier can arrive at 9 AM.' },
    ]))).toEqual([]);
    expect(unsupportedDraftDetails(draft, draftSourceText(task))).toContain('"9 AM" is not in the task context');
  });
  it('reads explicit times and infers the AM/PM shared by a range', () => {
    expect(clockTimes('The booth rule runs from 8 to 10:30 AM.')).toEqual([
      { hour: 10, minute: 30, meridiem: 'am' },
      { hour: 8, minute: 0, meridiem: 'am' },
    ]);
  });

  it('accepts a draft time that the task states, including the shared AM/PM of a range', () => {
    expect(
      unsupportedDraftDetails(
        'The booth rule runs from 8 AM to 10:30 AM every morning.',
        'The booth rule runs from 8 to 10:30 AM every morning.',
      ),
    ).toEqual([]);
  });

  it('rejects an invented AM/PM when the task gives no meridiem', () => {
    expect(
      unsupportedDraftDetails(
        'The booth rule runs from 8 PM to 10:30 PM every morning.',
        'The booth rule runs from 8 to 10:30 every morning.',
      ),
    ).toEqual([
      '"8 PM" is not in the task context',
      '"10:30 PM" is not in the task context',
    ]);
  });

  it('rejects a time that is not in the task at all', () => {
    expect(unsupportedDraftDetails('The review starts at 9 AM.', 'Book the review room.')).toEqual([
      '"9 AM" is not in the task context',
    ]);
  });

  it('rejects a claim that the work is already done when the task only asks for it', () => {
    expect(
      unsupportedDraftDetails('The cash box decision has been posted in the team channel.', 'Post the cash box decision in the team channel today.'),
    ).toEqual(['"has been posted" says the work is already done, but the task does not']);
  });

  it('allows a completion claim the task itself states', () => {
    expect(unsupportedDraftDetails('The cash box has been moved.', 'The cash box has been moved.')).toEqual([]);
  });

  it('rejects an invented immediate start', () => {
    expect(unsupportedDraftDetails('The rule applies effective immediately.', 'The rule applies from Monday.')).toEqual([
      '"effective immediately" adds a start date the task does not give',
    ]);
  });
});

describe('grounded values', () => {
  it('rejects an invented amount, ISO date and 24h time, and names each', () => {
    expect(
      unsupportedGroundedValues(
        ['Budget 99999 due 2035-12-31 at 14:00', 'slot 13:30'],
        'Prepare a budget for the reopening.',
      ),
    ).toEqual([
      '"2035-12-31" is not in the task context',
      '"14:00" is not in the task context',
      '"99999" is not in the task context',
      '"13:30" is not in the task context',
    ]);
  });

  it('accepts an amount, date or time the source states, across 4,200 vs 4200 and 09:00 vs 9:00', () => {
    const source = 'The budget is S$4,200 and the tasting runs 9:00 to 11:00 on 2035-12-31.';
    expect(
      unsupportedGroundedValues([4200, 'Budget 4,200 due 2035-12-31, tasting at 09:00'], source),
    ).toEqual([]);
  });

  it('checks written dates in both day-first and month-first forms', () => {
    expect(unsupportedGroundedValues(['Confirm by 3 March 2026.'], 'Confirm by 3 March 2026.')).toEqual([]);
    // Only light normalisation: a reordered or reworded date is rejected, a comma is not.
    expect(unsupportedGroundedValues(['Confirm by March 3rd, 2026.'], 'Confirm by March 3rd 2026.')).toEqual([]);
    expect(unsupportedGroundedValues(['Confirm by 12 June 2031.'], 'Confirm by 3 March 2026.')).toEqual([
      '"12 June 2031" is not in the task context',
    ]);
  });

  it('ignores the trivial numbers 0 and 1', () => {
    expect(unsupportedGroundedValues([0, 1, 'set the flag to 1 or 0'], 'Toggle the flag.')).toEqual([]);
  });

  it('walks nested numbers and leaves meridiem times to the other gate', () => {
    expect(
      unsupportedGroundedValues(groundableValues([{ order: { total: 4500, seats: 250 } }]), ''),
    ).toEqual(['"4500" is not in the task context', '"250" is not in the task context']);
    // "9 AM" is checked by unsupportedDraftDetails, not re-checked here as the bare number 9.
    expect(unsupportedGroundedValues(['Meet at 9 AM'], '')).toEqual([]);
  });
});

describe('groundableValues', () => {
  it('collects strings and numbers from nested argument trees', () => {
    expect(
      groundableValues({
        title: 'Fix oven',
        meta: { budget: 4200, tags: ['a', 'b'], nested: { deep: 7 } },
        skip: [null, true, undefined],
      }),
    ).toEqual(['Fix oven', 4200, 'a', 'b', 7]);
  });
});
