/**
 * NexVision 2.0 — local-only voice helpers.
 *
 * Speech-to-text talks ONLY to a whisper.cpp-compatible server on this
 * machine (default http://127.0.0.1:8081/inference). Chrome's cloud speech
 * recognition is deliberately not used. Text-to-speech uses local system
 * voices through speechSynthesis and speaks only the concise summary.
 */

export const DEFAULT_WHISPER_ENDPOINT = 'http://127.0.0.1:8081/inference';

export type VoiceState = 'idle' | 'listening' | 'transcribing' | 'speaking' | 'error';
export type VoiceEvent =
  | 'start_listening' | 'stop_listening' | 'transcript_ready'
  | 'start_speaking' | 'stop_speaking' | 'fail' | 'reset';

const TRANSITIONS: Readonly<Record<VoiceState, Partial<Record<VoiceEvent, VoiceState>>>> = {
  idle: { start_listening: 'listening', start_speaking: 'speaking' },
  listening: { stop_listening: 'transcribing', fail: 'error', reset: 'idle' },
  transcribing: { transcript_ready: 'idle', fail: 'error', reset: 'idle' },
  speaking: { stop_speaking: 'idle', start_listening: 'listening', fail: 'error', reset: 'idle' },
  error: { reset: 'idle', start_listening: 'listening' },
};

export function transitionVoiceState(state: VoiceState, event: VoiceEvent): VoiceState {
  return TRANSITIONS[state][event] ?? state;
}

/** Only loopback HTTP endpoints are ever allowed for voice. */
export function validateLocalVoiceEndpoint(endpoint: string): { ok: boolean; reason?: string } {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'http:') return { ok: false, reason: 'Voice endpoint must be local http' };
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname)) {
      return { ok: false, reason: 'Voice endpoint must be on this device (127.0.0.1/localhost)' };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: 'Invalid voice endpoint URL' };
  }
}

export function normalizeTranscript(raw: string): string {
  return (raw ?? '')
    .replace(/\[(?:blank_audio|inaudible|music|noise)\]/gi, ' ')
    .replace(/\b(?:uh+|um+|erm+)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.!?])/g, '$1')
    .trim()
    .replace(/^[,.!?\s]+/, '')
    .replace(/\.+$/, '')
    .trim();
}

export interface TranscribeOptions {
  readonly endpoint?: string;
  readonly language?: string;
  readonly fetchFn?: typeof fetch;
}

export async function transcribeWithLocalWhisper(
  audio: Blob,
  options: TranscribeOptions = {},
): Promise<string> {
  const endpoint = options.endpoint ?? DEFAULT_WHISPER_ENDPOINT;
  const validation = validateLocalVoiceEndpoint(endpoint);
  if (!validation.ok) throw new Error(validation.reason);
  const fetchFn = options.fetchFn ?? fetch;
  const form = new FormData();
  form.append('file', audio, 'voice.webm');
  form.append('response_format', 'json');
  form.append('temperature', '0');
  if (options.language) form.append('language', options.language);

  let response: Response;
  try {
    response = await fetchFn(endpoint, { method: 'POST', body: form });
  } catch {
    throw new Error(
      'Local voice server is offline. Start whisper.cpp on 127.0.0.1:8081, or type instead — your audio was not sent anywhere.',
    );
  }
  if (!response.ok) {
    throw new Error(`Local voice server returned ${response.status}. Check the whisper.cpp setup, or type instead.`);
  }
  const data = (await response.json().catch(() => ({}))) as { text?: unknown };
  const transcript = normalizeTranscript(typeof data.text === 'string' ? data.text : '');
  if (!transcript) throw new Error('I could not hear that clearly. Please try again or type it.');
  return transcript;
}

/** Shorten text for speech: no markdown, URLs, emoji, or long detail dumps. */
export function shortenForSpeech(text: string, maxChars = 240): string {
  const clean = (text ?? '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[*_`#>]/g, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxChars) return clean;
  const sentences = clean.match(/[^.!?]+[.!?]+/g) ?? [clean];
  let out = '';
  for (const sentence of sentences) {
    if ((out + sentence).trim().length > maxChars) break;
    out += sentence;
  }
  return (out.trim() || `${clean.slice(0, maxChars - 1)}…`).trim();
}

export interface VoiceLike {
  readonly name: string;
  readonly lang: string;
  readonly localService?: boolean;
  readonly default?: boolean;
}

/** Prefer an on-device voice; never require a network voice. */
export function selectLocalVoice<T extends VoiceLike>(voices: readonly T[], lang = 'en'): T | undefined {
  const local = voices.filter((v) => v.localService !== false);
  return local.find((v) => v.lang.toLowerCase().startsWith(lang) && v.default)
    ?? local.find((v) => v.lang.toLowerCase().startsWith(lang))
    ?? local.find((v) => v.default)
    ?? local[0];
}
