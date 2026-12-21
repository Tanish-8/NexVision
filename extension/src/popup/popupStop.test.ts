/**
 * @vitest-environment happy-dom
 *
 * Popup Stop button, new-instruction interruption, stale-event guards and
 * reopen reconciliation (2026-12-21 live failure: task stuck Running with
 * no Stop, blocking the next task).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MessageType } from '../shared/types.js';
import { InMemoryPopupStorage } from './persistence.js';
import { createConversationState } from '../assistant/conversationState.js';

const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

function buildDom(): void {
  document.body.innerHTML = `
    <div id="ai-status-pill" class="status-pill offline">
      <span class="status-dot"></span><span id="ai-status-text">Checking…</span>
    </div>
    <button id="toggle-inspector-btn"></button>
    <div id="inspector-drawer"></div>
    <button id="clear-chat-btn"></button>
    <button id="mode-chat-btn" class="mode-btn active"></button>
    <button id="mode-task-btn" class="mode-btn"></button>
    <span id="mode-badge">💬 Chat Mode</span>
    <main id="conversation-area">
      <div id="welcome-card"><div id="welcome-desc"></div><div id="welcome-tags"></div></div>
      <div id="messages-list"></div>
      <div id="thinking-indicator" style="display: none;"><span>Thinking</span></div>
    </main>
    <textarea id="chat-input"></textarea>
    <button id="send-btn"></button>
    <textarea id="task-input"></textarea>
    <button id="run-agent-btn">Run Agent</button>
    <div id="step-log"></div>
    <div id="agent-status"></div>
    <div id="log-perception"><span class="step-detail"></span></div>
    <div id="log-privacy"><span class="step-detail"></span></div>
    <div id="log-grounding"><span class="step-detail"></span></div>
    <div id="log-planning"><span class="step-detail"></span></div>
    <div id="log-execution"><span class="step-detail"></span></div>
    <div id="log-verification"><span class="step-detail"></span></div>
    <div id="page-title"></div><div id="page-url"></div>
    <div id="heading-count"></div>
    <div id="error-message"></div><div id="success-message"></div>
    <button id="inspect-btn">Inspect</button>
  `;
}

interface Harness {
  sent: Array<{ type: string; payload: any }>;
  statusData: any;
}

function installChrome(harness: Harness): void {
  const sendMessage = vi.fn(async (msg: any) => {
    harness.sent.push(msg);
    switch (msg.type) {
      case MessageType.CHECK_HEALTH_REQUEST:
        return { success: true, data: { online: true } };
      case MessageType.GET_AGENT_STATUS_REQUEST:
        return { success: true, data: harness.statusData };
      case MessageType.START_AGENT_REQUEST:
        return { success: true, data: { runId: msg.payload.runId, startedAt: Date.now() } };
      case MessageType.CANCEL_AGENT_REQUEST:
        return { success: true, data: { cancelled: true, runId: msg.payload.runId } };
      case MessageType.CHAT_REQUEST:
        return { success: true, data: { reply: 'ok' } };
      default:
        return { success: true, data: {} };
    }
  });
  globalThis.chrome = {
    tabs: { query: vi.fn().mockResolvedValue([{ id: 101, windowId: 202, active: true }]) },
    runtime: { sendMessage, onMessage: { addListener: vi.fn() } },
  } as any;
}

function runningCardMessage(runId: string, goal: string): any {
  return {
    id: `task-${runId}`,
    sender: 'assistant',
    mode: 'task',
    text: '',
    timestamp: Date.now(),
    taskData: {
      runId,
      goal,
      status: 'running',
      startedAt: Date.now(),
      phases: {
        perception: { status: 'running', message: 'Analyzing…' },
        privacy: { status: 'pending', message: '—' },
        grounding: { status: 'pending', message: '—' },
        planning: { status: 'pending', message: '—' },
        execution: { status: 'pending', message: '—' },
        verification: { status: 'pending', message: '—' },
      },
    },
  };
}

describe('popup Stop / interruption / restore', () => {
  const originalChrome = globalThis.chrome;
  let harness: Harness;
  let storage: InMemoryPopupStorage;

  beforeEach(async () => {
    vi.clearAllMocks();
    buildDom();
    harness = { sent: [], statusData: { active: false } };
    installChrome(harness);
    storage = new InMemoryPopupStorage();
    const popup = await import('./popup.js');
    popup._resetStateForTesting();
    popup._setPopupStorageForTesting(storage);
  });

  afterEach(() => {
    globalThis.chrome = originalChrome;
    vi.restoreAllMocks();
  });

  it('shows a Stop button while running; clicking it cancels and settles Stopped', async () => {
    const popup = await import('./popup.js');
    popup.init();
    await tick();
    await popup.submitTask('click continue');

    const card = document.querySelector('.task-card') as HTMLElement;
    expect(card.querySelector('.task-badge')?.textContent).toBe('Running');
    const stopBtn = card.querySelector('.task-stop-btn') as HTMLButtonElement;
    expect(stopBtn).not.toBeNull();
    expect(stopBtn.textContent).toBe('Stop');
    // Input stays enabled so a new instruction can interrupt.
    expect((document.getElementById('send-btn') as HTMLButtonElement).disabled).toBe(false);
    expect((document.getElementById('chat-input') as HTMLTextAreaElement).disabled).toBe(false);

    const runId = card.getAttribute('data-run-id');
    stopBtn.click();
    await tick();

    const cancel = harness.sent.find(m => m.type === MessageType.CANCEL_AGENT_REQUEST);
    expect(cancel?.payload.runId).toBe(runId);
    expect(card.querySelector('.task-badge')?.textContent).toBe('Stopped');
    expect(card.querySelector('.task-result-message')?.textContent).toBe('Stopped.');
    expect(card.querySelector('.task-stop-btn')).toBeNull();
    expect((document.getElementById('send-btn') as HTMLButtonElement).disabled).toBe(false);

    // A late terminal event for the stopped run cannot repaint the card.
    popup.handleCompleted({
      runId: runId as string,
      result: { status: 'COMPLETED', steps: [], totalSteps: 1, message: 'Done — clicked Continue.' } as any,
      timestamp: Date.now(),
    });
    expect(card.querySelector('.task-badge')?.textContent).toBe('Stopped');
  });

  it('a new instruction interrupts the running task, then starts', async () => {
    const popup = await import('./popup.js');
    popup.init();
    await tick();
    await popup.submitTask('click continue');
    const firstCard = document.querySelector('.task-card') as HTMLElement;
    const firstRunId = firstCard.getAttribute('data-run-id');

    popup.handleUnifiedInstruction('open prehub');
    await tick(80);

    const cancel = harness.sent.find(m => m.type === MessageType.CANCEL_AGENT_REQUEST);
    expect(cancel?.payload.runId).toBe(firstRunId);
    const starts = harness.sent.filter(m => m.type === MessageType.START_AGENT_REQUEST);
    expect(starts).toHaveLength(2);
    expect(starts[1]?.payload.goalDescription).toBe('open prehub');

    expect(firstCard.querySelector('.task-badge')?.textContent).toBe('Stopped');
    expect(firstCard.querySelector('.task-result-message')?.textContent)
      .toBe('Stopped previous task.');

    const cards = document.querySelectorAll('.task-card');
    const secondCard = cards[cards.length - 1] as HTMLElement;
    expect(secondCard.querySelector('.task-badge')?.textContent).toBe('Running');
    expect(secondCard.querySelector('.task-stop-btn')).not.toBeNull();
  });

  it('standalone "stop" cancels without starting anything new', async () => {
    const popup = await import('./popup.js');
    popup.init();
    await tick();
    await popup.submitTask('click continue');

    popup.handleUnifiedInstruction('stop');
    await tick();

    expect(harness.sent.filter(m => m.type === MessageType.CANCEL_AGENT_REQUEST)).toHaveLength(1);
    expect(harness.sent.filter(m => m.type === MessageType.START_AGENT_REQUEST)).toHaveLength(1);
    const card = document.querySelector('.task-card') as HTMLElement;
    expect(card.querySelector('.task-badge')?.textContent).toBe('Stopped');
    expect(card.querySelector('.task-result-message')?.textContent).toBe('Stopped.');
  });

  it('stale progress/terminal events never overwrite the newer task', async () => {
    const popup = await import('./popup.js');
    popup.init();
    await tick();
    await popup.submitTask('click continue');
    const firstRunId = document.querySelector('.task-card')?.getAttribute('data-run-id') as string;
    await popup.submitTask('open prehub');
    const cards = document.querySelectorAll('.task-card');
    const secondCard = cards[cards.length - 1] as HTMLElement;
    const secondRunId = secondCard.getAttribute('data-run-id') as string;
    expect(secondRunId).not.toBe(firstRunId);

    // Stale progress + completion for the interrupted run.
    popup.handleProgress({
      runId: firstRunId, stepIndex: 4, phase: 'perception',
      status: 'running', message: 'Perceiving again', timestamp: Date.now(),
    });
    popup.handleCompleted({
      runId: firstRunId,
      result: { status: 'COMPLETED', steps: [], totalSteps: 1, message: 'Done — clicked Continue.' } as any,
      timestamp: Date.now(),
    });
    expect(secondCard.querySelector('.task-badge')?.textContent).toBe('Running');
    expect(secondCard.querySelector('.task-stop-btn')).not.toBeNull();

    // The newer task still completes normally.
    popup.handleCompleted({
      runId: secondRunId,
      result: { status: 'COMPLETED', steps: [], totalSteps: 1, message: 'Done — opened Prehub.' } as any,
      timestamp: Date.now(),
    });
    expect(secondCard.querySelector('.task-badge')?.textContent).toBe('Completed');
    expect(secondCard.querySelector('.task-result-message')?.textContent)
      .toBe('Done — opened Prehub.');
    expect(secondCard.querySelector('.task-stop-btn')).toBeNull();
  });

  it('cancelled result from background renders plain Stopped', async () => {
    const popup = await import('./popup.js');
    popup.init();
    await tick();
    await popup.submitTask('click continue');
    const runId = document.querySelector('.task-card')?.getAttribute('data-run-id') as string;
    popup.handleCompleted({
      runId,
      result: { status: 'CANCELLED', steps: [], totalSteps: 0, message: 'Stopped.' } as any,
      timestamp: Date.now(),
    });
    const card = document.querySelector('.task-card') as HTMLElement;
    expect(card.querySelector('.task-badge')?.textContent).toBe('Stopped');
    expect(card.querySelector('.task-result-message')?.textContent).toBe('Stopped.');
    expect(popup.formatTaskResultText('CANCELLED', 'whatever')).toBe('Stopped.');
    expect(popup.formatTaskResultText('COMPLETED', 'Done — clicked Continue.'))
      .toBe('Done — clicked Continue.');
  });

  it('reopen restores a still-running task with its Stop button', async () => {
    await storage.save(
      [runningCardMessage('run-live', 'click continue')],
      createConversationState(),
    );
    harness.statusData = {
      active: true, runId: 'run-live', goal: 'click continue',
      tabId: 101, startedAt: Date.now(), status: 'perception:running', steps: [],
    };
    const popup = await import('./popup.js');
    popup.init();
    await tick(80);

    const card = document.querySelector('.task-card') as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.querySelector('.task-badge')?.textContent).toBe('Running');
    const stopBtn = card.querySelector('.task-stop-btn') as HTMLButtonElement;
    expect(stopBtn).not.toBeNull();

    stopBtn.click();
    await tick();
    const cancel = harness.sent.find(m => m.type === MessageType.CANCEL_AGENT_REQUEST);
    expect(cancel?.payload.runId).toBe('run-live');
    expect(card.querySelector('.task-badge')?.textContent).toBe('Stopped');
  });

  it('reopen with the background run gone marks the card Stopped, not eternal Running', async () => {
    await storage.save(
      [runningCardMessage('run-gone', 'click continue')],
      createConversationState(),
    );
    harness.statusData = { active: false };
    const popup = await import('./popup.js');
    popup.init();
    await tick(80);

    const card = document.querySelector('.task-card') as HTMLElement;
    expect(card.querySelector('.task-badge')?.textContent).toBe('Stopped');
    expect(card.querySelector('.task-result-message')?.textContent).toBe('Stopped.');
    expect(card.querySelector('.task-stop-btn')).toBeNull();
  });

  it('reopen settles a finished run from the background result', async () => {
    await storage.save(
      [runningCardMessage('run-done', 'click continue')],
      createConversationState(),
    );
    harness.statusData = {
      active: false, runId: 'run-done', goal: 'click continue',
      status: 'COMPLETED', steps: [],
      result: {
        status: 'COMPLETED', steps: [], totalSteps: 1,
        message: 'Done — clicked Continue.',
      },
      message: 'Done — clicked Continue.',
    };
    const popup = await import('./popup.js');
    popup.init();
    await tick(80);

    const card = document.querySelector('.task-card') as HTMLElement;
    expect(card.querySelector('.task-badge')?.textContent).toBe('Completed');
    expect(card.querySelector('.task-result-message')?.textContent)
      .toBe('Done — clicked Continue.');
  });

  it('persistence preserves running and cancelled task status', async () => {
    const running = runningCardMessage('run-1', 'click continue');
    const cancelled = runningCardMessage('run-2', 'open prehub');
    cancelled.taskData.status = 'cancelled';
    cancelled.taskData.resultText = 'Stopped.';
    await storage.save([running, cancelled], createConversationState());
    const loaded = await storage.load();
    expect(loaded.messages[0]?.taskData?.status).toBe('running');
    expect(loaded.messages[1]?.taskData?.status).toBe('cancelled');
    expect(loaded.messages[1]?.taskData?.resultText).toBe('Stopped.');
  });
});
