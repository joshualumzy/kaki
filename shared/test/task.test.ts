import { describe, expect, it } from 'vitest';
import {
  ACTION_KINDS,
  ACTION_KIND_LABELS,
  TASK_STATUSES,
  canTransition,
  isActionFit,
  isActionKind,
  isMcpTarget,
  isSuggestInput,
  isTask,
  type TaskStatus,
} from '../src/task';
import { testScenario } from './fixtures';

const LEGAL_MOVES: ReadonlyArray<[TaskStatus, TaskStatus]> = [
  ['SUGGESTED', 'DISPATCHED'],
  ['SUGGESTED', 'DISMISSED'],
  ['DISPATCHED', 'CLAIMED'],
  ['DISPATCHED', 'SUGGESTED'],
  ['DISPATCHED', 'DISMISSED'],
  ['CLAIMED', 'DRAFT_READY'],
  ['CLAIMED', 'COMPLETED'],
  ['CLAIMED', 'FAILED'],
  ['DRAFT_READY', 'RUNNING'],
  ['RUNNING', 'COMPLETED'],
  ['RUNNING', 'FAILED'],
  ['FAILED', 'RUNNING'],
  ['FAILED', 'CLAIMED'],
  ['COMPLETED', 'SYNCED'],
  ...(['SUGGESTED', 'DISPATCHED', 'CLAIMED', 'DRAFT_READY', 'RUNNING', 'COMPLETED', 'FAILED', 'SYNCED'] as const)
    .map((from): [TaskStatus, TaskStatus] => [from, 'SUPERSEDED']),
];

const LEGAL = new Set(LEGAL_MOVES.map(([from, to]) => `${from}>${to}`));

describe('canTransition', () => {
  it('accepts every legal move', () => {
    for (const [from, to] of LEGAL_MOVES) {
      expect(canTransition(from, to), `${from} -> ${to}`).toBe(true);
    }
  });

  it('rejects every move outside the lifecycle', () => {
    for (const from of TASK_STATUSES) {
      for (const to of TASK_STATUSES) {
        expect(canTransition(from, to), `${from} -> ${to}`).toBe(LEGAL.has(`${from}>${to}`));
      }
    }
  });

  it('rejects shortcuts and dead ends', () => {
    expect(canTransition('SUGGESTED', 'CLAIMED')).toBe(false);
    expect(canTransition('SUGGESTED', 'RUNNING')).toBe(false);
    expect(canTransition('DISPATCHED', 'DRAFT_READY')).toBe(false);
    expect(canTransition('DRAFT_READY', 'DRAFT_READY')).toBe(false);
    expect(canTransition('DRAFT_READY', 'COMPLETED')).toBe(false);
    expect(canTransition('CLAIMED', 'SYNCED')).toBe(false);
    expect(canTransition('COMPLETED', 'RUNNING')).toBe(false);
    expect(canTransition('SYNCED', 'COMPLETED')).toBe(false);
    expect(canTransition('DISMISSED', 'DISPATCHED')).toBe(false);
  });
});

describe('assignment evidence', () => {
  const base = {
    id: 'task-1',
    title: 'Fix the oven',
    context: 'Trips the fuse.',
    suggestedAssignee: 'chef',
    status: 'SUGGESTED',
    updatedAt: '2026-11-08T00:00:00.000Z',
  } as const;

  const evidence = {
    speaker: 'Ada',
    quote: 'I will fix the oven this afternoon.',
    scope: { title: 'Fix the oven', context: 'Trips the fuse.', actionKind: 'mattermost_post' },
  };

  it('accepts a grounded assignment evidence object with a full task snapshot', () => {
    expect(isTask({ ...base, assignmentEvidence: evidence }, testScenario)).toBe(true);
  });

  it('accepts a snapshot without an action kind', () => {
    expect(
      isTask(
        { ...base, assignmentEvidence: { ...evidence, scope: { title: 'Fix the oven', context: 'Trips the fuse.' } } },
        testScenario,
      ),
    ).toBe(true);
  });

  it('keeps tasks without evidence backward compatible', () => {
    expect(isTask(base, testScenario)).toBe(true);
  });

  it('rejects blank speaker, quote or scope fields', () => {
    for (const assignmentEvidence of [
      { speaker: '  ', quote: 'I will fix it.', scope: { title: 'Fix it', context: 'c' } },
      { speaker: 'Ada', quote: '  ', scope: { title: 'Fix it', context: 'c' } },
      { speaker: 'Ada', quote: 'I will fix it.', scope: { title: '  ', context: 'c' } },
    ]) {
      expect(isTask({ ...base, assignmentEvidence }, testScenario), JSON.stringify(assignmentEvidence)).toBe(false);
    }
  });

  it('rejects a legacy title-only scope and an unknown action kind', () => {
    expect(isTask({ ...base, assignmentEvidence: { ...evidence, scope: 'Fix the oven' } }, testScenario)).toBe(false);
    expect(
      isTask(
        { ...base, assignmentEvidence: { ...evidence, scope: { ...evidence.scope, actionKind: 'telepathy' } } },
        testScenario,
      ),
    ).toBe(false);
  });
});

describe('agenda origin', () => {
  it('accepts an optional originating agenda item on suggestions and tasks', () => {
    expect(
      isSuggestInput(
        { title: 'Post the plan', context: 'c', suggestedAssignee: 'chef', agendaItemTitle: 'Prep' },
        testScenario,
      ),
    ).toBe(true);
    expect(
      isTask(
        {
          id: 'task-1',
          title: 'Post the plan',
          context: 'c',
          suggestedAssignee: 'chef',
          agendaItemTitle: 'Prep',
          status: 'SUGGESTED',
          updatedAt: '2026-11-08T00:00:00.000Z',
        },
        testScenario,
      ),
    ).toBe(true);
  });

  it('rejects a blank originating agenda item', () => {
    expect(
      isSuggestInput(
        { title: 'Post the plan', context: 'c', suggestedAssignee: 'chef', agendaItemTitle: '   ' },
        testScenario,
      ),
    ).toBe(false);
    expect(
      isTask(
        {
          id: 'task-1',
          title: 'Post the plan',
          context: 'c',
          suggestedAssignee: 'chef',
          agendaItemTitle: '   ',
          status: 'SUGGESTED',
          updatedAt: '2026-11-08T00:00:00.000Z',
        },
        testScenario,
      ),
    ).toBe(false);
  });
});

describe('task purpose', () => {
  it('is accepted on a stored task but rejected on a public suggestion', () => {
    const base = {
      id: 'task-1',
      title: 'Publish meeting minutes',
      context: 'The minutes.',
      suggestedAssignee: 'chef' as const,
      status: 'SUGGESTED' as const,
      updatedAt: '2026-11-08T00:00:00.000Z',
    };
    expect(isTask({ ...base, purpose: 'meeting_minutes' }, testScenario)).toBe(true);
    expect(
      isSuggestInput(
        { title: 'Publish meeting minutes', context: 'The minutes.', suggestedAssignee: 'chef', purpose: 'meeting_minutes' },
        testScenario,
      ),
    ).toBe(false);
  });
});

describe('mcp_tool protocol extensions', () => {
  const base = {
    id: 'task-1',
    title: 'Create Linear issue for POS latency',
    context: 'Checkout takes 4 seconds.',
    suggestedAssignee: 'chef' as const,
    status: 'CLAIMED' as const,
    updatedAt: '2026-11-08T00:00:00.000Z',
  };

  it('registers mcp_tool in ACTION_KINDS and ACTION_KIND_LABELS', () => {
    expect(ACTION_KINDS).toContain('mcp_tool');
    expect(isActionKind('mcp_tool')).toBe(true);
    expect(ACTION_KIND_LABELS.mcp_tool).toBe('MCP');
  });

  it('validates ActionFit optional MCP target fields only when status is ready and kind is mcp_tool', () => {
    expect(
      isActionFit({
        status: 'ready',
        kind: 'mcp_tool',
        reason: 'Fits the Linear issue tool.',
        mcpServer: 'linear',
        mcpTool: 'create_issue',
        mcpLabel: 'Linear · create_issue',
      }),
    ).toBe(true);
    expect(
      isActionFit({
        status: 'ready',
        kind: 'mcp_tool',
        reason: 'Fits an MCP tool.',
      }),
    ).toBe(true);

    for (const invalid of [
      { status: 'ready', kind: 'mcp_tool', reason: 'r', mcpServer: '   ' },
      { status: 'ready', kind: 'mcp_tool', reason: 'r', mcpTool: '' },
      { status: 'ready', kind: 'mcp_tool', reason: 'r', mcpLabel: '   ' },
      { status: 'none', reason: 'no tool', mcpServer: 'linear' },
      { status: 'error', reason: 'failed', mcpTool: 'create_issue' },
      { status: 'ready', kind: 'gitea_issue', reason: 'r', mcpServer: 'linear' },
    ]) {
      expect(isActionFit(invalid), JSON.stringify(invalid)).toBe(false);
    }
  });

  it('validates mcpTarget on Task and rejects it on public SuggestInput', () => {
    expect(isMcpTarget({ server: 'linear', tool: 'create_issue', label: 'Linear · create_issue' })).toBe(true);
    expect(isMcpTarget({ server: 'linear', tool: 'create_issue' })).toBe(true);
    expect(isMcpTarget({ server: ' ', tool: 'create_issue' })).toBe(false);
    expect(isMcpTarget({ server: 'linear', tool: '' })).toBe(false);
    expect(isMcpTarget({ server: 'linear', tool: 'create_issue', label: '  ' })).toBe(false);

    expect(
      isTask(
        {
          ...base,
          actionKind: 'mcp_tool',
          mcpTarget: { server: 'linear', tool: 'create_issue', label: 'Linear' },
        },
        testScenario,
      ),
    ).toBe(true);
    expect(
      isTask(
        {
          ...base,
          actionKind: 'mcp_tool',
          mcpTarget: { server: '', tool: 'create_issue' },
        },
        testScenario,
      ),
    ).toBe(false);
    expect(
      isSuggestInput(
        {
          title: 'Create Linear issue',
          context: 'c',
          suggestedAssignee: 'chef',
          actionKind: 'mcp_tool',
          mcpTarget: { server: 'linear', tool: 'create_issue' },
        },
        testScenario,
      ),
    ).toBe(false);
  });
});
