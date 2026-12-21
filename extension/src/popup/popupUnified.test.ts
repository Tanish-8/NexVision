/**
 * @vitest-environment happy-dom
 * NexVision 2.0 unified assistant: no Chat/Task choice needed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MessageType } from '../shared/types.js';

describe('Popup unified assistant routing', () => {
  const originalChrome = globalThis.chrome;
  let sendMessageMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    document.body.innerHTML = `
      <div id="ai-status-pill"><span id="ai-status-text"></span></div>
      <button id="toggle-inspector-btn"></button><div id="inspector-drawer"></div>
      <button id="mode-chat-btn"></button><button id="mode-task-btn"></button>
      <span id="mode-badge"></span>
      <main id="conversation-area">
        <div id="welcome-card"><div id="welcome-desc"></div><div id="welcome-tags"></div></div>
        <div id="messages-list"></div>
        <div id="thinking-indicator" style="display:none"><span>Thinking</span></div>
      </main>
      <textarea id="chat-input"></textarea>
      <button id="mic-btn"></button>
      <button id="voice-cancel-btn" style="display:none"></button>
      <button id="speaker-btn"></button>
      <div id="voice-status"></div>
      <button id="send-btn"></button>
      <textarea id="task-input"></textarea>
      <button id="run-agent-btn"></button>
      <div id="step-log"></div><div id="agent-status"></div>
      <div id="page-title"></div><div id="page-url"></div><div id="heading-count"></div>
      <div id="error-message"></div><div id="success-message"></div>
      <button id="inspect-btn"></button>
      ${['perception', 'privacy', 'grounding', 'planning', 'execution', 'verification']
        .map((n) => `<div id="log-${n}"><span class="step-detail"></span></div><div id="detail-${n}"></div>`)
        .join('')}
    `;
    sendMessageMock = vi.fn().mockImplementation(async (msg: { type: string }) => {
      if (msg.type === MessageType.CHAT_REQUEST) {
        return { success: true, data: { reply: 'Here is the short answer. Extra detail follows.' } };
      }
      if (msg.type === MessageType.START_AGENT_REQUEST) {
        return { success: true, data: { runId: 'run-1', startedAt: Date.now() } };
      }
      return { success: true, data: { online: true } };
    });
    globalThis.chrome = {
      tabs: { query: vi.fn().mockResolvedValue([{ id: 1, windowId: 2, url: 'https://example.com' }]) },
      runtime: { sendMessage: sendMessageMock, onMessage: { addListener: vi.fn() } },
    } as never;
  });

  afterEach(() => {
    globalThis.chrome = originalChrome;
    vi.restoreAllMocks();
  });

  async function loadPopup() {
    const popup = await import('./popup.js');
    popup._resetStateForTesting();
    popup.init();
    return popup;
  }

  function sentTypes(): string[] {
    return sendMessageMock.mock.calls.map((c) => (c[0] as { type: string }).type);
  }

  it('routes a normal action instruction to the agent without choosing a mode', async () => {
    const popup = await loadPopup();
    popup.handleUnifiedInstruction('open my orders');
    await new Promise((r) => setTimeout(r, 30));
    expect(sentTypes()).toContain(MessageType.START_AGENT_REQUEST);
  });

  it('routes a question to chat and a discovery request to research chat', async () => {
    const popup = await loadPopup();
    popup.handleUnifiedInstruction('what is this page about?');
    await new Promise((r) => setTimeout(r, 30));
    popup.handleUnifiedInstruction('best laptop under 50000');
    await new Promise((r) => setTimeout(r, 30));
    const chatCalls = sendMessageMock.mock.calls.filter(
      (c) => (c[0] as { type: string }).type === MessageType.CHAT_REQUEST,
    );
    expect(chatCalls).toHaveLength(2);
    expect(JSON.stringify(chatCalls[1][0])).toContain('50,000');
  });

  it('asks one clarification question and preserves the pending goal', async () => {
    const popup = await loadPopup();
    popup.handleUnifiedInstruction('do it');
    await new Promise((r) => setTimeout(r, 10));
    expect(sentTypes()).not.toContain(MessageType.START_AGENT_REQUEST);
    expect(document.getElementById('messages-list')?.textContent).toContain('?');
    popup.handleUnifiedInstruction('open my orders');
    await new Promise((r) => setTimeout(r, 30));
    expect(sentTypes()).toContain(MessageType.START_AGENT_REQUEST);
  });

  it('confirms before irreversible actions, then acts on yes', async () => {
    const popup = await loadPopup();
    popup.handleUnifiedInstruction('pay for this order');
    await new Promise((r) => setTimeout(r, 10));
    expect(sentTypes()).not.toContain(MessageType.START_AGENT_REQUEST);
    expect(document.getElementById('messages-list')?.textContent).toContain('should I go ahead?');
    popup.handleUnifiedInstruction('yes');
    await new Promise((r) => setTimeout(r, 30));
    expect(sentTypes()).toContain(MessageType.START_AGENT_REQUEST);
  });

  it('cancels a confirmed action on no', async () => {
    const popup = await loadPopup();
    popup.handleUnifiedInstruction('delete this account');
    popup.handleUnifiedInstruction('no');
    await new Promise((r) => setTimeout(r, 10));
    expect(sentTypes()).not.toContain(MessageType.START_AGENT_REQUEST);
    expect(document.getElementById('messages-list')?.textContent).toContain('will not do that');
  });

  it('exposes local voice controls', async () => {
    await loadPopup();
    expect(document.getElementById('mic-btn')).not.toBeNull();
    expect(document.getElementById('speaker-btn')).not.toBeNull();
    expect(document.getElementById('voice-status')).not.toBeNull();
  });
});
