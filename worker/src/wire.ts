/**
 * WIRE NAMES, relay Worker side. Nothing in this file may be renamed.
 *
 * The names every client and the Worker share are in src/net/wire.ts (read
 * its header first). This file holds what only the Worker writes: the frames
 * it sends, the role it reads from the relay URL, and the attachment it keeps
 * on each hibernating WebSocket. Old tabs and sockets accepted before a
 * deploy must keep working, so the old word "remote" stays in all three; the
 * code calls the same thing a phone controller.
 */
import { RELAY_ROLE_PARAM, ROLE, type Role } from "../../src/net/wire";

/**
 * Kept on each socket by the Durable Object (serializeAttachment), so it
 * outlives hibernation and deploys. `role` holds the wire value: "player" or
 * "remote" (a phone controller). Attachments from before roles existed have none.
 */
export type Attachment = { id: string; joinedAt: number; lastTwist?: number; role?: Role };

/** The role a connection asked for in the relay URL. Anything but a phone controller is a player. */
export const roleFromRelayUrl = (url: URL): Role =>
  url.searchParams.get(RELAY_ROLE_PARAM) === ROLE.phoneController ? ROLE.phoneController : ROLE.player;

export const isPhoneController = (att: Attachment): boolean => att.role === ROLE.phoneController;

/** Sent to everyone whenever someone connects or leaves. `ids`: players in connection order, so ids[0] is host. */
export const peersFrame = (playerIds: string[], phoneControllerIds: string[]): string =>
  JSON.stringify({ type: "peers", ids: playerIds, remotes: phoneControllerIds });

/** A relayed message. The Worker, not the sender, says who it is from and whether that is a phone controller. */
export const envelopeFrame = (sender: Attachment, to: unknown, msg: unknown): string =>
  JSON.stringify({ type: "env", env: { from: sender.id, to, msg, ...(isPhoneController(sender) ? { remote: true } : {}) } });
