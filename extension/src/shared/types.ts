/**
 * Shared types and messages for SIH26171 extension.
 * These define the contracts between popup, background, and content script.
 */

/**
 * Message types for extension communication
 */
export interface ExtensionMessage<T = any> {
  type: string;
  payload?: T;
  /** For request-response correlation */
  id?: string;
}

/**
 * Request from popup to background to inspect the current page
 */
export interface InspectPageRequest {
  /** Optional: specific elements to focus on */
  focus?: string[];
}

/**
 * Response from content script with basic page info
 */
export interface PageSnapshot {
  title: string;
  url: string;
  /** Count of heading elements as a simple perception metric */
  headingCount: number;
  /** Timestamp when snapshot was taken */
  timestamp: number;
}

/** Version of the shared page representation contract. */
export const PAGE_REPRESENTATION_SCHEMA_VERSION = '1.0' as const;
export type PageRepresentationSchemaVersion =
  typeof PAGE_REPRESENTATION_SCHEMA_VERSION;

import type { PageType } from './urlIntelligence.js';

export type { PageType };

/** Search control affordance detected on the page */
export interface PageSearchControl {
  readonly elementId?: string;
  readonly role?: string;
  readonly name?: string;
  readonly placeholder?: string;
  readonly actionUrl?: string;
  readonly method?: 'GET' | 'POST';
}

/** Semantic link representation extracted from the page */
export interface PageRelevantLink {
  readonly text: string;
  readonly href: string;
  readonly elementId?: string;
  readonly category?: 'product' | 'search' | 'pagination' | 'navigation' | 'generic';
}

/** Structured product data extracted from JSON-LD / Microdata */
export interface PageProductData {
  readonly name?: string;
  readonly description?: string;
  readonly brand?: string;
  readonly price?: string | number;
  readonly priceCurrency?: string;
  readonly availability?: string;
  readonly ratingValue?: string | number;
  readonly reviewCount?: number;
  readonly sku?: string;
}

/** Page-level metadata that may be available to a perception source. */
export interface PageMetadata {
  /** The document title, when available. */
  title?: string;
  /** The document URL, when available. */
  url?: string;
  /** Canonical URL declared in <link rel="canonical"> */
  canonicalUrl?: string;
  /** Hostname of the page (e.g. 'www.amazon.in') */
  hostname?: string;
  /** Registered domain / eTLD+1 (e.g. 'amazon.in') */
  domain?: string;
  /** Meta description from <meta name="description"> or og:description */
  description?: string;
  /** Semantic classification of page archetype */
  pageType?: PageType;
  /** Detected search controls on the page */
  searchControls?: readonly PageSearchControl[];
  /** Relevant semantic navigation/product links on the page */
  relevantLinks?: readonly PageRelevantLink[];
  /** Structured product data if available on product pages */
  productData?: PageProductData;
  /** OpenGraph metadata attributes */
  openGraph?: Readonly<Record<string, string>>;
  /** Structured data extracted from JSON-LD or microdata (sanitized) */
  structuredData?: readonly Record<string, any>[];
  /** Timestamp when snapshot was captured */
  extractionTimestamp?: number;
  /** Completeness status of page extraction */
  completeness?: 'complete' | 'partial' | 'restricted' | 'unavailable';
}

/** Viewport dimensions in CSS pixels. */
export interface Viewport {
  width: number;
  height: number;
}

/** A rectangle in viewport coordinates, measured in CSS pixels. */
export interface ElementBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Semantic roles understood by the shared representation. */
export type ElementRole =
  | 'button'
  | 'link'
  | 'textbox'
  | 'searchbox'
  | 'checkbox'
  | 'radio'
  | 'combobox'
  | 'listbox'
  | 'option'
  | 'heading'
  | 'image'
  | 'navigation'
  | 'form'
  | 'alert'
  | 'dialog'
  | 'menuitem'
  | 'progressbar'
  | 'region'
  | 'slider'
  | 'spinbutton'
  | 'status'
  | 'switch'
  | 'tab'
  | 'treeitem'
  | 'generic'
  | 'container'
  | 'unknown';

/** Interaction and presentation state known for an element. */
export interface ElementState {
  visible?: boolean;
  enabled?: boolean;
  disabled?: boolean;
  focused?: boolean;
  selected?: boolean;
  checked?: boolean;
  expanded?: boolean;
}

/** Perception source used to identify or describe an element. */
export type ElementProvenance = 'dom' | 'vision' | 'both';

/**
 * A lightweight, privacy-sanitizable description of a page element.
 *
 * Only normalized, relevant attributes should be included. Raw HTML and
 * arbitrary page data do not belong in this representation.
 */
export interface PageElement {
  /** Stable within a page representation and suitable for later grounding. */
  id: string;
  /** Normalized HTML tag name when known (for example, `button`). */
  tagName?: string;
  role?: ElementRole;
  visibleText?: string;
  accessibleName?: string;
  placeholder?: string;
  inputType?: string;
  bounds?: ElementBounds;
  state?: ElementState;
  /** Whether the element can be acted on by the agent. */
  interactive?: boolean;
  /** Selected, normalized attributes relevant to perception or grounding. */
  attributes?: Record<string, string>;
  /** Relationships are represented by ids rather than nested elements. */
  parentId?: string;
  childIds?: string[];
  labelIds?: string[];
  provenance?: ElementProvenance;
}

/**
 * Common page representation shared by DOM and visual perception sources.
 */
export interface PageRepresentation {
  schemaVersion: PageRepresentationSchemaVersion;
  metadata: PageMetadata;
  viewport: Viewport;
  elements: PageElement[];
}

/**
 * Generic response wrapper
 */
export interface ExtensionResponse<T = any> {
  success: boolean;
  data?: T;
  error?: string;
}

/**
 * Options for local visible tab screenshot capture.
 */
export interface ScreenshotCaptureOptions {
  /** Target image format. Defaults to 'png'. */
  format?: 'png' | 'jpeg';
  /** Compression quality (0-100), only applicable when format is 'jpeg'. */
  quality?: number;
}

/**
 * Minimal local viewport screenshot result.
 * Strictly local and ephemeral: contains only in-memory image data and essential capture metadata.
 * Contains no DOM HTML, form values, credentials, or arbitrary page data.
 */
export interface ScreenshotCaptureResult {
  /** In-memory data URL of the captured viewport ('data:image/png;base64,...'). */
  dataUrl: string;
  /** Image format of the captured screenshot. */
  format: 'png' | 'jpeg';
  /** Epoch timestamp (ms) when the screenshot was captured. */
  timestamp: number;
  /** Optional physical dimensions of the captured screenshot in pixels. */
  dimensions?: { width: number; height: number };
}

/**
 * Message type discriminators
 */
export const MessageType = {
  INSPECT_PAGE_REQUEST: 'inspect-page-request',
  INSPECT_PAGE_RESPONSE: 'inspect-page-response',
  PAGE_SNAPSHOT: 'page-snapshot',
  EXTENSION_READY: 'extension-ready',
  CAPTURE_SCREENSHOT_REQUEST: 'capture-screenshot-request',
  UNIFIED_PERCEPTION_REQUEST: 'unified-perception-request',
  EXECUTE_ACTION_REQUEST: 'execute-action-request',
  EXECUTE_ACTION_RESPONSE: 'execute-action-response',
  RUN_AGENT_STEP_REQUEST: 'run-agent-step-request',
  RUN_AGENT_STEP_RESPONSE: 'run-agent-step-response',
  START_AGENT_REQUEST: 'start-agent-request',
  START_AGENT_RESPONSE: 'start-agent-response',
  CANCEL_AGENT_REQUEST: 'cancel-agent-request',
  CANCEL_AGENT_RESPONSE: 'cancel-agent-response',
  AGENT_PROGRESS_EVENT: 'agent-progress-event',
  AGENT_COMPLETED_EVENT: 'agent-completed-event',
  AGENT_FAILED_EVENT: 'agent-failed-event',
  GET_AGENT_STATUS_REQUEST: 'get-agent-status-request',
  GET_AGENT_STATUS_RESPONSE: 'get-agent-status-response',
  CHAT_REQUEST: 'chat-request',
  CHAT_RESPONSE: 'chat-response',
  CHECK_HEALTH_REQUEST: 'check-health-request',
  CHECK_HEALTH_RESPONSE: 'check-health-response'
} as const;

export type MessageType = typeof MessageType[keyof typeof MessageType];

/** Request payload for general AI chat with local LLM. */
export interface ChatRequest {
  readonly message: string;
  readonly history?: readonly { readonly role: 'user' | 'assistant'; readonly content: string }[];
  readonly tabId?: number;
  readonly windowId?: number;
}

/** Evidence type classification for extracted facts */
export type EvidenceType =
  | 'dom_text'
  | 'heading'
  | 'structured_metadata'
  | 'product_attribute'
  | 'table_cell'
  | 'search_result';

/** Structured atomic fact extracted during page perception or research */
export interface ExtractedFact {
  readonly id: string;
  readonly entityName?: string;
  readonly field: string;
  readonly value: string;
  readonly sourceUrl: string;
  readonly sourceTitle?: string;
  readonly evidenceType: EvidenceType;
  readonly verified: boolean;
  readonly timestamp?: number;
}

/** Structured research plan formulated by information sufficiency evaluator */
export interface ResearchPlan {
  readonly userGoal: string;
  readonly intent: string;
  readonly isSufficient: boolean;
  readonly missingEvidence?: readonly string[];
  readonly plannedQueries?: readonly string[];
  readonly targetUrls?: readonly string[];
}

/** Research and evidence metadata backing the answer */
export interface ChatResearchContext {
  readonly intent: string;
  readonly searchedQuery?: string;
  readonly sourcesVisited?: readonly { readonly title: string; readonly url: string }[];
  readonly evidenceCount?: number;
  readonly verifiedFacts?: readonly ExtractedFact[];
}

/** Response payload for AI chat. */
export interface ChatResponseData {
  readonly reply: string;
  readonly model?: string;
  readonly pageTitle?: string;
  readonly pageUrl?: string;
  readonly researchContext?: ChatResearchContext;
}

/** Response payload for health check of local inference server. */
export interface CheckHealthResponseData {
  readonly online: boolean;
  readonly model?: string;
  readonly status?: string;
  readonly host?: string;
  readonly port?: number;
}

/**
 * Payload for UNIFIED_PERCEPTION_REQUEST.
 * No caller-supplied options in Phase 2D; the service worker selects all providers.
 */
export interface UnifiedPerceptionRequest {
  // reserved for future caller-supplied options (Phase 3+)
}

/** Request payload for running a bounded demo agent step. */
export interface RunAgentStepRequest {
  /** Natural-language goal description. */
  readonly goalDescription: string;
  /** Optional target tab ID. Preferred over getActiveTab() when provided. */
  readonly tabId?: number;
  /** Optional target window ID for screenshot capture. */
  readonly windowId?: number;
  /** Optional caller-assigned run ID. */
  readonly runId?: string;
  /** Cross-page route scoring context terms from conversation memory. */
  readonly contextTerms?: readonly string[];
  /** User's clarification answer / preferred route hint. */
  readonly routeHint?: string;
  /** Local visited-page memory (sanitized origin+path + labels). */
  readonly visitedPages?: readonly import('../assistant/conversationState.js').VisitedPageMemory[];
}

/** Request payload for starting a background agent run. */
export interface StartAgentRequest {
  /** Natural-language goal description. */
  readonly goalDescription: string;
  /** Optional target tab ID. Preferred over getActiveTab() when provided. */
  readonly tabId?: number;
  /** Optional target window ID for screenshot capture. */
  readonly windowId?: number;
  /** Optional caller-assigned run ID to ensure immediate client-server event synchronization. */
  readonly runId?: string;
  /** Cross-page route scoring context terms from conversation memory. */
  readonly contextTerms?: readonly string[];
  /** User's clarification answer / preferred route hint. */
  readonly routeHint?: string;
  /** Local visited-page memory (sanitized origin+path + labels). */
  readonly visitedPages?: readonly import('../assistant/conversationState.js').VisitedPageMemory[];
}

/** Acknowledgment payload returned immediately when starting an agent run. */
export interface StartAgentResponseData {
  readonly runId: string;
  readonly startedAt: number;
  /** Set when starting this run interrupted a previously active run. */
  readonly interruptedRunId?: string;
}

/** Request payload for stopping the active agent run (Stop button). */
export interface CancelAgentRequest {
  /** Run to cancel; omitted cancels whatever run is active. */
  readonly runId?: string;
}

/** Acknowledgment payload returned when a cancel request is handled. */
export interface CancelAgentResponseData {
  readonly cancelled: boolean;
  readonly runId?: string;
}

/** Phases reported during agent step execution. */
export type AgentProgressPhase =
  | 'perception'
  | 'privacy'
  | 'grounding'
  | 'planning'
  | 'execution'
  | 'verification';

/** Safe structured metadata carried in progress events. */
export interface AgentProgressData {
  readonly elementCount?: number;
  readonly interactiveCount?: number;
  readonly visualObservationCount?: number;
  readonly privacyFindingCount?: number;
  readonly visionAdapterName?: string;
  readonly planStatus?: string;
  readonly actionType?: string;
  readonly targetElementId?: string;
  readonly rationale?: string;
  readonly executionSuccess?: boolean;
  readonly executionReason?: string;
  readonly navigationEpoch?: number;
  readonly navigationCount?: number;
  readonly recoveryCount?: number;
}

/** Progress event emitted during background agent execution. */
export interface AgentProgressEvent {
  readonly runId: string;
  readonly stepIndex: number;
  readonly phase: AgentProgressPhase;
  readonly status: 'running' | 'completed' | 'failed';
  readonly message: string;
  readonly timestamp: number;
  readonly data?: AgentProgressData;
}

/** Final completion event emitted when an agent run finishes. */
export interface AgentCompletedEvent {
  readonly runId: string;
  readonly result: import('../background/demoRunner.js').DemoRunResult;
  readonly timestamp: number;
}

/** Failure event emitted when an agent run terminates on an error. */
export interface AgentFailedEvent {
  readonly runId: string;
  readonly error: string;
  readonly steps?: readonly import('../background/demoRunner.js').DemoStep[];
  readonly timestamp: number;
}

/** Current agent run state returned on status queries. */
export interface GetAgentStatusResponseData {
  readonly active: boolean;
  readonly runId?: string;
  readonly status?: string;
  readonly steps?: readonly import('../background/demoRunner.js').DemoStep[];
  readonly lastError?: string;
  /** Goal of the current/latest run, for popup restore after reopen. */
  readonly goal?: string;
  readonly tabId?: number;
  readonly startedAt?: number;
  /** Terminal result of the latest run, when it has finished. */
  readonly result?: import('../background/demoRunner.js').DemoRunResult;
  readonly message?: string;
}


/** Sensitive data categories classified by local privacy processing. */
export type PrivacyCategory =
  | 'email'
  | 'phone'
  | 'card'
  | 'password'
  | 'address'
  | 'name'
  | 'auth_token'
  | 'other';

/** Confidence of a privacy detection finding. */
export type PrivacyConfidence = 'high' | 'medium' | 'low';

/** Source signal contributing to a privacy finding. */
export type PrivacySignalSource =
  | 'input_type'
  | 'autocomplete'
  | 'attribute'
  | 'visible_text'
  | 'accessible_name'
  | 'placeholder'
  | 'url_query';

/**
 * A privacy finding describing detected sensitive information.
 * Strictly local and metadata-only: NEVER retains raw detected PII values.
 */
export interface PrivacyFinding {
  /** Target element ID (or 'page-metadata' / 'page-url' for page-level findings). */
  elementId?: string;
  /** Categorized sensitive data type. */
  category: PrivacyCategory;
  /** Evaluated confidence level. */
  confidence: PrivacyConfidence;
  /** Signal sources contributing to this finding. */
  sources: PrivacySignalSource[];
  /** Optional semantic reference for future executor resolution (e.g., 'profile.email'). */
  semanticReference?: string;
}

/** Metadata summarizing the privacy sanitization execution. */
export interface PrivacySanitizationMetadata {
  /** Epoch timestamp (ms) when sanitization was performed. */
  sanitizedAt: number;
  /** Total count of privacy findings detected. */
  totalFindings: number;
  /** Findings broken down by category. */
  categoryCounts: Record<PrivacyCategory, number>;
}

/**
 * Sanitized page representation produced by the local privacy boundary.
 * Contains the structural PageRepresentation with sensitive textual values
 * replaced by deterministic redaction tokens, alongside privacy findings.
 */
export interface SanitizedPageRepresentation {
  pageRepresentation: PageRepresentation;
  findings: PrivacyFinding[];
  metadata: PrivacySanitizationMetadata;
}

/**
 * Coordinate space contract types — Phase 2F-1.
 */
export type {
  CoordinateConversionOptions,
  CoordinateScale,
  CoordinateSpaceMetadata,
  CssViewportRect,
  ScreenshotPixelRect
} from './coordinates.js';

import type { ActionType, IntendedAction } from './actions.js';

/**
 * Phase 3B — Execution Failure Reason categories.
 */
export type ExecutionFailureReason =
  | 'INVALID_ACTION'
  | 'INVALID_TARGET'
  | 'TARGET_NOT_FOUND'
  | 'TARGET_NOT_ACTIONABLE'
  | 'TARGET_DISABLED'
  | 'TARGET_ROLE_MISMATCH'
  | 'TAB_NOT_FOUND'
  | 'EXECUTION_ERROR';

/**
 * Successful execution result.
 * Strictly contains safe metadata only: NEVER leaks typed text, passwords, or input values.
 */
export interface ExecutionSuccessResult {
  readonly success: true;
  readonly actionType: ActionType;
  readonly elementId: string;
  readonly actionId: string;
  readonly timestamp: number;
  /** Optional privacy-safe indicator that live DOM accepted the intended action value */
  readonly valueMatch?: boolean;
}

/**
 * Failed execution result.
 * Strictly contains structured failure reason and safe message: NEVER leaks sensitive values.
 */
export interface ExecutionFailureResult {
  readonly success: false;
  readonly actionType?: ActionType;
  readonly elementId?: string;
  readonly actionId?: string;
  readonly reason: ExecutionFailureReason;
  readonly message: string;
  readonly timestamp: number;
}

/** Complete execution result contract. */
export type ExecutionResult = ExecutionSuccessResult | ExecutionFailureResult;

/** Request payload for executing an IntendedAction in a browser tab. */
export interface ExecuteActionRequest {
  readonly action: IntendedAction;
  readonly tabId?: number;
}

/** Configuration options for the action executor. */
export interface ExecuteActionOptions {
  readonly timeoutMs?: number;
  readonly expectedEpoch?: number;
  /** Task cancellation signal; checked before dispatch and raced during IPC. */
  readonly signal?: AbortSignal;
  readonly navigationTracker?: {
    isStale(epoch: number): boolean;
    isClosed?: boolean;
    isRestricted?: boolean;
    currentUrl?: string;
  };
}
