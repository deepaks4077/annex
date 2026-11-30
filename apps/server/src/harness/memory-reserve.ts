import { COMPACTION_ROOM_CAP } from './compaction.ts';

/** Headroom for a first snapshot and a change note (point 8). */
export function memoryExtraReserve(
  memoryTotal: number,
  contextWindow: number,
  roomCap = COMPACTION_ROOM_CAP,
): number {
  return Math.floor(Math.min(1.25 * memoryTotal, 0.05 * Math.min(contextWindow, roomCap)));
}
