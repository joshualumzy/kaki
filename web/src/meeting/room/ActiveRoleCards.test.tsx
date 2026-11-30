/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KakiEvent, Scenario, Task } from '@kaki/shared';

const mocks = vi.hoisted(() => ({
  useKaki: vi.fn(),
  useScenario: vi.fn(),
}));

vi.mock('../../kaki', () => ({
  useKaki: mocks.useKaki,
  useScenario: mocks.useScenario,
}));

import { ActiveRoleCards } from './ActiveRoleCards';

const scenario: Scenario = {
  id: 'test-cafe',
  organisation: 'Test Cafe',
  meetingTitle: 'Morning huddle',
  roles: [{ id: 'operations_director', label: 'Operations Director' }],
  attendees: [{ name: 'Wei Ling', role: 'operations_director', displayName: 'Wei Ling' }],
  agenda: [],
};

const decision = 'We will move the cash box away from the food prep area and count the float every night.';

const task: Task = {
  id: 'task-1',
  title: 'Post the cash box decision in the team channel',
  context: 'Announce the cash box move.',
  decisionSource: decision,
  suggestedAssignee: 'operations_director',
  assignee: 'operations_director',
  actionKind: 'mattermost_post',
  status: 'DRAFT_READY',
  draft: {
    target: '#launch',
    subject: 'Post the cash box decision in the team channel',
    body: 'We are moving the cash box and counting the float nightly.',
  },
  updatedAt: '2026-11-08T10:00:00Z',
};

function mockTasks(tasks: Task[]): void {
  mocks.useScenario.mockReturnValue(scenario);
  mocks.useKaki.mockReturnValue({
    events: [],
    tasks: new Map(tasks.map((item) => [item.id, item])),
    connected: true,
    rejections: [],
    rejection: null,
    send: vi.fn(),
  });
}

/** The role socket carries tasks; topic changes arrive only on the shared screen socket, as on the server. */
function mockSockets({ screenEvents, tasks }: { screenEvents: KakiEvent[]; tasks: Map<string, Task> } & Record<string, unknown>): void {
  mocks.useKaki.mockImplementation((audience: { kind: string }) => ({
    events: audience.kind === 'screen' || audience.kind === 'participant' ? screenEvents : [],
    tasks: audience.kind === 'screen' || audience.kind === 'participant' ? new Map() : tasks,
    connected: true,
    rejections: [],
    rejection: null,
    send: vi.fn(),
  }));
}

beforeEach(() => {
  mockTasks([task]);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('task review card', () => {
  it('shows the three task steps with the current one filled', () => {
    render(<ActiveRoleCards role="operations_director" viewer={{ name: 'Joshua' }} />);

    for (const step of ['1. Accept', '2. Review draft', '3. Published']) {
      expect(screen.getByText(step)).toBeTruthy();
    }
    expect(screen.getByText('2. Review draft').getAttribute('data-active')).toBe('true');
    expect(screen.getByText('1. Accept').getAttribute('data-done')).toBe('true');
  });

  it('shows the accepted decision beside the draft the person is reviewing', () => {
    render(<ActiveRoleCards role="operations_director" viewer={{ name: 'Joshua' }} />);

    expect(screen.getByText('Accepted decision')).toBeTruthy();
    expect(screen.getByText(decision)).toBeTruthy();
    expect(screen.getByText(task.draft!.body)).toBeTruthy();
  });

  it('shows no decision block when the task has no established source', () => {
    const withoutSource: Task = { ...task, id: 'task-2', decisionSource: undefined };
    mockTasks([withoutSource]);

    render(<ActiveRoleCards role="operations_director" viewer={{ name: 'Joshua' }} />);

    expect(screen.queryByText('Accepted decision')).toBeNull();
  });
});

describe('earlier topic cards', () => {
  it('collapses a settled earlier topic to one line and opens its draft on Review', () => {
    const withAgenda: Scenario = {
      ...scenario,
      agenda: [
        { title: 'Prep', minutes: 5, canWait: false, deadline: 'before doors open at 8', ownerRole: 'operations_director' },
        { title: 'Stock', minutes: 5, canWait: false, deadline: 'before doors open at 8', ownerRole: 'operations_director' },
      ],
    };
    mocks.useScenario.mockReturnValue(withAgenda);
    mockSockets({
      screenEvents: [{
        type: 'MEETING_RECORD_UPDATED',
        audience: { kind: 'screen' },
        payload: {
          agendaIndex: 1, openQuestions: [], elapsedSeconds: 0, speakerTalkSeconds: {},
          notetakerStatus: 'ok', quietRoles: [],
        },
      }],
      tasks: new Map([[task.id, { ...task, agendaItemTitle: 'Prep' }]]),
      connected: true,
      rejections: [],
      rejection: null,
      send: vi.fn(),
    });

    render(<ActiveRoleCards role="operations_director" viewer={{ name: 'Joshua' }} />);

    expect(screen.queryByText(task.draft!.body)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Review/ }));
    expect(screen.getByText(task.draft!.body)).toBeTruthy();
  });

  it('keeps a card for the current topic fully open', () => {
    const withAgenda: Scenario = {
      ...scenario,
      agenda: [
        { title: 'Prep', minutes: 5, canWait: false, deadline: 'before doors open at 8', ownerRole: 'operations_director' },
        { title: 'Stock', minutes: 5, canWait: false, deadline: 'before doors open at 8', ownerRole: 'operations_director' },
      ],
    };
    mocks.useScenario.mockReturnValue(withAgenda);
    mockSockets({
      screenEvents: [{
        type: 'MEETING_RECORD_UPDATED',
        audience: { kind: 'screen' },
        payload: {
          agendaIndex: 1, openQuestions: [], elapsedSeconds: 0, speakerTalkSeconds: {},
          notetakerStatus: 'ok', quietRoles: [],
        },
      }],
      tasks: new Map([[task.id, { ...task, agendaItemTitle: 'Stock' }]]),
      connected: true,
      rejections: [],
      rejection: null,
      send: vi.fn(),
    });

    render(<ActiveRoleCards role="operations_director" viewer={{ name: 'Joshua' }} />);

    expect(screen.getByText(task.draft!.body)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Review/ })).toBeNull();
  });
});

describe('MCP approval card UI', () => {
  it('shows the specific MCP label on the Do it for me button and card header', () => {
    const dispatchedMcp: Task = {
      ...task,
      id: 'task-mcp-dispatch',
      status: 'DISPATCHED',
      actionKind: 'mcp_tool',
      draft: undefined,
      mcpTarget: { server: 'linear', tool: 'create_issue', label: 'Linear: Create Issue' },
      fit: {
        status: 'ready',
        kind: 'mcp_tool',
        mcpServer: 'linear',
        mcpTool: 'create_issue',
        mcpLabel: 'Linear: Create Issue',
        reason: 'Creates the Linear issue.',
      },
    };
    mockTasks([dispatchedMcp]);

    render(<ActiveRoleCards role="operations_director" viewer={{ name: 'Joshua' }} />);

    expect(screen.getByText('Task · Linear: Create Issue')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Do it for me (Linear: Create Issue)' }),
    ).toBeTruthy();
  });

  it('renders Tool, Summary, and monospace Arguments (JSON) for mcp_tool drafts before Approve', () => {
    const sendSpy = vi.fn();
    const mcpDraftTask: Task = {
      ...task,
      id: 'task-mcp-draft',
      status: 'DRAFT_READY',
      actionKind: 'mcp_tool',
      mcpTarget: { server: 'linear', tool: 'create_issue', label: 'Linear: Create Issue' },
      draft: {
        target: 'linear/create_issue',
        subject: 'Create Linear issue for printer jam',
        body: '{\n  "title": "Printer jam"\n}',
      },
    };
    mocks.useScenario.mockReturnValue(scenario);
    mocks.useKaki.mockReturnValue({
      events: [],
      tasks: new Map([[mcpDraftTask.id, mcpDraftTask]]),
      connected: true,
      rejections: [],
      rejection: null,
      send: sendSpy,
    });

    render(<ActiveRoleCards role="operations_director" viewer={{ name: 'Joshua' }} />);

    expect(screen.getByText('Task · Linear: Create Issue')).toBeTruthy();
    const toolInput = screen.getByLabelText('Tool') as HTMLInputElement;
    expect(toolInput.value).toBe('linear/create_issue');
    expect(toolInput.readOnly).toBe(true);
    expect(screen.getByText('Summary: Create Linear issue for printer jam')).toBeTruthy();

    const argsTextarea = screen.getByLabelText('Arguments (JSON)') as HTMLTextAreaElement;
    expect(argsTextarea.value).toBe('{\n  "title": "Printer jam"\n}');
    expect(argsTextarea.style.fontFamily).toBe('var(--font-mono)');

    fireEvent.change(argsTextarea, { target: { value: '{\n  "title": "Updated jam"\n}' } });
    fireEvent.click(screen.getByRole('button', { name: /Approve/i }));
    expect(sendSpy).toHaveBeenCalledWith({
      type: 'APPROVE_ACTION',
      taskId: 'task-mcp-draft',
      draft: {
        target: 'linear/create_issue',
        subject: 'Create Linear issue for printer jam',
        body: '{\n  "title": "Updated jam"\n}',
      },
    });
  });

  it('renders COMPLETED with empty artifactUrl cleanly without a broken link', () => {
    const completedNoLink: Task = {
      ...task,
      id: 'task-mcp-done',
      status: 'COMPLETED',
      actionKind: 'mcp_tool',
      mcpTarget: { server: 'ops', tool: 'trigger_sync', label: 'Ops Sync' },
      artifactUrl: '',
      draft: {
        target: 'ops/trigger_sync',
        subject: 'Trigger sync',
        body: '{"scope":"menu"}',
      },
    };
    mockTasks([completedNoLink]);

    render(<ActiveRoleCards role="operations_director" viewer={{ name: 'Joshua' }} />);

    expect(screen.getByText('Completed')).toBeTruthy();
    expect(screen.getByText('✓ Completed in Ops Sync.')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });
});
