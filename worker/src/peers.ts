import { isPhoneController, type Attachment } from "./wire";

/**
 * Connection order decides the host: the earliest *player*. Phone controllers
 * are listed separately and can never be host (see PHONE-CONTROLLER.md).
 * Attachments from before roles existed count as players.
 */
export function splitPeers<T extends { att: Attachment }>(sockets: T[]): { players: T[]; phoneControllers: T[] } {
  const ordered = [...sockets].sort((a, b) => a.att.joinedAt - b.att.joinedAt || a.att.id.localeCompare(b.att.id));
  return {
    players: ordered.filter((s) => !isPhoneController(s.att)),
    phoneControllers: ordered.filter((s) => isPhoneController(s.att)),
  };
}
