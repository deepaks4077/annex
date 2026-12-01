/** Fixed messages submitted by Memory after a person decides a card. */
export type MemoryDecision = 'accepted' | 'accepted with edits' | 'declined';

export function memoryDecisionMessage(cardId: string, decision: MemoryDecision): string {
  const words = decision === 'accepted with edits' ? "accepted with the person's edits" : decision;
  return `Memory card ${cardId}: ${words}.`;
}

export function memoryDecisionReply(message: string): string | undefined {
  const match =
    /^Memory card c_[\w-]+: (accepted|accepted with the person's edits|declined)\.$/.exec(message);
  if (!match) return;
  if (match[1] === 'declined') return 'Understood. I’ll leave memory as it was.';
  if (match[1] === 'accepted') return 'Done. I’ll use your updated memory.';
  return 'Done. I’ll use your edited wording.';
}
