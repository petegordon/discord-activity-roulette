/**
 * What only the relay Worker writes: the frames it sends, the role it reads
 * from the relay URL, and the attachment it keeps on each socket. The names
 * the browser shares are in src/net/wire.ts and src/net/protocol.ts.
 */
import { FORMER_PHONE_CONTROLLER_PATH, PHONE_CONTROLLER_PATH, readRole, RELAY_ROLE_PARAM, ROLE, type Role } from "../../src/net/wire";

/**
 * Kept on each socket by the Durable Object (serializeAttachment), so it
 * survives hibernation. A deploy closes every socket, so no attachment written
 * by an earlier version is ever read. Attachments from before roles existed
 * have none.
 */
export type Attachment = { id: string; joinedAt: number; lastTwist?: number; role?: Role };

/** The role a connection asked for in the relay URL: a player when it gives none; null when it gives one this version doesn't know. */
export const roleFromRelayUrl = (url: URL): Role | null => readRole(url.searchParams.get(RELAY_ROLE_PARAM));

export const isPhoneController = (att: Attachment): boolean => att.role === ROLE.phoneController;

/** Sent to everyone whenever someone connects or leaves. `ids`: players in connection order, so ids[0] is host. */
export const peersFrame = (playerIds: string[], phoneControllerIds: string[]): string =>
  JSON.stringify({ type: "peers", ids: playerIds, phoneControllers: phoneControllerIds });

/** A relayed message. The Worker, not the sender, says who it is from and whether that is a phone controller. */
export const envelopeFrame = (sender: Attachment, to: unknown, msg: unknown): string =>
  JSON.stringify({ type: "env", env: { from: sender.id, to, msg, ...(isPhoneController(sender) ? { phoneController: true } : {}) } });

/**
 * The phone controller page used to be at /remote. A QR code still on a screen,
 * a link already shared or a phone tab left open asks for it once more, so send
 * it on to the page's new address with its query string. The key is in the
 * fragment, which the browser keeps across a redirect.
 */
export function movedPhoneControllerPage(url: URL): string | null {
  const path = url.pathname.replace(/\/$/, "").replace(/\.html$/, "");
  if (path !== FORMER_PHONE_CONTROLLER_PATH) return null;
  return new URL(PHONE_CONTROLLER_PATH + url.search, url.origin).toString();
}
