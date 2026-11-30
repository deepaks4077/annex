import type { SeenSet } from '../harness/memory-port.ts';

export type SeenVersions = Exclude<SeenSet, 'off'>;
export type SeenRecord = {
  seen: SeenSet;
  /** Versioned note items. Keeps knowledge from this attempt distinct from what Alex knew before it. */
  noted?: SeenVersions;
  /** Earlier in this request, Alex received memory items even if the latest attempt carried none. */
  showedMemory?: true;
};
export type SeenHistory = { previous?: SeenSet; recorded?: SeenRecord };

export function hasShownMemory(record: SeenRecord | undefined): boolean {
  return (
    record !== undefined &&
    (record.showedMemory === true || (record.seen !== 'off' && Object.keys(record.seen).length > 0))
  );
}

export function noteVersions(
  { previous, recorded }: SeenHistory,
  seen: SeenSet,
  known: SeenVersions,
): SeenVersions {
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
