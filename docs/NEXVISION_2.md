# NexVision 2.0 — Local Unified Assistant (Phase 1)

NexVision 2.0 turns the separate Chat / Browser Task modes into **one local
assistant**. You type or speak in your own words; NexVision decides whether to
answer, research, act, ask one clarification question, or confirm before an
irreversible action. Everything stays on your device: no cloud AI, no external
speech APIs, no telemetry.

## How it works

```
normal instruction (typed or spoken)
        │
        ▼
intent router + goal compiler   extension/src/assistant/intentRouter.ts
  answer / research / act / clarify / confirm
  constraints (budget, cheapest/latest, quantity), slots, risk, confidence
        │
        ├── answer/research ──► existing grounded chat path (local model)
        ├── act ──────────────► existing deterministic agent path
        ├── clarify ──────────► one question; pending goal is preserved
        └── confirm ──────────► pay/delete/send/book/submit need a "yes" first
```

- **Natural language first.** Deterministic routing handles simple English,
  paraphrases, common typos, and common Hinglish (e.g. *"yeh wala kholo"*,
  *"sasta wala dikhao"*, *"dusra wala"*) without exact commands and without
  needing the model. An optional structured local-model refinement contract is
  defined in `intentRouter.ts`; it can never downgrade a confirmation gate.
- **Conversation memory.** `conversationState.ts` keeps the session goal,
  result entities, preferences, pending clarification/confirmation, and
  completed steps, and resolves references like *"that one"*, *"second
  one"*, *"cheaper one"*, *"latest one"*. Chat messages and this state are
  persisted in `chrome.storage.local` (the `storage` permission) so closing
  and reopening the popup restores the conversation. Storage is on-device
  only: no cloud, no sync, no telemetry. History is capped (50 messages),
  raw page dumps/screenshots/research evidence are never stored, and the
  trash button in the popup header clears messages + memory + storage.
- **Necessary-only responses.** `responseComposer.ts` produces answer-first,
  jargon-free text plus a short voice summary. Simple page Q&A is capped to
  two short sentences unless detail is requested. URL query/fragment values
  are stripped from page context, visible numbers keep their labels, and a
  deterministic numeric guard removes/corrects unsupported number claims.
- **Open-section fast path.** "Open/expand/show <named section>" (including
  Hinglish *"Arrays wala section kholo"*) clicks the grounded visible
  candidate directly — or reports it is already open — without an LLM
  planning call. Invalid type-on-button planner proposals are repaired to
  clicks for open/select goals, one planning phase is capped at 30s
  (decomposition 15s), and task failures show one plain-language message.
- **Cross-page opening.** If the named section is not on the current page
  (e.g. *"Arrays wala section kholo"* from a dashboard), NexVision searches
  for it with bounded same-site navigation: at most 4 navigation hops plus
  the final open, a 75s overall deadline, visited/tried-route loop
  prevention, and backtracking to alternative routes. Routes are scored
  deterministically from grounded visible links/nav/cards (target terms,
  conversation context, href path terms, weak container terms); the local
  model is only a timeout-capped (8s) fallback that chooses among grounded
  candidates and never invents URLs or elements. A clearly-present site
  search box may be used as a fallback. Risky labels (pay/delete/logout/
  upgrade/…) and external-origin links are excluded by default; ambiguous
  or missing routes ask one plain clarification and preserve the pending
  goal so the answer resumes it. Each hop re-perceives and verifies with
  the M1 navigation/epoch tracker.
- **Visited-page memory.** Pages perceived during chat/tasks are remembered
  locally as sanitized origin+path (never query/fragment), title, and up to
  30 visible section/item labels, capped at 30 pages in the same
  `chrome.storage.local` record. It is only a route hint: if the target was
  seen on a known same-origin page, NexVision goes there directly (visible
  link or safe same-origin navigation) and verifies on arrival. The trash
  button clears it with the chat. No page dumps, screenshots, or secrets
  are stored.
- **Single-action completion, Stop, and interruption.** A simple
  click/tap/press/open/select instruction for a named visible control
  (including Hinglish *"Continue dabao"*) is one grounded action, never a
  decomposed multi-phase plan: it executes once, verifies the effect
  (state change, navigation, element disappearance, or executor success),
  and terminates immediately with a plain *"Done — clicked Continue."*
  Repeating the same action with zero observable page change stops with a
  plain explanation instead of looping. While a task runs, its card shows
  a **Stop** button and the input stays enabled: Stop (or saying "stop")
  cancels the run via an `AbortSignal` checked before/after perception,
  planning/model calls, execution, and navigation hops — in-flight local
  model fetches abort too — and the card settles as *"Stopped."* Sending a
  new instruction interrupts the running task first (*"Stopped previous
  task."*), then starts the new one. There is a single active task per
  extension, with run IDs/generations so a stale result can never
  overwrite a newer task. Closing and reopening the popup mid-task
  restores the Running card with its Stop button if the background run is
  still active, settles it from the background result if it finished, or
  marks it Stopped if the service worker restarted — never eternal
  "Running".
- **Reliability decisions.** `reliability.ts` decides recovery after a failed
  or unchanged action: re-perceive, wait for the page to settle, try the next
  grounded candidate, ask the user, confirm, or stop — never repeat a failed
  action blindly. `demoRunner` results now carry this `recovery` decision.
- **Evaluation seed.** `evaluation.ts` is the start of NexVision-Bench:
  natural-instruction cases (paraphrases, Hinglish, ambiguous, risky) asserted
  in `assistant.test.ts`.

The Chat / Browser Task buttons remain only as an **advanced override**; a
normal user never has to choose a mode. The confirmation gate applies even in
override mode.

## Local voice

- **Push-to-talk:** click the mic, speak, click again to stop. The transcript
  is shown in the input box for review/editing and is **never auto-sent**.
  Cancel with the ✕ button.
- **Speech-to-text is local only.** Audio is sent to a whisper.cpp-compatible
  server on this machine at `http://127.0.0.1:8081/inference` (loopback
  endpoints are enforced in code). Chrome's cloud speech recognition is not
  used. If the server is offline, NexVision says so and your audio goes
  nowhere — just type instead.
- **Text-to-speech** uses local system voices (`speechSynthesis`), speaks only
  the concise summary, and can be muted/stopped with the speaker button.
- The browser will ask for microphone permission on first use. Keep the popup
  open while recording (a side-panel surface is a future improvement).

### Start the local voice server (whisper.cpp)

```bash
# Build whisper.cpp, download a model (e.g. ggml-base.en.bin or ggml-small.bin),
# then run its HTTP server on loopback:
./build/bin/whisper-server -m models/ggml-base.en.bin --host 127.0.0.1 --port 8081
```

Then use the mic button in the NexVision popup. No account or API key needed.

## Privacy boundaries (unchanged invariants)

- No cloud AI, external speech APIs, analytics, or telemetry.
- Page data is sanitized before it reaches the local model.
- Actions stay deterministically grounded (`click` / `type` / `focus`).
- Voice audio only ever goes to a loopback whisper.cpp server.
- Known gap (unchanged): text visible inside screenshots/canvas is not yet
  redacted before reaching the local vision model. It still never leaves the
  device, but visual PII masking remains future work.

## Limitations

- Understanding quality is bounded by the local model (Qwen2.5-VL-3B) and your
  hardware; the deterministic router helps, but complex reasoning can still
  miss. NexVision asks or confirms instead of guessing when unsure.
- Voice needs the local whisper.cpp server running; transcription quality
  depends on the whisper model you choose.
- Chat/conversation memory persists locally across popup reopen (capped, clearable); it is not synced anywhere.
- Cross-page opening is same-site only by default and bounded (4 hops);
  sections behind login walls, external sites, or ambiguous navigation
  will ask for clarification instead of guessing. Already-open detection
  relies on `aria-expanded`/state, not visual inference.
- Browser tasks remain bounded (few steps, `click`/`type`/`focus`).
- Stop prevents any further actions, but a click that was already
  dispatched to the page in the same instant may still land; the card
  then honestly reads "Stopped." rather than claiming the click was undone.

## Test

```bash
npm run typecheck
npm test        # includes assistant core, NexVision-Bench seed, popup routing
npm run build
```

Note: `npm run lint` currently reports that no linter is configured yet.
