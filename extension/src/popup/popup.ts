/**
 * Popup UI logic for SIH26171 / NexVision extension.
 * Unified AI Chat + Browser Task Interface with real local inference.
 */

import { MessageType } from '../shared/types.js';
import { sendToBackground } from '../shared/messaging.js';
import type {
  PageRepresentation,
  ExtensionResponse,
  ExtensionMessage,
  StartAgentRequest,
  StartAgentResponseData,
  CancelAgentRequest,
  CancelAgentResponseData,
  AgentProgressEvent,
  AgentCompletedEvent,
  AgentFailedEvent,
  GetAgentStatusResponseData,
  ChatRequest,
  ChatResponseData,
  CheckHealthResponseData
} from '../shared/types.js';
import type { DemoStep } from '../background/demoRunner.js';
import { routeInstruction, type CompiledGoal, type AssistantEntityRef } from '../assistant/intentRouter.js';
import {
  createConversationState, recordTurn, mergeVisitedPages, type ConversationState,
} from '../assistant/conversationState.js';
import { composeAnswer, composeClarification, composeConfirmation } from '../assistant/responseComposer.js';
import {
  transcribeWithLocalWhisper, shortenForSpeech, selectLocalVoice,
  transitionVoiceState, type VoiceState,
} from '../assistant/voice.js';
import {
  ChromePopupStorage, type PopupStorageAdapter,
} from './persistence.js';

// ---------------------------------------------------------------------------
// Type Definitions
// ---------------------------------------------------------------------------

export type PopupMode = 'chat' | 'task';

export interface ChatMessage {
  id: string;
  sender: 'user' | 'assistant';
  mode: PopupMode;
  text: string;
  timestamp: number;
  isError?: boolean;
  researchContext?: import('../shared/types.js').ChatResearchContext;
  taskData?: {
    runId: string;
    goal: string;
    status: 'running' | 'completed' | 'failed' | 'cancelled';
    phases: Record<string, { status: 'pending' | 'running' | 'completed' | 'failed' | 'skipped'; message: string }>;
    resultText?: string;
    startedAt?: number;
    durationMs?: number;
    actionCount?: number;
  };
}

// ---------------------------------------------------------------------------
// Dynamic DOM Elements Accessor (Prevents stale node caching in test & live DOM)
// ---------------------------------------------------------------------------

export function getDomElements() {
  return {
    aiStatusPill:     document.getElementById('ai-status-pill') as HTMLElement | null,
    aiStatusText:     document.getElementById('ai-status-text') as HTMLElement | null,
    toggleInspector:  document.getElementById('toggle-inspector-btn') as HTMLButtonElement | null,
    clearChatBtn:     document.getElementById('clear-chat-btn') as HTMLButtonElement | null,
    inspectorDrawer:  document.getElementById('inspector-drawer') as HTMLElement | null,

    modeChatBtn:      document.getElementById('mode-chat-btn') as HTMLButtonElement | null,
    modeTaskBtn:      document.getElementById('mode-task-btn') as HTMLButtonElement | null,
    modeBadge:        document.getElementById('mode-badge') as HTMLElement | null,

    conversationArea: document.getElementById('conversation-area') as HTMLElement | null,
    messagesList:     document.getElementById('messages-list') as HTMLElement | null,
    welcomeCard:      document.getElementById('welcome-card') as HTMLElement | null,
    welcomeDesc:      document.getElementById('welcome-desc') as HTMLElement | null,
    welcomeTags:      document.getElementById('welcome-tags') as HTMLElement | null,
    thinkingIndicator:document.getElementById('thinking-indicator') as HTMLElement | null,
    chatInput:        document.getElementById('chat-input') as HTMLTextAreaElement | null,
    sendBtn:          document.getElementById('send-btn') as HTMLButtonElement | null,
    micBtn:           document.getElementById('mic-btn') as HTMLButtonElement | null,
    voiceCancelBtn:   document.getElementById('voice-cancel-btn') as HTMLButtonElement | null,
    speakerBtn:       document.getElementById('speaker-btn') as HTMLButtonElement | null,
    voiceStatus:      document.getElementById('voice-status') as HTMLElement | null,

    taskInput:        document.getElementById('task-input') as HTMLTextAreaElement | null,
    runAgentBtn:      document.getElementById('run-agent-btn') as HTMLButtonElement | null,
    agentStatusEl:    document.getElementById('agent-status') as HTMLElement | null,
    stepLogEl:        document.getElementById('step-log') as HTMLElement | null,

    pageTitleEl:      document.getElementById('page-title') as HTMLElement | null,
    pageUrlEl:        document.getElementById('page-url') as HTMLElement | null,
    headingCountEl:   document.getElementById('heading-count') as HTMLElement | null,
    errorMessageEl:   document.getElementById('error-message') as HTMLElement | null,
    successMessageEl: document.getElementById('success-message') as HTMLElement | null,
    inspectBtn:       document.getElementById('inspect-btn') as HTMLButtonElement | null,

    logRows: {
      perception:   document.getElementById('log-perception'),
      privacy:      document.getElementById('log-privacy'),
      grounding:    document.getElementById('log-grounding'),
      planning:     document.getElementById('log-planning'),
      execution:    document.getElementById('log-execution'),
      verification: document.getElementById('log-verification')
    } as Record<string, HTMLElement | null>
  };
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let currentMode: PopupMode = 'chat';
/** Null = unified assistant (default). Set only via the advanced override. */
let modeOverride: PopupMode | null = null;
let activeRunId: string | null = null;
let runCounter = 0;
const sessionMessages: ChatMessage[] = [];
const processedTerminalRuns = new Set<string>();
let assistantState: ConversationState = createConversationState();
let pendingCompiled: CompiledGoal | null = null;
/** Cross-page clarification awaiting a route answer; goal is preserved. */
let pendingCrossPageGoal: string | null = null;
let voiceState: VoiceState = 'idle';
let voiceRepliesEnabled = false;
let mediaRecorder: MediaRecorder | null = null;
let mediaStream: MediaStream | null = null;
let recordedChunks: Blob[] = [];
let voiceCancelled = false;
let popupStorage: PopupStorageAdapter = new ChromePopupStorage();
let restoringPersistedChat = false;

export function _setPopupStorageForTesting(storage: PopupStorageAdapter): void {
  popupStorage = storage;
}

function persistChatSoon(): void {
  if (restoringPersistedChat) return;
  void popupStorage.save(sessionMessages, assistantState);
}

/** Restores chat + conversation state saved in chrome.storage.local. */
export async function restorePersistedChat(): Promise<void> {
  const persisted = await popupStorage.load();
  if (!persisted.messages.length && persisted.assistantState.turnCount === 0 &&
      !persisted.assistantState.visitedPages.length) return;
  restoringPersistedChat = true;
  try {
    sessionMessages.length = 0;
    sessionMessages.push(...persisted.messages);
    assistantState = persisted.assistantState;
    const pending = assistantState.pendingGoal;
    if (pending?.route === 'clarify' &&
        /possible places for|couldn't find .* from here/i.test(pending.clarificationQuestion ?? '')) {
      // Cross-page route clarification: resume with answer as route hint.
      pendingCrossPageGoal = pending.original;
      pendingCompiled = null;
    } else {
      pendingCompiled = pending ?? null;
    }
    const els = getDomElements();
    if (els.messagesList) els.messagesList.innerHTML = '';
    if (els.welcomeCard && persisted.messages.length) els.welcomeCard.style.display = 'none';
    for (const msg of persisted.messages) renderMessage(msg);
  } finally {
    restoringPersistedChat = false;
  }
}

/** Clears visible chat, conversation memory, and local storage. */
export async function clearChat(): Promise<void> {
  if (activeRunId) {
    const runId = activeRunId;
    activeRunId = null;
    processedTerminalRuns.add(runId);
    try {
      await sendToBackground<CancelAgentResponseData>(
        MessageType.CANCEL_AGENT_REQUEST,
        { runId } satisfies CancelAgentRequest,
      );
    } catch {
      // Background gone: the run is gone with it.
    }
  }
  sessionMessages.length = 0;
  processedTerminalRuns.clear();
  assistantState = createConversationState();
  pendingCompiled = null;
  pendingCrossPageGoal = null;
  activeRunId = null;
  const els = getDomElements();
  if (els.messagesList) els.messagesList.innerHTML = '';
  if (els.welcomeCard) els.welcomeCard.style.display = '';
  await popupStorage.clear();
}

/**
 * One concise plain-language task outcome. Internal codes, element ids and
 * pipeline jargon never reach the primary message.
 */
export function formatTaskResultText(status: string, message: string, goal = ''): string {
  const clean = (message ?? '')
    .replace(/\b(?:PLAN_FAILED|EXECUTION_FAILED|PERCEPTION_FAILED|NAVIGATION_FAILED|MAX_STEPS_REACHED)\b/g, '')
    .replace(/\belem-\d+\b/g, 'that element')
    .replace(/\s+/g, ' ')
    .trim();
  if (status === 'CANCELLED') return 'Stopped.';
  if (status === 'NEEDS_CLARIFICATION') return clean;
  if (status === 'COMPLETED') {
    if (/^done\b/i.test(clean)) return clean;
    if (/^(opened|clicked|selected)\b/i.test(clean)) {
      return `Done — ${clean.charAt(0).toLowerCase()}${clean.slice(1)}`;
    }
    const detail = clean.replace(/^whole goal verified:\s*/i, '').replace(/\s+and verified$/i, '');
    return detail && !/^(goal|task) (completed|satisfied)/i.test(detail) ? `Done — ${detail}` : 'Done.';
  }
  if (/already open/i.test(clean)) return clean;
  if (/timed out|timeout/i.test(clean)) {
    return "That took too long, so I stopped. Please try again, or tell me the exact section name.";
  }
  if (/does not accept text input|not interactive|no feasible|no actionable|not found/i.test(clean)) {
    return goal
      ? `I couldn't do that on this page. Try naming the exact button or section you want.`
      : "I couldn't do that on this page. Try naming the exact button or section you want.";
  }
  if (status === 'MAX_STEPS_REACHED') {
    return "I stopped before finishing. Tell me the next step and I'll continue.";
  }
  return "I couldn't finish that. Please try again with the exact name of what to open or select.";
}

export function _resetStateForTesting(): void {
  activeRunId = null;
  runCounter = 0;
  sessionMessages.length = 0;
  processedTerminalRuns.clear();
  assistantState = createConversationState();
  pendingCompiled = null;
  pendingCrossPageGoal = null;
  modeOverride = null;
  voiceState = 'idle';
  voiceRepliesEnabled = false;
}

export function getAssistantStateForTesting(): ConversationState {
  return assistantState;
}

// ---------------------------------------------------------------------------
// Mode Switching
// ---------------------------------------------------------------------------

export function setMode(mode: PopupMode): void {
  currentMode = mode;
  modeOverride = mode;
  const els = getDomElements();

  if (mode === 'chat') {
    if (els.modeChatBtn) {
      els.modeChatBtn.classList.add('active');
      els.modeChatBtn.setAttribute('aria-selected', 'true');
    }
    if (els.modeTaskBtn) {
      els.modeTaskBtn.classList.remove('active');
      els.modeTaskBtn.setAttribute('aria-selected', 'false');
    }
    if (els.modeBadge) {
      els.modeBadge.textContent = '💬 Chat Mode';
    }
    if (els.chatInput) {
      els.chatInput.placeholder = 'Ask anything or describe a browser task...';
    }
    if (els.welcomeDesc) {
      els.welcomeDesc.textContent =
        "Ask me questions or give me instructions to interact with the current webpage. I'll understand the page, protect sensitive information, and execute supported tasks locally.";
    }
    if (els.welcomeTags) {
      els.welcomeTags.innerHTML = '';
      els.welcomeTags.style.display = 'none';
    }
  } else {
    if (els.modeTaskBtn) {
      els.modeTaskBtn.classList.add('active');
      els.modeTaskBtn.setAttribute('aria-selected', 'true');
    }
    if (els.modeChatBtn) {
      els.modeChatBtn.classList.remove('active');
      els.modeChatBtn.setAttribute('aria-selected', 'false');
    }
    if (els.modeBadge) {
      els.modeBadge.textContent = '🌐 Browser Task Mode';
    }
    if (els.chatInput) {
      els.chatInput.placeholder = 'Ask anything or describe a browser task...';
    }
    if (els.welcomeDesc) {
      els.welcomeDesc.textContent =
        "Ask me questions or give me instructions to interact with the current webpage. I'll understand the page, protect sensitive information, and execute supported tasks locally.";
    }
    if (els.welcomeTags) {
      els.welcomeTags.innerHTML = '';
      els.welcomeTags.style.display = 'none';
    }
  }
}

function attachSampleTagListeners(): void {
  // Demo suggestion buttons removed per user specification
}

// ---------------------------------------------------------------------------
// Health Check
// ---------------------------------------------------------------------------

export async function checkLocalAiHealth(): Promise<void> {
  const els = getDomElements();
  if (!els.aiStatusPill || !els.aiStatusText) return;

  try {
    const res: ExtensionResponse<CheckHealthResponseData> =
      await sendToBackground<CheckHealthResponseData>(MessageType.CHECK_HEALTH_REQUEST, {});

    if (res.success && res.data?.online) {
      els.aiStatusPill.className = 'status-pill online';
      els.aiStatusPill.title = `Model: ${res.data.model ?? 'qwen2.5-vl-3b'} on ${res.data.host ?? '127.0.0.1'}:${res.data.port ?? 8080}`;
      els.aiStatusText.textContent = 'Local AI: Online';
    } else {
      els.aiStatusPill.className = 'status-pill offline';
      els.aiStatusPill.title = 'Local llama-server is unreachable on 127.0.0.1:8080';
      els.aiStatusText.textContent = 'Local AI: Offline';
    }
  } catch {
    els.aiStatusPill.className = 'status-pill offline';
    els.aiStatusText.textContent = 'Local AI: Offline';
  }
}

// ---------------------------------------------------------------------------
// Rendering Messages
// ---------------------------------------------------------------------------

function scrollToBottom(): void {
  const els = getDomElements();
  if (els.conversationArea) {
    els.conversationArea.scrollTop = els.conversationArea.scrollHeight;
  }
}

function renderMessage(msg: ChatMessage): void {
  const els = getDomElements();
  if (!els.messagesList) return;

  const wrapper = document.createElement('div');
  wrapper.className = `message-wrapper ${msg.sender}`;
  wrapper.id = `msg-${msg.id}`;

  const timeStr = new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  if (msg.sender === 'user') {
    wrapper.innerHTML = `
      <div class="bubble">${escapeHtml(msg.text)}</div>
      <div class="message-meta">${timeStr} · ${msg.mode === 'task' ? '🌐 Task' : '💬 Chat'}</div>
    `;
  } else {
    if (msg.taskData) {
      wrapper.innerHTML = renderTaskCardHtml(msg.taskData, timeStr);
    } else {
      const errorClass = msg.isError ? ' error' : '';
      const researchMeta = msg.researchContext?.searchedQuery
        ? ` · Researched "${escapeHtml(msg.researchContext.searchedQuery)}"`
        : '';
      wrapper.innerHTML = `
        <div class="bubble${errorClass}">${formatAssistantText(msg.text)}</div>
        <div class="message-meta">NexVision AI · ${timeStr}${researchMeta}</div>
      `;
    }
  }

  els.messagesList.appendChild(wrapper);
  if (msg.taskData) {
    const card = wrapper.querySelector('.task-card') as HTMLElement | null;
    if (card) syncStopButton(card, msg.taskData);
  }
  scrollToBottom();
  persistChatSoon();
}

function taskBadgeText(status: NonNullable<ChatMessage['taskData']>['status']): string {
  return status === 'completed' ? 'Completed'
    : status === 'failed' ? 'Failed'
    : status === 'cancelled' ? 'Stopped'
    : 'Running';
}

/** Adds/removes the Stop button on a task card to match its status. */
function syncStopButton(card: HTMLElement, taskData: NonNullable<ChatMessage['taskData']>): void {
  let btn = card.querySelector('.task-stop-btn') as HTMLButtonElement | null;
  if (taskData.status !== 'running') {
    btn?.remove();
    return;
  }
  if (!btn) {
    btn = document.createElement('button');
    btn.className = 'task-stop-btn';
    btn.type = 'button';
    btn.textContent = 'Stop';
    btn.title = 'Stop this task';
    const header = card.querySelector('.task-card-header');
    if (header) header.appendChild(btn);
    else card.appendChild(btn);
  }
  btn.setAttribute('data-stop-run-id', taskData.runId);
  if (!btn.dataset.stopBound) {
    btn.dataset.stopBound = 'true';
    btn.addEventListener('click', () => {
      const runId = btn?.getAttribute('data-stop-run-id') ?? undefined;
      void stopActiveTask(runId);
    });
  }
}

function renderTaskCardHtml(taskData: NonNullable<ChatMessage['taskData']>, timeStr: string): string {
  const badgeClass = taskData.status;
  const badgeText = taskBadgeText(taskData.status);
  const stopButtonHtml = taskData.status === 'running'
    ? `<button type="button" class="task-stop-btn" data-stop-run-id="${escapeHtml(taskData.runId)}" title="Stop this task">Stop</button>`
    : '';

  const phases = ['perception', 'privacy', 'grounding', 'planning', 'execution', 'verification'] as const;
  const stepLabels: Record<string, string> = {
    perception: 'DOM Perception',
    privacy: 'Privacy Sanitization',
    grounding: 'Element Grounding',
    planning: 'Task Planning',
    execution: 'Validated Execution',
    verification: 'Postcondition Verification'
  };

  const stepsHtml = phases.map(phase => {
    const data = taskData.phases[phase] || { status: 'pending', message: '—' };
    const indicatorHtml =
      data.status === 'completed' ? '✓' :
      data.status === 'failed' ? '✕' :
      data.status === 'skipped' ? '↷' :
      data.status === 'running' ? '<span class="step-spinner" aria-label="Running"></span>' : '○';

    return `
      <div class="pipeline-step ${data.status}" id="card-step-${phase}" data-phase="${phase}">
        <div class="step-left">
          <span class="step-indicator">${indicatorHtml}</span>
          <span>${stepLabels[phase]}</span>
        </div>
        <span class="step-message" title="${escapeHtml(data.message)}">${escapeHtml(data.message)}</span>
      </div>
    `;
  }).join('');

  const resultMessageHtml = taskData.resultText
    ? `<div class="task-result-message">${escapeHtml(taskData.resultText)}</div>`
    : '';

  return `
    <div class="task-card" id="task-card-${taskData.runId}" data-run-id="${taskData.runId}">
      <div class="task-card-header">
        <div class="task-card-title">
          <span>🌐</span> Task: "${escapeHtml(taskData.goal)}"
        </div>
        <span class="task-badge ${badgeClass}" id="card-badge-${taskData.runId}">${badgeText}</span>
        ${stopButtonHtml}
      </div>
      <div class="task-pipeline">
        ${stepsHtml}
      </div>
      ${resultMessageHtml}
    </div>
    <div class="message-meta">NexVision Agent · ${timeStr}</div>
  `;
}

function updateTaskCardInDom(taskData: NonNullable<ChatMessage['taskData']>): void {
  // Strict lookup by runId only: a stale event must never repaint a
  // different (newer) task's card.
  let card = document.getElementById(`task-card-${taskData.runId}`);
  if (!card) {
    card = document.querySelector(`.task-card[data-run-id="${taskData.runId}"]`);
  }
  if (!card) return;

  const badge = card.querySelector('.task-badge') as HTMLElement | null;
  if (badge) {
    badge.className = `task-badge ${taskData.status}`;
    badge.textContent = taskBadgeText(taskData.status);
  }
  syncStopButton(card, taskData);

  const phases = ['perception', 'privacy', 'grounding', 'planning', 'execution', 'verification'] as const;
  for (const phase of phases) {
    const stepEl = (card.querySelector(`[data-phase="${phase}"]`) || card.querySelector(`#card-step-${phase}`)) as HTMLElement | null;
    const data = taskData.phases[phase];
    if (stepEl && data) {
      stepEl.className = `pipeline-step ${data.status}`;
      stepEl.setAttribute('data-phase', phase);
      const indicator = stepEl.querySelector('.step-indicator');
      if (indicator) {
        indicator.innerHTML =
          data.status === 'completed' ? '✓' :
          data.status === 'failed' ? '✕' :
          data.status === 'skipped' ? '↷' :
          data.status === 'running' ? '<span class="step-spinner" aria-label="Running"></span>' : '○';
      }
      const msg = stepEl.querySelector('.step-message');
      if (msg) {
        msg.textContent = data.message;
        msg.setAttribute('title', data.message);
      }
    }
  }

  if (taskData.resultText) {
    let resultEl = card.querySelector('.task-result-message') as HTMLElement | null;
    if (!resultEl) {
      resultEl = document.createElement('div');
      resultEl.className = 'task-result-message';
      card.appendChild(resultEl);
    }
    resultEl.textContent = taskData.resultText;
  }
  persistChatSoon();
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function formatAssistantText(text: string): string {
  return escapeHtml(text).replace(/\n/g, '<br/>');
}

// ---------------------------------------------------------------------------
// Chat Submission Handler
// ---------------------------------------------------------------------------

export async function submitChatMessage(text: string, displayText?: string): Promise<void> {
  const userText = text.trim();
  if (!userText) return;
  // A new instruction interrupts a running task before starting.
  await interruptActiveTask();

  const els = getDomElements();

  const userMsg: ChatMessage = {
    id: `user-${Date.now()}`,
    sender: 'user',
    mode: 'chat',
    text: displayText?.trim() || userText,
    timestamp: Date.now()
  };
  sessionMessages.push(userMsg);
  renderMessage(userMsg);

  if (els.chatInput) els.chatInput.value = '';

  let tabId: number | undefined;
  let windowId: number | undefined;
  let initialThinking = 'Thinking';

  if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
    try {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (activeTab) {
        tabId = activeTab.id;
        windowId = activeTab.windowId;
        if (activeTab.url) {
          try {
            const host = new URL(activeTab.url).hostname.replace(/^www\./, '');
            const isDiscovery = /\b(?:best|laptop|phone|buy|search|price|under|cheap|cost|item|product)\b/i.test(userText);
            if (host && isDiscovery) {
              initialThinking = `Searching ${host}...`;
            } else if (host) {
              initialThinking = `Analyzing ${host}...`;
            }
          } catch {
            // URL parse fallback
          }
        }
      }
    } catch {
      // Fallback tab query will be executed in service-worker
    }
  }

  setThinking(true, initialThinking);

  const history = sessionMessages
    .filter(m => m.mode === 'chat' && !m.isError)
    .slice(-6)
    .map(m => ({
      role: m.sender,
      content: m.text
    }));

  try {
    const res: ExtensionResponse<ChatResponseData> =
      await sendToBackground<ChatResponseData>(MessageType.CHAT_REQUEST, {
        message: userText,
        history,
        tabId,
        windowId
      } satisfies ChatRequest);

    setThinking(false);

    if (res.success && res.data?.reply) {
      const composed = composeAnswer(res.data.reply, undefined, {
        detailRequested: /\b(detail|details|explain|elaborate|in depth|more about|why|how does|how do)\b/i.test(userText),
      });
      const assistantMsg: ChatMessage = {
        id: `asst-${Date.now()}`,
        sender: 'assistant',
        mode: 'chat',
        text: composed.text,
        timestamp: Date.now(),
        researchContext: res.data.researchContext
      };
      sessionMessages.push(assistantMsg);
      renderMessage(assistantMsg);
      assistantState = recordTurn(assistantState, {
        user: displayText?.trim() || userText,
        assistant: composed.text,
        entities: extractEntitiesFromResearch(res.data.researchContext),
      });
      speakSummary(composed.voiceText);
    } else {
      const errorMsg: ChatMessage = {
        id: `asst-err-${Date.now()}`,
        sender: 'assistant',
        mode: 'chat',
        text: `⚠️ Local Model Error: ${res.error || 'Failed to generate response. Is llama-server running on 127.0.0.1:8080?'}`,
        timestamp: Date.now(),
        isError: true
      };
      sessionMessages.push(errorMsg);
      renderMessage(errorMsg);
    }
  } catch (err) {
    setThinking(false);
    const errorMsg: ChatMessage = {
      id: `asst-err-${Date.now()}`,
      sender: 'assistant',
      mode: 'chat',
      text: `⚠️ Connection Error: ${err instanceof Error ? err.message : 'Failed to reach background service'}`,
      timestamp: Date.now(),
      isError: true
    };
    sessionMessages.push(errorMsg);
    renderMessage(errorMsg);
  }
}

function setThinking(active: boolean, statusText?: string): void {
  const els = getDomElements();
  if (els.thinkingIndicator) {
    els.thinkingIndicator.style.display = active ? 'flex' : 'none';
    const textSpan = els.thinkingIndicator.querySelector('span');
    if (textSpan) {
      textSpan.textContent = active ? (statusText || 'Thinking') : 'Thinking';
    }
  }
  if (els.sendBtn) els.sendBtn.disabled = active;
  if (els.chatInput) els.chatInput.disabled = active;
  if (active) scrollToBottom();
  else if (els.chatInput) els.chatInput.focus();
}

// ---------------------------------------------------------------------------
// Browser Task Submission Handler
// ---------------------------------------------------------------------------

/** Route-scoring context from conversation memory + recent messages. */
function routeContextTerms(): string[] {
  const stop = new Set(['the', 'and', 'for', 'with', 'this', 'that', 'page', 'open', 'section', 'wala', 'kholo']);
  const texts = [
    assistantState.sessionGoal ?? '',
    ...assistantState.entities.map((e) => e.title),
    ...assistantState.completedSteps,
    ...assistantState.visitedPages.map((p) => p.title ?? ''),
    ...sessionMessages.slice(-6).map((m) => m.text),
  ];
  const terms = new Set<string>();
  for (const text of texts) {
    for (const term of text.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/)) {
      if (term.length >= 3 && !stop.has(term)) terms.add(term);
      if (terms.size >= 40) return [...terms];
    }
  }
  return [...terms];
}

/**
 * Input stays enabled while a task runs: sending a new instruction
 * interrupts the current task instead of being blocked by it.
 */
function setTaskControlsRunning(running: boolean): void {
  const els = getDomElements();
  if (els.sendBtn) els.sendBtn.disabled = false;
  if (els.chatInput) els.chatInput.disabled = false;
  if (els.runAgentBtn) {
    els.runAgentBtn.disabled = false;
    els.runAgentBtn.textContent = running ? '⏳ Running…' : '▶ Run Agent';
  }
}

/** Marks a task card stopped locally (plain "Stopped." outcome). */
function markTaskStopped(runId: string, resultText = 'Stopped.'): void {
  const msg = sessionMessages.find(m => m.taskData?.runId === runId);
  if (msg?.taskData && msg.taskData.status === 'running') {
    msg.taskData.status = 'cancelled';
    msg.taskData.resultText = resultText;
    for (const phase of Object.keys(msg.taskData.phases)) {
      const data = msg.taskData.phases[phase];
      if (data?.status === 'running') {
        msg.taskData.phases[phase] = { status: 'skipped', message: 'Stopped' };
      }
    }
    updateTaskCardInDom(msg.taskData);
  }
  if (activeRunId === runId) activeRunId = null;
  processedTerminalRuns.add(runId);
  setTaskControlsRunning(false);
  setAgentStatus(resultText, 'info');
  persistChatSoon();
}

/**
 * Stop button / "stop" instruction: cancel the active run in the
 * background and settle its card as Stopped immediately. The background
 * aborts perception/planning/execution/navigation via the run's signal;
 * its late terminal event is ignored for this card (already settled).
 */
export async function stopActiveTask(
  runId?: string,
  resultText = 'Stopped.',
): Promise<boolean> {
  const targetRunId = runId ?? activeRunId ?? undefined;
  if (!targetRunId) return false;
  const wasActive = activeRunId === targetRunId;
  markTaskStopped(targetRunId, resultText);
  try {
    await sendToBackground<CancelAgentResponseData>(
      MessageType.CANCEL_AGENT_REQUEST,
      { runId: targetRunId } satisfies CancelAgentRequest,
    );
  } catch {
    // Background unreachable (service worker restarted): the run is gone,
    // and the card already reads Stopped instead of eternal Running.
  }
  return wasActive;
}

/**
 * New-instruction interruption: cancel the running task first, then let
 * the caller start the new instruction. Single active task invariant.
 */
async function interruptActiveTask(): Promise<void> {
  if (!activeRunId) return;
  await stopActiveTask(activeRunId, 'Stopped previous task.');
}

export async function submitTask(
  goalDescription: string,
  displayText?: string,
  routeHint?: string,
): Promise<void> {
  const goal = goalDescription.trim() || 'Search for laptops under ₹50,000';
  // New instruction while a task is running: stop it first, then start.
  await interruptActiveTask();
  const els = getDomElements();

  if (els.taskInput) els.taskInput.value = goal;

  const userMsg: ChatMessage = {
    id: `user-${Date.now()}`,
    sender: 'user',
    mode: 'task',
    text: displayText?.trim() || goal,
    timestamp: Date.now()
  };
  sessionMessages.push(userMsg);
  renderMessage(userMsg);

  if (els.chatInput) els.chatInput.value = '';

  const runId = `agent-run-${Date.now()}-${++runCounter}`;
  activeRunId = runId;

  const taskMsg: ChatMessage = {
    id: `task-${Date.now()}`,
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
        perception: { status: 'running', message: 'Analyzing webpage structure…' },
        privacy: { status: 'pending', message: 'Checking sensitive information…' },
        grounding: { status: 'pending', message: 'Identifying the target element…' },
        planning: { status: 'pending', message: 'Preparing browser actions…' },
        execution: { status: 'pending', message: 'Executing validated action…' },
        verification: { status: 'pending', message: 'Verifying the final result…' }
      }
    }
  };
  sessionMessages.push(taskMsg);
  renderMessage(taskMsg);

  setTaskControlsRunning(true);
  if (els.stepLogEl) els.stepLogEl.classList.add('visible');
  resetStepLog();
  setAgentStatus('Starting agent…', 'info');

  try {
    let activeTab: chrome.tabs.Tab | undefined;
    if (typeof chrome !== 'undefined' && typeof chrome.tabs?.query === 'function') {
      try {
        const [tab] = await chrome.tabs.query({
          active: true,
          currentWindow: true
        });
        activeTab = tab;
      } catch {
        // Fallback handled safely by service worker
      }
    }

    const response: ExtensionResponse<StartAgentResponseData> =
      await sendToBackground<StartAgentResponseData>(
        MessageType.START_AGENT_REQUEST,
        {
          goalDescription: goal,
          tabId: activeTab?.id,
          windowId: activeTab?.windowId,
          runId,
          contextTerms: routeContextTerms(),
          ...(routeHint ? { routeHint } : {}),
          visitedPages: assistantState.visitedPages,
        } satisfies StartAgentRequest
      );

    if (!response.success || !response.data) {
      // Already stopped locally (Stop pressed before the ack): keep Stopped.
      if (taskMsg.taskData && taskMsg.taskData.status !== 'running') return;
      const err = response.error ?? 'Failed to start agent';
      if (taskMsg.taskData) {
        taskMsg.taskData.status = 'failed';
        taskMsg.taskData.resultText = `Failed to start: ${err}`;
        updateTaskCardInDom(taskMsg.taskData);
      }
      if (activeRunId === runId) {
        activeRunId = null;
        setAgentStatus(`Error: ${err}`, 'error');
        setRowStatus('perception', 'err', err);
        setTaskControlsRunning(false);
      }
      return;
    }

    if (response.data.runId && response.data.runId !== runId &&
        taskMsg.taskData?.status === 'running') {
      const oldRunId = runId;
      if (activeRunId === runId) activeRunId = response.data.runId;
      taskMsg.taskData.runId = response.data.runId;
      const card = document.getElementById(`task-card-${oldRunId}`);
      if (card) {
        card.id = `task-card-${response.data.runId}`;
        card.setAttribute('data-run-id', response.data.runId);
        syncStopButton(card, taskMsg.taskData);
      }
    }
    if (activeRunId === taskMsg.taskData?.runId) {
      setAgentStatus('Agent running — please wait…', 'info');
    }
  } catch (err) {
    if (taskMsg.taskData && taskMsg.taskData.status !== 'running') return;
    const errorMsg = err instanceof Error ? err.message : 'Unknown error';
    if (taskMsg.taskData) {
      taskMsg.taskData.status = 'failed';
      taskMsg.taskData.resultText = `Error: ${errorMsg}`;
      updateTaskCardInDom(taskMsg.taskData);
    }
    if (activeRunId === runId) {
      activeRunId = null;
      setAgentStatus(`Error: ${errorMsg}`, 'error');
      setTaskControlsRunning(false);
    }
  }
}

// ---------------------------------------------------------------------------
// Send Button Dispatcher
// ---------------------------------------------------------------------------

function renderAssistantNote(text: string): void {
  const msg: ChatMessage = {
    id: `asst-${Date.now()}`,
    sender: 'assistant',
    mode: 'chat',
    text,
    timestamp: Date.now()
  };
  sessionMessages.push(msg);
  renderMessage(msg);
}

function renderUserNote(text: string): void {
  const msg: ChatMessage = {
    id: `user-${Date.now()}`,
    sender: 'user',
    mode: 'chat',
    text,
    timestamp: Date.now()
  };
  sessionMessages.push(msg);
  renderMessage(msg);
  const els = getDomElements();
  if (els.chatInput) els.chatInput.value = '';
}

function extractEntitiesFromResearch(
  context: ChatMessage['researchContext'],
): AssistantEntityRef[] {
  if (!context) return [];
  const entities = new Map<string, AssistantEntityRef>();
  for (const fact of context.verifiedFacts ?? []) {
    const title = fact.entityName?.trim();
    if (!title) continue;
    const existing = entities.get(title);
    const price = fact.field === 'price'
      ? Number(fact.value.replace(/[^\d.]/g, ''))
      : undefined;
    entities.set(title, {
      id: existing?.id ?? `entity-${entities.size + 1}`,
      title,
      price: price && Number.isFinite(price) ? price : existing?.price,
      url: fact.sourceUrl || existing?.url,
      timestamp: fact.timestamp ?? existing?.timestamp,
    });
  }
  for (const source of context.sourcesVisited ?? []) {
    if (source.title && !entities.has(source.title)) {
      entities.set(source.title, {
        id: `entity-${entities.size + 1}`,
        title: source.title,
        url: source.url,
      });
    }
  }
  return [...entities.values()];
}

function dispatchCompiled(compiled: CompiledGoal, displayText: string): void {
  assistantState = recordTurn(assistantState, { user: displayText, compiled });
  if (compiled.route === 'act') {
    submitTask(compiled.goal, displayText);
  } else {
    submitChatMessage(compiled.goal, displayText);
  }
}

/**
 * Unified assistant entry point: the user never has to pick Chat vs Task.
 * Clarify/confirm turns preserve the pending goal; advanced mode buttons
 * remain an explicit override only.
 */
export function handleUnifiedInstruction(rawText: string): void {
  const text = rawText.trim();
  if (!text) return;

  // Standalone stop command: cancel the running task, start nothing new.
  if (/^(stop|cancel|roko|ruk jao|band karo|stop karo)[.!]?$/i.test(text)) {
    renderUserNote(text);
    if (activeRunId) {
      void stopActiveTask(activeRunId);
    } else {
      renderAssistantNote('Nothing is running.');
    }
    return;
  }

  // Answering a cross-page route clarification? Resume the preserved
  // goal with the answer as a route hint.
  if (pendingCrossPageGoal) {
    const goal = pendingCrossPageGoal;
    pendingCrossPageGoal = null;
    assistantState = recordTurn(assistantState, { user: text });
    submitTask(goal, text, text);
    return;
  }

  // Answering a confirmation?
  if (pendingCompiled?.route === 'confirm') {
    const pending = pendingCompiled;
    pendingCompiled = null;
    renderUserNote(text);
    if (/^(yes|yeah|yep|ok|okay|haan|ha|go ahead|do it|confirm)\b/i.test(text)) {
      dispatchCompiled({ ...pending, route: 'act', requiresConfirmation: false }, pending.original);
    } else {
      assistantState = recordTurn(assistantState, { user: text });
      renderAssistantNote('Okay, I will not do that.');
      speakSummary('Okay, I will not do that.');
    }
    return;
  }

  // Answering a clarification? Combine with the original instruction.
  let effectiveText = text;
  if (pendingCompiled?.route === 'clarify') {
    effectiveText = `${pendingCompiled.original} ${text}`;
    pendingCompiled = null;
  }

  const compiled = routeInstruction(effectiveText, {
    entities: assistantState.entities,
    sessionGoal: assistantState.sessionGoal,
    preferences: assistantState.preferences,
  });

  if (compiled.route === 'clarify') {
    pendingCompiled = compiled;
    assistantState = recordTurn(assistantState, { user: text, compiled });
    renderUserNote(text);
    const question = composeClarification(
      compiled.clarificationQuestion ?? 'Could you tell me a little more?',
    );
    renderAssistantNote(question.text);
    speakSummary(question.voiceText);
    return;
  }
  if (compiled.route === 'confirm') {
    pendingCompiled = compiled;
    assistantState = recordTurn(assistantState, { user: text, compiled });
    renderUserNote(text);
    const prompt = composeConfirmation(compiled.original);
    renderAssistantNote(prompt.text);
    speakSummary(prompt.voiceText);
    return;
  }

  // Advanced override: respect an explicit Chat/Task choice, except that the
  // confirmation gate above always applies.
  if (modeOverride === 'chat') {
    assistantState = recordTurn(assistantState, { user: text, compiled });
    submitChatMessage(text, text);
    return;
  }
  if (modeOverride === 'task') {
    assistantState = recordTurn(assistantState, { user: text, compiled });
    submitTask(text, text);
    return;
  }
  dispatchCompiled(compiled, text);
}

export function handleSend(): void {
  const els = getDomElements();
  if (!els.chatInput) return;
  const text = els.chatInput.value.trim();
  if (!text) return;
  handleUnifiedInstruction(text);
}

// ---------------------------------------------------------------------------
// Local voice: push-to-talk -> local whisper.cpp -> editable transcript.
// Audio never leaves this device; TTS uses local system voices only.
// ---------------------------------------------------------------------------

function setVoiceStatus(text: string): void {
  const els = getDomElements();
  if (els.voiceStatus) els.voiceStatus.textContent = text;
  if (els.micBtn) {
    els.micBtn.classList.toggle('listening', voiceState === 'listening');
    els.micBtn.setAttribute('aria-pressed', voiceState === 'listening' ? 'true' : 'false');
    els.micBtn.title = voiceState === 'listening'
      ? 'Stop recording'
      : 'Speak (local voice, stays on this device)';
  }
  if (els.voiceCancelBtn) {
    els.voiceCancelBtn.style.display =
      voiceState === 'listening' || voiceState === 'transcribing' ? '' : 'none';
  }
}

export function speakSummary(text: string): void {
  if (!voiceRepliesEnabled) return;
  if (typeof speechSynthesis === 'undefined' || typeof SpeechSynthesisUtterance === 'undefined') return;
  const spoken = shortenForSpeech(text);
  if (!spoken) return;
  speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(spoken);
  const voice = selectLocalVoice(speechSynthesis.getVoices());
  if (voice) utterance.voice = voice;
  voiceState = transitionVoiceState(voiceState, 'start_speaking');
  utterance.onend = () => {
    voiceState = transitionVoiceState(voiceState, 'stop_speaking');
    setVoiceStatus('');
  };
  speechSynthesis.speak(utterance);
}

function stopSpeaking(): void {
  if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
  voiceState = transitionVoiceState(voiceState, 'stop_speaking');
}

export async function toggleVoiceRecording(): Promise<void> {
  if (voiceState === 'listening') {
    mediaRecorder?.stop();
    return;
  }
  if (voiceState === 'transcribing') return;
  stopSpeaking();
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    voiceState = 'error';
    setVoiceStatus('Microphone recording is not available here. Please type instead.');
    return;
  }
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    voiceState = 'error';
    setVoiceStatus('Microphone permission was denied. Please type instead.');
    return;
  }
  recordedChunks = [];
  voiceCancelled = false;
  mediaRecorder = new MediaRecorder(mediaStream);
  mediaRecorder.ondataavailable = (event) => {
    if (event.data.size > 0) recordedChunks.push(event.data);
  };
  mediaRecorder.onstop = async () => {
    mediaStream?.getTracks().forEach((track) => track.stop());
    mediaStream = null;
    if (voiceCancelled) {
      voiceState = 'idle';
      setVoiceStatus('Voice cancelled.');
      return;
    }
    voiceState = transitionVoiceState(voiceState, 'stop_listening');
    setVoiceStatus('Transcribing locally…');
    try {
      const transcript = await transcribeWithLocalWhisper(
        new Blob(recordedChunks, { type: mediaRecorder?.mimeType || 'audio/webm' }),
      );
      voiceState = transitionVoiceState(voiceState, 'transcript_ready');
      const els = getDomElements();
      if (els.chatInput) {
        // Show the transcript for review/editing; never auto-send voice input.
        els.chatInput.value = transcript;
        els.chatInput.focus();
      }
      voiceRepliesEnabled = true;
      updateSpeakerButton();
      setVoiceStatus(`Heard: "${transcript}" — check it, then press Send.`);
    } catch (err) {
      voiceState = 'error';
      setVoiceStatus(err instanceof Error ? err.message : 'Local voice transcription failed.');
    }
  };
  mediaRecorder.start();
  voiceState = transitionVoiceState(voiceState, 'start_listening');
  setVoiceStatus('Listening… click the mic again to stop. Audio stays on this device.');
}

export function cancelVoice(): void {
  voiceCancelled = true;
  if (voiceState === 'listening') {
    mediaRecorder?.stop();
  } else {
    voiceState = 'idle';
    setVoiceStatus('Voice cancelled.');
  }
  stopSpeaking();
}

function updateSpeakerButton(): void {
  const els = getDomElements();
  if (els.speakerBtn) {
    els.speakerBtn.setAttribute('aria-pressed', voiceRepliesEnabled ? 'true' : 'false');
    els.speakerBtn.classList.toggle('active', voiceRepliesEnabled);
    els.speakerBtn.title = voiceRepliesEnabled
      ? 'Voice replies on (local voices only) — click to mute'
      : 'Voice replies off — click to hear short spoken answers';
  }
}

export function toggleVoiceReplies(): void {
  voiceRepliesEnabled = !voiceRepliesEnabled;
  if (!voiceRepliesEnabled) stopSpeaking();
  updateSpeakerButton();
  setVoiceStatus(voiceRepliesEnabled ? 'Voice replies on.' : 'Voice replies off.');
}

// ---------------------------------------------------------------------------
// Legacy Step Log & Agent Event Handlers (Preserved for compatibility)
// ---------------------------------------------------------------------------

type RowStatus = 'pending' | 'ok' | 'err';

function setRowStatus(key: string, status: RowStatus, detail: string): void {
  const els = getDomElements();
  const row = els.logRows[key];
  if (!row) return;
  row.className = `step-row ${status}`;
  const detailEl = row.querySelector('.step-detail');
  if (detailEl) detailEl.textContent = detail;
}

function resetStepLog(): void {
  const els = getDomElements();
  for (const key of Object.keys(els.logRows)) {
    setRowStatus(key, 'pending', '—');
  }
}

function setAgentStatus(text: string, kind: 'success' | 'error' | 'info'): void {
  const els = getDomElements();
  if (!els.agentStatusEl) return;
  els.agentStatusEl.textContent = text;
  els.agentStatusEl.className = `agent-status visible ${kind}`;
}

function renderSteps(steps: readonly DemoStep[]): void {
  let totalElements = 0;
  let totalInteractive = 0;
  let totalVisualObs = 0;
  let totalPrivacyFindings = 0;
  let lastPlanStatus = '';
  let lastRationale = '';
  let lastActionType = '';
  let lastExecSuccess: boolean | undefined;
  let lastExecReason = '';

  for (const step of steps) {
    const p = step.perception;
    totalElements = Math.max(totalElements, p.elementCount);
    totalInteractive = Math.max(totalInteractive, p.interactiveCount);
    totalVisualObs += p.visualObservationCount;
    totalPrivacyFindings += p.privacyFindingCount;
    lastPlanStatus = step.plan.status;
    lastRationale = step.plan.rationale ?? '';
    lastActionType = step.plan.actionType ?? '';
    if (step.execution !== undefined) {
      lastExecSuccess = step.execution.success;
      lastExecReason = step.execution.reason ?? '';
    }
  }

  const visionNote = totalVisualObs > 0
    ? `${totalVisualObs} visual obs`
    : `DOM-only (no llama-server)`;

  setRowStatus(
    'perception', 'ok',
    `${totalElements} elements, ${totalInteractive} interactive · ${visionNote}`
  );

  setRowStatus(
    'privacy', totalPrivacyFindings > 0 ? 'ok' : 'ok',
    totalPrivacyFindings > 0
      ? `${totalPrivacyFindings} finding(s) redacted ✓`
      : 'No PII detected'
  );

  setRowStatus(
    'grounding', 'ok',
    totalInteractive > 0 ? `${totalInteractive} targets resolved` : 'No targets'
  );

  setRowStatus(
    'planning',
    lastPlanStatus === 'ACTION' ? 'ok' :
    lastPlanStatus === 'COMPLETED' ? 'ok' : 'err',
    lastPlanStatus === 'ACTION'
      ? `${lastActionType} → ${lastRationale}`
      : lastPlanStatus === 'COMPLETED'
      ? `Completed — ${lastRationale}`
      : `Failed — ${lastRationale}`
  );

  if (lastExecSuccess !== undefined) {
    setRowStatus(
      'execution',
      lastExecSuccess ? 'ok' : 'err',
      lastExecSuccess
        ? `${lastActionType} executed ✓`
        : `Failed: ${lastExecReason}`
    );
    setRowStatus(
      'verification',
      lastExecSuccess ? 'ok' : 'err',
      lastExecSuccess
        ? `Page interaction confirmed (step ${steps.length})`
        : 'Not reached'
    );
  } else {
    setRowStatus('execution', 'pending', 'Not executed');
    setRowStatus('verification', 'pending', 'Not reached');
  }
}

export function handleProgress(event: AgentProgressEvent): void {
  // Stale-event guard: progress only ever applies to the active run's own
  // card. A superseded run's late progress is ignored, never adopted.
  const progressMsg = sessionMessages.find(m => m.taskData?.runId === event.runId);
  if (!progressMsg?.taskData || progressMsg.taskData.status !== 'running') return;
  if (activeRunId && activeRunId !== event.runId) return;
  if (!activeRunId) activeRunId = event.runId;

  // Update legacy step-log if elements exist
  switch (event.phase) {
    case 'perception':
      if (event.status === 'running') {
        setRowStatus('perception', 'pending', event.message);
      } else if (event.status === 'completed') {
        const obs = (event.data?.visualObservationCount ?? 0) > 0
          ? `${event.data?.visualObservationCount} visual obs`
          : 'DOM-only (no llama-server)';
        setRowStatus(
          'perception',
          'ok',
          `${event.data?.elementCount ?? 0} elements, ${event.data?.interactiveCount ?? 0} interactive · ${obs}`
        );
      } else {
        setRowStatus('perception', 'err', event.message);
      }
      break;

    case 'privacy':
      setRowStatus('privacy', event.status === 'completed' ? 'ok' : 'err', event.message);
      break;

    case 'grounding':
      setRowStatus('grounding', event.status === 'completed' ? 'ok' : 'err', event.message);
      break;

    case 'planning':
      if (event.status === 'running') {
        setRowStatus('planning', 'pending', event.message);
      } else if (event.status === 'completed') {
        setRowStatus('planning', 'ok', event.message);
      } else {
        setRowStatus('planning', 'err', event.message);
      }
      break;

    case 'execution':
      setRowStatus('execution', event.status === 'completed' ? 'ok' : (event.status === 'running' ? 'pending' : 'err'), event.message);
      break;

    case 'verification':
      setRowStatus('verification', event.status === 'completed' ? 'ok' : 'err', event.message);
      break;
  }

  const activeMsg = progressMsg;
  if (!activeMsg.taskData) return;

  // If a subsequent step (>0) starts perception, reset downstream steps for that step
  if (event.stepIndex > 0 && event.phase === 'perception' && event.status === 'running') {
    activeMsg.taskData.phases.planning = { status: 'pending', message: 'Preparing next action…' };
    activeMsg.taskData.phases.execution = { status: 'pending', message: 'Pending next action…' };
    activeMsg.taskData.phases.verification = { status: 'pending', message: 'Awaiting next verification…' };
  }

  const stepPrefix = (event.stepIndex > 0) ? `[Step ${event.stepIndex + 1}] ` : '';
  const plainPhaseMessage = event.status === 'failed'
    ? (event.phase === 'planning' ? "Couldn't prepare that action"
      : event.phase === 'perception' ? "Couldn't read this page"
      : event.phase === 'execution' ? "That action didn't work"
      : event.phase === 'verification' ? "Couldn't confirm the result"
      : "Something went wrong")
    : event.message;
  const displayMsg = `${stepPrefix}${plainPhaseMessage}`;

  activeMsg.taskData.phases[event.phase] = {
    status: event.status === 'completed' ? 'completed' : (event.status === 'failed' ? 'failed' : 'running'),
    message: displayMsg
  };

  updateTaskCardInDom(activeMsg.taskData);
}

export function handleCompleted(event: AgentCompletedEvent): void {
  if (processedTerminalRuns.has(event.runId)) return;
  processedTerminalRuns.add(event.runId);

  // Strict runId matching: a stale terminal event settles only its own
  // card and never touches the newer active task or its controls.
  const activeMsg = sessionMessages.find(m => m.taskData?.runId === event.runId);
  const wasActive = activeRunId === event.runId;
  if (wasActive) activeRunId = null;
  if (!activeMsg?.taskData && !wasActive) return;

  if (wasActive && event.result.steps && event.result.steps.length > 0) {
    renderSteps(event.result.steps);
  }

  const isCompleted = event.result.status === 'COMPLETED';
  const isCancelled = event.result.status === 'CANCELLED';
  if (event.result.visitedPages?.length) {
    assistantState = mergeVisitedPages(assistantState, event.result.visitedPages);
  }
  if (event.result.status === 'NEEDS_CLARIFICATION' && wasActive) {
    pendingCrossPageGoal = activeMsg?.taskData?.goal ?? null;
    if (pendingCrossPageGoal) {
      // Persist the pending goal so the answer resumes it after reopen.
      assistantState = recordTurn(assistantState, {
        user: pendingCrossPageGoal,
        compiled: {
          original: pendingCrossPageGoal,
          normalized: pendingCrossPageGoal.toLowerCase(),
          route: 'clarify',
          goal: pendingCrossPageGoal,
          constraints: {},
          slots: {},
          missing: ['route'],
          clarificationQuestion: event.result.clarificationQuestion ?? event.result.message,
          requiresConfirmation: false,
          risk: 'low',
          confidence: 1,
          successCriteria: [],
          rationale: 'Cross-page route clarification',
        },
      });
    }
  }

  const actionCount = event.result.steps
    ? event.result.steps.filter(s => s.execution?.success).length
    : (event.result.totalSteps ?? 0);

  const startedAt = activeMsg?.taskData?.startedAt;
  const durationMs = startedAt ? (event.timestamp - startedAt) : undefined;
  const statusText = formatTaskResultText(
    event.result.status,
    event.result.message,
    activeMsg?.taskData?.goal ?? '',
  );

  if (wasActive) {
    setAgentStatus(
      statusText,
      isCompleted ? 'success'
        : (isCancelled || event.result.status === 'MAX_STEPS_REACHED') ? 'info'
        : 'error'
    );
  }

  if (activeMsg?.taskData && activeMsg.taskData.status === 'running') {
    activeMsg.taskData.status = isCompleted ? 'completed'
      : isCancelled ? 'cancelled' : 'failed';
    activeMsg.taskData.resultText = statusText;
    activeMsg.taskData.actionCount = actionCount;
    activeMsg.taskData.durationMs = durationMs;

    const phases = ['perception', 'privacy', 'grounding', 'planning', 'execution', 'verification'] as const;
    if (isCompleted) {
      for (const p of phases) {
        const current = activeMsg.taskData.phases[p];
        if (!current || (current.status !== 'failed' && current.status !== 'skipped')) {
          activeMsg.taskData.phases[p] = {
            status: 'completed',
            message: current?.message || 'Completed ✓'
          };
        }
      }
    } else if (isCancelled) {
      for (const p of phases) {
        if (activeMsg.taskData.phases[p]?.status === 'running') {
          activeMsg.taskData.phases[p] = { status: 'skipped', message: 'Stopped' };
        }
      }
    }

    updateTaskCardInDom(activeMsg.taskData);
  }

  // Single outcome message lives in the task card (no duplicate bubble).
  persistChatSoon();

  if (wasActive) setTaskControlsRunning(false);
}

export function handleFailed(event: AgentFailedEvent): void {
  if (processedTerminalRuns.has(event.runId)) return;
  processedTerminalRuns.add(event.runId);

  const activeMsg = sessionMessages.find(m => m.taskData?.runId === event.runId);
  const wasActive = activeRunId === event.runId;
  if (wasActive) activeRunId = null;
  if (!activeMsg?.taskData && !wasActive) return;

  if (wasActive && event.steps && event.steps.length > 0) {
    renderSteps(event.steps);
  }

  const errorText = formatTaskResultText('FAILED', event.error);
  if (wasActive) setAgentStatus(errorText, 'error');

  if (activeMsg?.taskData && activeMsg.taskData.status === 'running') {
    activeMsg.taskData.status = 'failed';
    activeMsg.taskData.resultText = errorText;

    const phases = ['perception', 'privacy', 'grounding', 'planning', 'execution', 'verification'] as const;
    for (const p of phases) {
      if (activeMsg.taskData.phases[p]?.status === 'running') {
        activeMsg.taskData.phases[p] = {
          status: 'failed',
          message: "That action didn't work"
        };
      }
    }

    updateTaskCardInDom(activeMsg.taskData);
  }

  persistChatSoon();

  if (wasActive) setTaskControlsRunning(false);
}

// ---------------------------------------------------------------------------
// Legacy Run Agent & Inspector Handlers (Preserved for compatibility)
// ---------------------------------------------------------------------------

async function runAgent(): Promise<void> {
  const els = getDomElements();
  const goal = els.taskInput?.value.trim() || 'Search for laptops under ₹50,000';
  await submitTask(goal);
}

function formatUrl(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname + u.search;
    return path.length > 40 ? path.substring(0, 37) + '...' : path || u.hostname;
  } catch {
    return url;
  }
}

function displaySnapshot(snapshot: PageRepresentation): void {
  const els = getDomElements();
  if (els.pageTitleEl) els.pageTitleEl.textContent = snapshot.metadata.title || '—';
  if (els.pageUrlEl) els.pageUrlEl.textContent = formatUrl(snapshot.metadata.url || '');
  const headingCount = snapshot.elements.filter(el => el.role === 'heading').length;
  if (els.headingCountEl) els.headingCountEl.textContent = String(headingCount);
  if (els.successMessageEl) {
    els.successMessageEl.textContent = `Inspected at ${new Date().toLocaleTimeString()}`;
    els.successMessageEl.classList.remove('hidden');
  }
  if (els.errorMessageEl) els.errorMessageEl.classList.add('hidden');
}

function displayError(message: string): void {
  const els = getDomElements();
  if (els.errorMessageEl) {
    els.errorMessageEl.textContent = message;
    els.errorMessageEl.classList.remove('hidden');
  }
  if (els.successMessageEl) els.successMessageEl.classList.add('hidden');
}

async function inspectPage(): Promise<void> {
  const els = getDomElements();
  if (els.inspectBtn) {
    els.inspectBtn.disabled = true;
    els.inspectBtn.textContent = 'Inspecting…';
  }

  try {
    const response: ExtensionResponse<PageRepresentation> =
      await sendToBackground<PageRepresentation>(MessageType.INSPECT_PAGE_REQUEST, {});

    if (response.success && response.data) {
      displaySnapshot(response.data);
    } else {
      displayError(response.error || 'Inspection failed');
    }
  } catch {
    displayError('Failed to communicate with background service');
  } finally {
    if (els.inspectBtn) {
      els.inspectBtn.disabled = false;
      els.inspectBtn.textContent = 'Inspect Active Page';
    }
  }
}

/**
 * Reconciles persisted task cards with the background run on popup open:
 * - Background run still active: restore its card as Running with a Stop
 *   button (creating the card if this popup never saw it).
 * - Background run finished: settle its card from the terminal result.
 * - No background run (service worker restarted): a card left "Running"
 *   is marked Stopped — never eternal Running.
 */
export async function syncAgentStatus(): Promise<void> {
  // Only cards that existed when sync started are reconciled; a task the
  // user starts while the status query is in flight is never touched.
  const preExistingRunningIds = new Set(
    sessionMessages
      .filter(m => m.taskData?.status === 'running')
      .map(m => m.taskData?.runId),
  );
  const runningCards = () =>
    sessionMessages.filter(m =>
      m.taskData?.status === 'running' && preExistingRunningIds.has(m.taskData.runId));
  try {
    const response = await sendToBackground<GetAgentStatusResponseData>(
      MessageType.GET_AGENT_STATUS_REQUEST,
      {}
    );
    const data = response.success ? response.data : undefined;
    const els = getDomElements();

    if (data?.active && data.runId) {
      if (activeRunId && activeRunId !== data.runId &&
          !preExistingRunningIds.has(activeRunId)) {
        return;
      }
      activeRunId = data.runId;
      // Any other card still marked running was superseded: settle it.
      for (const msg of runningCards()) {
        if (msg.taskData && msg.taskData.runId !== data.runId) {
          markTaskStopped(msg.taskData.runId);
        }
      }
      activeRunId = data.runId;
      let msg = sessionMessages.find(m => m.taskData?.runId === data.runId);
      if (!msg) {
        msg = {
          id: `task-${data.runId}`,
          sender: 'assistant',
          mode: 'task',
          text: '',
          timestamp: data.startedAt ?? Date.now(),
          taskData: {
            runId: data.runId,
            goal: data.goal ?? 'Browser task',
            status: 'running',
            startedAt: data.startedAt,
            phases: {
              perception: { status: 'running', message: 'Analyzing webpage structure…' },
              privacy: { status: 'pending', message: 'Checking sensitive information…' },
              grounding: { status: 'pending', message: 'Identifying the target element…' },
              planning: { status: 'pending', message: 'Preparing browser actions…' },
              execution: { status: 'pending', message: 'Executing validated action…' },
              verification: { status: 'pending', message: 'Verifying the final result…' }
            }
          }
        };
        sessionMessages.push(msg);
        renderMessage(msg);
      } else if (msg.taskData) {
        msg.taskData.status = 'running';
        updateTaskCardInDom(msg.taskData);
      }
      setTaskControlsRunning(true);
      if (els.stepLogEl) els.stepLogEl.classList.add('visible');
      setAgentStatus('Agent running — please wait…', 'info');
      if (data.steps && data.steps.length > 0) {
        renderSteps(data.steps);
      }
      return;
    }

    // Malformed/legacy status response: never guess-settle a live card.
    if (!data || typeof data.active !== 'boolean') return;

    // No active background run: settle anything left Running from before.
    if (!activeRunId || preExistingRunningIds.has(activeRunId)) {
      activeRunId = null;
    }
    for (const msg of runningCards()) {
      if (!msg.taskData) continue;
      if (data?.runId === msg.taskData.runId && data.result) {
        handleCompleted({
          runId: data.runId,
          result: data.result,
          timestamp: Date.now(),
        });
      } else if (data?.runId === msg.taskData.runId && data.lastError) {
        handleFailed({
          runId: data.runId,
          error: data.lastError,
          steps: data.steps,
          timestamp: Date.now(),
        });
      } else {
        markTaskStopped(msg.taskData.runId);
      }
    }
    setTaskControlsRunning(false);
  } catch {
    // Background unreachable: the run is gone with the service worker.
    if (!activeRunId || preExistingRunningIds.has(activeRunId)) {
      activeRunId = null;
    }
    for (const msg of runningCards()) {
      if (msg.taskData) markTaskStopped(msg.taskData.runId);
    }
    setTaskControlsRunning(false);
  }
}

// ---------------------------------------------------------------------------
// Init & Event Listeners
// ---------------------------------------------------------------------------

export function init(): void {
  const els = getDomElements();

  els.modeChatBtn?.addEventListener('click', () => setMode('chat'));
  els.modeTaskBtn?.addEventListener('click', () => setMode('task'));

  els.sendBtn?.addEventListener('click', handleSend);
  els.clearChatBtn?.addEventListener('click', () => { void clearChat(); });
  els.micBtn?.addEventListener('click', () => { void toggleVoiceRecording(); });
  els.voiceCancelBtn?.addEventListener('click', cancelVoice);
  els.speakerBtn?.addEventListener('click', toggleVoiceReplies);
  updateSpeakerButton();
  els.chatInput?.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  });

  els.toggleInspector?.addEventListener('click', () => {
    if (els.inspectorDrawer) {
      els.inspectorDrawer.classList.toggle('visible');
    }
  });

  els.runAgentBtn?.addEventListener('click', runAgent);
  els.inspectBtn?.addEventListener('click', inspectPage);

  attachSampleTagListeners();

  if (typeof chrome !== 'undefined' && chrome?.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((message: ExtensionMessage) => {
      if (!message || typeof message !== 'object') return;
      if (message.type === MessageType.AGENT_PROGRESS_EVENT && message.payload) {
        handleProgress(message.payload as AgentProgressEvent);
      } else if (message.type === MessageType.AGENT_COMPLETED_EVENT && message.payload) {
        handleCompleted(message.payload as AgentCompletedEvent);
      } else if (message.type === MessageType.AGENT_FAILED_EVENT && message.payload) {
        handleFailed(message.payload as AgentFailedEvent);
      }
    });
  }

  // Restore first, then reconcile task cards against the background run.
  void (async () => {
    await restorePersistedChat();
    await syncAgentStatus();
  })();
  checkLocalAiHealth();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}