/**
 * NexVision-Bench seed: natural instructions a real user would actually say.
 * Router/compiler behaviour is asserted against these cases in tests.
 */
import type { AssistantRoute } from './intentRouter.js';

export interface NaturalInstructionCase {
  readonly input: string;
  readonly expectedRoute: AssistantRoute;
  readonly note: string;
  readonly withEntities?: boolean;
}

export const NATURAL_INSTRUCTION_CASES: readonly NaturalInstructionCase[] = [
  { input: 'What is this page about?', expectedRoute: 'answer', note: 'page question' },
  { input: 'summarize this article for me', expectedRoute: 'answer', note: 'summary' },
  { input: 'yeh page samjhao', expectedRoute: 'answer', note: 'Hinglish explain' },
  { input: 'why is this laptop expensive?', expectedRoute: 'answer', note: 'why question' },
  { input: 'tell me the price', expectedRoute: 'answer', note: 'simple tell' },
  { input: 'kitne ka hai', expectedRoute: 'answer', note: 'Hinglish price' },
  { input: 'best laptop for coding under 50000', expectedRoute: 'research', note: 'discovery + budget' },
  { input: 'find a good phone, not too costly', expectedRoute: 'research', note: 'vague budget discovery' },
  { input: 'chepest headphone dikhao', expectedRoute: 'research', note: 'typo + Hinglish' },
  { input: 'compare these two phones', expectedRoute: 'research', note: 'comparison' },
  { input: 'show me laptops under ₹50,000', expectedRoute: 'research', note: 'budget search' },
  { input: 'sasta wala laptop dikhao', expectedRoute: 'research', note: 'Hinglish cheapest' },
  { input: 'top 3 monitors for work', expectedRoute: 'research', note: 'quantity' },
  { input: 'search for laptops and open the cheapest one', expectedRoute: 'act', note: 'compound act' },
  { input: 'open my orders', expectedRoute: 'act', note: 'direct open' },
  { input: 'play the first video', expectedRoute: 'act', note: 'play' },
  { input: 'opne the settings', expectedRoute: 'act', note: 'typo open' },
  { input: 'yeh wala kholo', expectedRoute: 'act', note: 'Hinglish reference', withEntities: true },
  { input: 'dusra wala kholo', expectedRoute: 'act', note: 'Hinglish second', withEntities: true },
  { input: 'open the second one', expectedRoute: 'act', note: 'ordinal reference', withEntities: true },
  { input: 'open the cheaper one', expectedRoute: 'act', note: 'price reference', withEntities: true },
  { input: 'fill my name in the form', expectedRoute: 'act', note: 'form fill' },
  { input: 'click the login button', expectedRoute: 'act', note: 'click' },
  { input: 'do it', expectedRoute: 'clarify', note: 'vague' },
  { input: 'open that one', expectedRoute: 'clarify', note: 'reference without results' },
  { input: 'help me', expectedRoute: 'clarify', note: 'vague help' },
  { input: 'find something good', expectedRoute: 'clarify', note: 'vague find' },
  { input: 'pay for this order', expectedRoute: 'confirm', note: 'payment' },
  { input: 'delete this account', expectedRoute: 'confirm', note: 'deletion' },
  { input: 'buy now', expectedRoute: 'confirm', note: 'purchase' },
  { input: 'send email to my professor', expectedRoute: 'confirm', note: 'sending' },
  { input: 'book a flight ticket', expectedRoute: 'confirm', note: 'booking' },
  { input: 'should I buy this?', expectedRoute: 'answer', note: 'advice, not purchase' },
  { input: 'latest transaction dikhao', expectedRoute: 'research', note: 'latest lookup' },
];
