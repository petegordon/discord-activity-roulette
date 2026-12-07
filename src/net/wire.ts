/**
 * The few names for a player's phone controller that the browser and the
 * relay Worker must spell the same way: the role a connection declares, and
 * the page a phone opens. The messages themselves are in protocol.ts. The
 * code and the wire use the same words (see PHONE-CONTROLLER.md), so nothing
 * here translates.
 *
 * test/wire.test.ts pins a whole session, frame by frame.
 */

/**
 * How a connection takes part. Sent to the relay as `?role=`, sent in PeerJS
 * connection metadata, and kept in the relay's socket attachment. A missing
 * role means a player.
 */
export const ROLE = { player: "player", phoneController: "phone-controller" } as const;
export type Role = (typeof ROLE)[keyof typeof ROLE];

/** The relay URL's query parameter that carries the role. Players leave it out. */
export const RELAY_ROLE_PARAM = "role";

/** What a connection's declared role means. `null`: a value this version doesn't know, so the connection is refused. */
export function readRole(declared: unknown): Role | null {
  if (declared === undefined || declared === null || declared === ROLE.player) return ROLE.player;
  return declared === ROLE.phoneController ? ROLE.phoneController : null;
}

/** The page a phone opens (phone.html). QR codes and shared links point here. */
export const PHONE_CONTROLLER_PATH = "/phone";

/**
 * Where that page was before the wire names were changed. The Worker
 * redirects it, query string and all, so a QR code already on a screen or a
 * phone tab left open still gets to the page.
 */
export const FORMER_PHONE_CONTROLLER_PATH = "/remote";

/**
 * sessionStorage, on the phone: where its key is kept so a refresh doesn't
 * need the link again. Stored data outlives a deploy, so this key keeps the
 * old word "remote".
 */
export const phoneControllerKeyStorageKey = (room: string) => `roulette.remote.${room}`;
