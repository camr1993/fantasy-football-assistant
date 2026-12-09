/**
 * The extension version that first understood every recommendation kind the
 * server can produce.
 *
 * MOVE arrived in 1.6.0. Older builds branch on `recommendation === 'START'`
 * and fall through to the bench case for anything else, so an unrecognised
 * kind renders as a red "bench this player" badge on a player they are being
 * told to keep starting.
 *
 * The Chrome Web Store rolls an update out over days, so for that whole
 * window both versions are live against the same function. Rather than
 * ordering the two deploys around it, the server asks who it is talking to
 * and holds back anything the caller cannot render.
 */
const SLOT_CHANGE_MIN_VERSION = [1, 6, 0];

/**
 * Whether a client can render a MOVE recommendation.
 *
 * Anything we cannot positively identify as new enough is treated as old:
 * 1.5.0 sends no version at all, and a malformed one is not evidence of
 * support.
 */
export function supportsSlotChanges(version?: unknown): boolean {
  if (typeof version !== 'string') return false;

  const parts = version.split('.').map((part) => Number.parseInt(part, 10));
  if (parts.length === 0 || parts.some((part) => !Number.isFinite(part))) {
    return false;
  }

  for (let i = 0; i < SLOT_CHANGE_MIN_VERSION.length; i++) {
    // A manifest version may be shorter than three parts - "1.6" is 1.6.0
    const part = parts[i] ?? 0;
    if (part > SLOT_CHANGE_MIN_VERSION[i]) return true;
    if (part < SLOT_CHANGE_MIN_VERSION[i]) return false;
  }

  return true;
}
