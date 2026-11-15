export const SIDEBAR_MAX_PCT = 40;
export const CHAT_MIN_PX = 480;
export const SIDEBAR_MIN_PX = 200;
export const SIDEBAR_DEFAULT_PX = 280;

/** The divider consumes no space: its hit area straddles the two columns. */
export function sidebarSize(requested: number, appWidth: number) {
  const narrow = appWidth < SIDEBAR_MIN_PX + CHAT_MIN_PX;
  const max = Math.max(
    SIDEBAR_MIN_PX,
    Math.min((appWidth * SIDEBAR_MAX_PCT) / 100, appWidth - CHAT_MIN_PX),
  );
  const preferred = Number.isFinite(requested) ? requested : SIDEBAR_DEFAULT_PX;
  return { width: Math.max(SIDEBAR_MIN_PX, Math.min(preferred, max)), max, narrow };
}
