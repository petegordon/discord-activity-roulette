/**
 * WIRE NAMES. Nothing in this file may be renamed.
 *
 * The code calls a player's phone a "phone controller", and the link between
 * a player and their phone a PlayerControllerSlot (see PHONE-CONTROLLER.md).
 * It used to call the phone a "spinner remote" and the link a "pairing", and
 * those words are still what travels and what is stored: tabs stay open
 * across deploys, the relay Worker serves old and new clients at once, and QR
 * codes and shared links outlive both. So the old names are kept here, in one
 * place, and every other file uses the new ones through this module.
 *
 * test/wire.test.ts compares a whole session, byte for byte, with a capture
 * made before the rename.
 *
 * Shared by the browser and the Worker. worker/src/wire.ts holds the names
 * only the Worker writes.
 */

/**
 * How a connection takes part. Sent to the relay as `?role=`, sent in PeerJS
 * connection metadata, and kept in the relay's socket attachment. A missing
 * role means a player.
 */
export const ROLE = { player: "player", phoneController: "remote" } as const;
export type Role = (typeof ROLE)[keyof typeof ROLE];

/** The relay URL's query parameter that carries the role. Players leave it out. */
export const RELAY_ROLE_PARAM = "role";

/** Message types (`msg.t`) about a player's phone controller. */
export const MSG = {
  /** player → host: bind this phone controller to me, replacing any other */
  bindPlayerControllerSlot: "pair",
  /** player → host: unbind my phone controller */
  unbindPlayerControllerSlot: "unpair",
  /** phone controller → host, on (re)connect: please send the current state */
  phoneControllerHello: "remote-hello",
} as const;

export type BindPlayerControllerSlotMsg = { t: typeof MSG.bindPlayerControllerSlot; remoteId: string };
export type UnbindPlayerControllerSlotMsg = { t: typeof MSG.unbindPlayerControllerSlot };
export type PhoneControllerHelloMsg = { t: typeof MSG.phoneControllerHello };
export type PhoneControllerMsg = BindPlayerControllerSlotMsg | UnbindPlayerControllerSlotMsg | PhoneControllerHelloMsg;

export const bindPlayerControllerSlotMsg = (phoneControllerId: string): BindPlayerControllerSlotMsg => ({
  t: MSG.bindPlayerControllerSlot,
  remoteId: phoneControllerId,
});
export const unbindPlayerControllerSlotMsg = (): UnbindPlayerControllerSlotMsg => ({ t: MSG.unbindPlayerControllerSlot });
export const phoneControllerHelloMsg = (): PhoneControllerHelloMsg => ({ t: MSG.phoneControllerHello });

/** The phone controller id a bind message asks for. Unchecked: it came off the wire. */
export const phoneControllerIdToBind = (msg: BindPlayerControllerSlotMsg): unknown => msg.remoteId;

/**
 * A player's PlayerControllerSlot, as it appears on each player in a "state"
 * message. There is no slot object on the wire: the slot exists while
 * `remoteId` is present.
 */
export type PlayerControllerSlotFields = {
  /** Id of the phone controller bound to this player. */
  remoteId?: string;
  /** Whether that phone controller is Available (connected) right now. */
  remoteOnline?: boolean;
};

/** The id of the phone controller bound to this player, if a slot exists. */
export const phoneControllerIdOf = (player: PlayerControllerSlotFields): string | undefined => player.remoteId;

/** Whether the player's phone controller is Available. Undefined when no slot exists. */
export const phoneControllerAvailable = (player: PlayerControllerSlotFields): boolean | undefined => player.remoteOnline;

/** Host only: record a new slot. Its phone controller is Unavailable until the transport reports it connected. */
export function writePlayerControllerSlot(player: PlayerControllerSlotFields, phoneControllerId: string) {
  player.remoteId = phoneControllerId;
  player.remoteOnline = false;
}

/** Host only: remove the player's slot. */
export function erasePlayerControllerSlot(player: PlayerControllerSlotFields) {
  delete player.remoteId;
  delete player.remoteOnline;
}

/** Host only: record whether the player's phone controller is Available. */
export function writePhoneControllerAvailable(player: PlayerControllerSlotFields, available: boolean) {
  player.remoteOnline = available;
}

/**
 * On an envelope: the sender connected as a phone controller. Set by the
 * relay or the PeerJS host, never taken from the sender.
 */
export type SentByPhoneControllerField = { remote?: boolean };

export const sentByPhoneController = (env: SentByPhoneControllerField): boolean => env.remote === true;

/** PeerJS host: stamp an incoming envelope with who really sent it. */
export const stampSender = <E extends object>(env: E, from: string, byPhoneController: boolean) => ({
  ...env,
  from,
  remote: byPhoneController,
});

/** The relay's "peers" frame lists phone controllers apart from players, under this key. */
export type RelayPeersPhoneControllersField = { remotes?: unknown };
export const phoneControllerIdsIn = (peersFrame: RelayPeersPhoneControllersField): unknown => peersFrame.remotes;

/**
 * The page a phone opens. QR codes and shared links point here, so the route
 * (and remote.html behind it) keeps its name.
 */
export const PHONE_CONTROLLER_PATH = "/remote";

/** sessionStorage, on the phone: where its key is kept so a refresh doesn't need the link again. */
export const phoneControllerKeyStorageKey = (room: string) => `roulette.remote.${room}`;
