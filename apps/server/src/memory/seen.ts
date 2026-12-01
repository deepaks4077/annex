import type { SeenSet } from '../harness/memory-port.ts';

export type SeenVersions = Exclude<SeenSet, 'off'>;
export type SeenRecord = {
  seen: SeenSet;
  /** Versioned note items. Keeps knowledge from this attempt distinct from what Alex knew before it. */
  noted?: SeenVersions;
  /** Earlier in this request, Alex received memory items even if the latest attempt carried none. */
  showedMemory?: true;
  /** An earlier attempt for this person message ran with memory off. */
  hadOffRequest?: true;
};
export type SeenHistory = { previous?: SeenRecord; recorded?: SeenRecord };

export function hadMemoryOff(record: SeenRecord | undefined): boolean {
  return record?.seen === 'off' || record?.hadOffRequest === true;
}

export function hasShownMemory(record: SeenRecord | undefined): boolean {
  return (
    record !== undefined &&
    (record.showedMemory === true || (record.seen !== 'off' && Object.keys(record.seen).length > 0))
  );
}

export function noteVersions(
  { previous: prior, recorded }: SeenHistory,
  seen: SeenSet,
  known: SeenVersions,
): SeenVersions {
  const previous = prior?.seen;
  if (!previous || previous === 'off' || seen === 'off') return {};
  return Object.fromEntries(
    Object.entries(seen).filter(([id, version]) => {
      if (previous[id] === version) return false;
      const alreadyRecorded = recorded?.seen;
      if (recorded?.seen === 'off' && recorded.noted?.[id] === version) return true;
      if (alreadyRecorded && alreadyRecorded !== 'off' && alreadyRecorded[id] === version)
        return !recorded.noted || recorded.noted[id] === version;
      return known[id] !== version;
    }),
  );
}
