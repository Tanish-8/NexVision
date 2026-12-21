import { describe, it, expect, vi } from 'vitest';
import {
  routeInstruction, normalizeInstruction, extractConstraints,
  buildGoalRefinementPrompt, parseGoalRefinement,
} from './intentRouter.js';
import {
  createConversationState, recordTurn, rememberEntities, resolveReference,
  summarizeState, serializeState, deserializeState, InMemoryConversationStorage,
} from './conversationState.js';
import {
  composeAnswer, composeClarification, composeConfirmation, composeFinal, stripJargon,
} from './responseComposer.js';
import { decideRecovery, requiresConfirmation, shouldAttempt } from './reliability.js';
import {
  validateLocalVoiceEndpoint, normalizeTranscript, shortenForSpeech,
  transitionVoiceState, transcribeWithLocalWhisper, selectLocalVoice,
  DEFAULT_WHISPER_ENDPOINT,
} from './voice.js';
import { NATURAL_INSTRUCTION_CASES } from './evaluation.js';

const ENTITIES = [
  { id: 'a', title: 'Laptop A', price: 62000, timestamp: 100 },
  { id: 'b', title: 'Laptop B', price: 45000, timestamp: 300 },
  { id: 'c', title: 'Laptop C', price: 51000, timestamp: 200 },
];

describe('NexVision-Bench seed: natural instructions', () => {
  it.each(NATURAL_INSTRUCTION_CASES.map((c) => [c.input, c] as const))(
    'routes "%s" correctly',
    (_input, testCase) => {
      const compiled = routeInstruction(testCase.input, {
        entities: testCase.withEntities ? ENTITIES : [],
      });
      expect(compiled.route, testCase.note).toBe(testCase.expectedRoute);
    },
  );

  it('reports evaluation coverage', () => {
    expect(NATURAL_INSTRUCTION_CASES.length).toBeGreaterThanOrEqual(30);
    const routes = new Set(NATURAL_INSTRUCTION_CASES.map((c) => c.expectedRoute));
    expect(routes).toEqual(new Set(['answer', 'research', 'act', 'clarify', 'confirm']));
  });
});

describe('intent router + goal compiler', () => {
  it('normalizes typos and Hinglish', () => {
    expect(normalizeInstruction('yeh wala kholo')).toContain('open this one');
    expect(normalizeInstruction('opne the settings')).toContain('open');
    expect(normalizeInstruction('sasta wala dikhao')).toContain('cheapest');
  });

  it('extracts budget, sort and quantity constraints', () => {
    expect(extractConstraints('best laptop under 50k, top 3')).toMatchObject({
      budgetMax: 50000, sort: 'best', quantity: 3,
    });
    expect(extractConstraints('cheapest phone below ₹20,000').budgetMax).toBe(20000);
    expect(extractConstraints('latest transaction').latestOnly).toBe(true);
  });

  it('compiles a canonical goal with constraints and success criteria', () => {
    const compiled = routeInstruction('good laptop for coding, not too costly, under 60000');
    expect(compiled.route).toBe('research');
    expect(compiled.goal).toContain('60,000');
    expect(compiled.successCriteria.length).toBeGreaterThan(0);
    expect(compiled.confidence).toBeGreaterThan(0.5);
  });

  it('resolves references against known results', () => {
    expect(routeInstruction('open the second one', { entities: ENTITIES }).referencedEntity?.id).toBe('b');
    expect(routeInstruction('open the cheaper one', { entities: ENTITIES }).referencedEntity?.title).toBe('Laptop B');
    expect(routeInstruction('open the latest one', { entities: ENTITIES }).referencedEntity?.id).toBe('b');
  });

  it('asks exactly one clarification question for vague input', () => {
    const compiled = routeInstruction('do it');
    expect(compiled.route).toBe('clarify');
    expect(compiled.clarificationQuestion?.match(/\?/g)).toHaveLength(1);
  });

  it('gates irreversible actions behind confirmation', () => {
    const compiled = routeInstruction('pay for this order');
    expect(compiled.route).toBe('confirm');
    expect(compiled.requiresConfirmation).toBe(true);
    expect(compiled.risk).toBe('high');
  });

  it('local-model refinement can never downgrade a confirmation gate', () => {
    const fallback = routeInstruction('delete this account');
    const refined = parseGoalRefinement('{"route":"act","goal":"delete it","confidence":0.99}', fallback);
    expect(refined.route).toBe('confirm');
    const prompt = buildGoalRefinementPrompt(fallback);
    expect(prompt.system).toContain('JSON only');
    expect(parseGoalRefinement('not json', fallback)).toBe(fallback);
  });
});

describe('conversation state / memory', () => {
  it('remembers entities, goal, steps and resolves references', () => {
    let state = createConversationState();
    state = recordTurn(state, {
      user: 'best laptop under 60000',
      compiled: routeInstruction('best laptop under 60000'),
      entities: ENTITIES,
      completedStep: 'Searched the site',
    });
    expect(state.sessionGoal).toContain('60,000');
    expect(resolveReference('dusra wala', state)?.id).toBe('b');
    expect(resolveReference('sasta wala', state)?.id).toBe('b');
    expect(summarizeState(state)).toContain('Laptop A');
    expect(summarizeState(state).length).toBeLessThanOrEqual(600);
  });

  it('keeps pending clarify/confirm goals and serializes safely', async () => {
    const state = recordTurn(createConversationState(), {
      user: 'pay now',
      compiled: routeInstruction('pay now'),
      entities: ENTITIES,
    });
    expect(state.pendingGoal?.route).toBe('confirm');
    const restored = deserializeState(serializeState(state));
    expect(restored.entities).toHaveLength(3);
    expect(deserializeState('broken').entities).toEqual([]);
    const storage = new InMemoryConversationStorage();
    await storage.save(state);
    expect((await storage.load())?.turnCount).toBe(1);
    await storage.clear();
    expect(await storage.load()).toBeUndefined();
  });

  it('deduplicates entities by id', () => {
    const state = rememberEntities(createConversationState(), [...ENTITIES, ENTITIES[0]]);
    expect(state.entities).toHaveLength(3);
  });
});

describe('response composer', () => {
  it('is answer-first, necessary-only, and strips pipeline jargon', () => {
    const composed = composeAnswer(
      'This laptop costs ₹45,000. DOM perception and postcondition verification finished. ' +
      'Extra detail sentence that keeps going and going and going and going and going.',
    );
    expect(composed.text).toContain('₹45,000');
    expect(composed.text.toLowerCase()).not.toContain('postcondition');
    expect(composed.voiceText.length).toBeLessThanOrEqual(240);
    expect(stripJargon('TaskPlan phase 3A')).not.toContain('TaskPlan');
  });

  it('composes one-question clarifications, confirmations and finals', () => {
    expect(composeClarification('Which one? What budget?').text).toBe('Which one?');
    expect(composeConfirmation('pay for this order').text).toContain('should I go ahead?');
    expect(composeFinal('Opened Laptop B').text).toContain('Opened Laptop B');
  });
});

describe('reliability / replan decisions', () => {
  it('recovers instead of stopping or repeating failed actions', () => {
    expect(decideRecovery({ outcome: 'stale_target', attempt: 0 }).decision).toBe('retry_reperceive');
    expect(decideRecovery({ outcome: 'no_change', attempt: 0 }).decision).toBe('wait_settle');
    expect(decideRecovery({
      outcome: 'error', attempt: 1, failedTargetIds: ['x'], alternativeTargetIds: ['x', 'y'],
    })).toMatchObject({ decision: 'try_alternative', targetId: 'y' });
    expect(decideRecovery({ outcome: 'error', attempt: 3 }).decision).toBe('ask_user');
    expect(shouldAttempt('x', ['x'])).toBe(false);
  });

  it('confirms irreversible actions and detects them in text', () => {
    expect(decideRecovery({ outcome: 'error', attempt: 0, irreversible: true }).decision).toBe('confirm');
    expect(requiresConfirmation('pay for this')).toBe(true);
    expect(requiresConfirmation('should I pay for this?')).toBe(false);
    expect(requiresConfirmation('open my orders')).toBe(false);
  });
});

describe('local voice helpers', () => {
  it('only allows loopback voice endpoints', () => {
    expect(validateLocalVoiceEndpoint(DEFAULT_WHISPER_ENDPOINT).ok).toBe(true);
    expect(validateLocalVoiceEndpoint('http://localhost:8081/inference').ok).toBe(true);
    expect(validateLocalVoiceEndpoint('https://api.example.com/transcribe').ok).toBe(false);
    expect(validateLocalVoiceEndpoint('http://192.168.1.5:8081/inference').ok).toBe(false);
  });

  it('normalizes transcripts and shortens speech text', () => {
    expect(normalizeTranscript(' um, open  the second one. ')).toBe('open the second one');
    const speech = shortenForSpeech('**Done** — opened it. See https://example.com/very/long for details. ' + 'More detail. '.repeat(30));
    expect(speech).not.toContain('http');
    expect(speech.length).toBeLessThanOrEqual(240);
  });

  it('transitions voice states safely', () => {
    expect(transitionVoiceState('idle', 'start_listening')).toBe('listening');
    expect(transitionVoiceState('listening', 'stop_listening')).toBe('transcribing');
    expect(transitionVoiceState('transcribing', 'transcript_ready')).toBe('idle');
    expect(transitionVoiceState('idle', 'transcript_ready')).toBe('idle');
  });

  it('transcribes via the local whisper endpoint only', async () => {
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ text: ' open the second one ' }),
    });
    const transcript = await transcribeWithLocalWhisper(new Blob(['audio']), { fetchFn: fetchFn as never });
    expect(transcript).toBe('open the second one');
    expect(fetchFn.mock.calls[0][0]).toBe(DEFAULT_WHISPER_ENDPOINT);
  });

  it('fails clearly when the local voice server is offline', async () => {
    const fetchFn = vi.fn().mockRejectedValue(new Error('connection refused'));
    await expect(
      transcribeWithLocalWhisper(new Blob(['audio']), { fetchFn: fetchFn as never }),
    ).rejects.toThrow(/not sent anywhere/);
  });

  it('prefers on-device TTS voices', () => {
    const voices = [
      { name: 'Cloud Voice', lang: 'en-US', localService: false, default: true },
      { name: 'Local Voice', lang: 'en-IN', localService: true },
    ];
    expect(selectLocalVoice(voices)?.name).toBe('Local Voice');
  });
});
