import { describe, it, expect } from 'vitest';
import { composeAnswer } from './responseComposer.js';

describe('composeAnswer necessary-only cap', () => {
  const long =
    'This page is a DSA sheet. You have completed 15 of 495 problems. ' +
    'It includes many modules and sections with theory and practice. ' +
    'There is also a plan feature and online counters and more detail here.';

  it('caps simple Q&A to two short sentences by default', () => {
    const composed = composeAnswer(long);
    expect(composed.text).toContain('15 of 495');
    expect(composed.text).not.toContain('plan feature');
    expect(composed.text.length).toBeLessThanOrEqual(340);
  });

  it('allows longer answers when detail was requested', () => {
    const composed = composeAnswer(long, undefined, { detailRequested: true });
    expect(composed.text).toContain('plan feature');
  });
});
