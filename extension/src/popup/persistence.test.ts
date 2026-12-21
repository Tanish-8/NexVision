/**
 * @vitest-environment happy-dom
 * Persistent popup chat: serialize/restore/cap/clear/corrupt fallback,
 * plus plain-language task error formatting.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  serializePopupState,
  deserializePopupState,
  InMemoryPopupStorage,
  MAX_PERSISTED_MESSAGES,
} from './persistence.js';
import {
  createConversationState,
  recordTurn,
} from '../assistant/conversationState.js';
import { routeInstruction } from '../assistant/intentRouter.js';
import type { ChatMessage } from './popup.js';

function msg(i: number): ChatMessage {
  return {
    id: `m-${i}`,
    sender: i % 2 ? 'assistant' : 'user',
    mode: 'chat',
    text: `message ${i}`,
    timestamp: 1000 + i,
  };
}

describe('popup persistence', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <div id="ai-status-pill"><span id="ai-status-text"></span></div>
      <button id="toggle-inspector-btn"></button><button id="clear-chat-btn"></button>
      <div id="inspector-drawer"></div>
      <button id="mode-chat-btn"></button><button id="mode-task-btn"></button>
      <span id="mode-badge"></span>
      <main id="conversation-area">
        <div id="welcome-card"><div id="welcome-desc"></div><div id="welcome-tags"></div></div>
        <div id="messages-list"></div>
        <div id="thinking-indicator" style="display:none"><span>Thinking</span></div>
      </main>
      <textarea id="chat-input"></textarea>
      <button id="mic-btn"></button><button id="voice-cancel-btn"></button>
      <button id="speaker-btn"></button><div id="voice-status"></div>
      <button id="send-btn"></button>
      <textarea id="task-input"></textarea><button id="run-agent-btn"></button>
      <div id="step-log"></div><div id="agent-status"></div>
      <div id="page-title"></div><div id="page-url"></div><div id="heading-count"></div>
      <div id="error-message"></div><div id="success-message"></div>
      <button id="inspect-btn"></button>
      ${['perception', 'privacy', 'grounding', 'planning', 'execution', 'verification']
        .map((n) => `<div id="log-${n}"><span class="step-detail"></span></div>`)
        .join('')}
    `;
  });

  it('round-trips messages, conversation state, and pending confirmation', () => {
    const pending = routeInstruction('pay for this order');
    expect(pending.route).toBe('confirm');
    const state = recordTurn(createConversationState(), {
      user: 'pay for this order',
      compiled: pending,
      entities: [{ id: 'e1', title: 'Laptop A', price: 45000 }],
    });
    const restored = deserializePopupState(serializePopupState([msg(1), msg(2)], state));
    expect(restored.messages.map((m) => m.text)).toEqual(['message 1', 'message 2']);
    expect(restored.assistantState.entities[0]?.title).toBe('Laptop A');
    expect(restored.assistantState.pendingGoal?.route).toBe('confirm');
  });

  it('caps history and strips research evidence before storage', () => {
    const many = Array.from({ length: MAX_PERSISTED_MESSAGES + 25 }, (_, i) => msg(i));
    many.push({
      ...msg(999),
      researchContext: {
        intent: 'product_discovery',
        searchedQuery: 'laptop',
        sourcesVisited: [{ title: 'Shop', url: 'https://example.com/?secret=1' }],
        evidenceCount: 1,
        verifiedFacts: [{ id: 'f1', field: 'price', value: '₹1', sourceUrl: 'https://example.com', evidenceType: 'search_result', verified: true, timestamp: 1 }],
      } as ChatMessage['researchContext'],
    });
    const json = serializePopupState(many, createConversationState());
    const restored = deserializePopupState(json);
    expect(restored.messages.length).toBeLessThanOrEqual(MAX_PERSISTED_MESSAGES);
    expect(json).not.toContain('secret=1');
    expect(json).not.toContain('verifiedFacts');
  });

  it('falls back to a fresh session on corrupt data', () => {
    expect(deserializePopupState('not json').messages).toEqual([]);
    expect(deserializePopupState({ version: 99, messages: [msg(1)] }).messages).toEqual([]);
    expect(deserializePopupState(undefined).assistantState.turnCount).toBe(0);
  });

  it('restores chat after popup reopen and clear wipes it', async () => {
    const popup = await import('./popup.js');
    const storage = new InMemoryPopupStorage();
    popup._setPopupStorageForTesting(storage);
    popup._resetStateForTesting();
    await storage.save([msg(1), { ...msg(2), text: 'Arrays is already open.' }], createConversationState());

    await popup.restorePersistedChat();
    expect(document.getElementById('messages-list')?.textContent).toContain('message 1');
    expect(document.getElementById('messages-list')?.textContent).toContain('already open');

    await popup.clearChat();
    expect(document.getElementById('messages-list')?.textContent).toBe('');
    expect((await storage.load()).messages).toEqual([]);
  });

  it('formats task failures as one plain message without jargon', async () => {
    const popup = await import('./popup.js');
    const text = popup.formatTaskResultText(
      'PLAN_FAILED',
      "Stopped (PLAN_FAILED) (100.2s · 0 actions) — Element 'elem-59' with role 'button' does not accept text input",
      'Arrays wala section kholo',
    );
    expect(text).not.toContain('PLAN_FAILED');
    expect(text).not.toContain('elem-59');
    expect(text.length).toBeLessThan(160);
  });
});
