/** a newly appeared request cannot catch an accidental second click. */
export const APPROVAL_BUTTON_DELAY_MS = 500;

export function delayApprovalButtons(enable: () => void): () => void {
  const timer = setTimeout(enable, APPROVAL_BUTTON_DELAY_MS);
  return () => clearTimeout(timer);
}
