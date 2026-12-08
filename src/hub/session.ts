import { KEY_RE } from "../net/identityKey";
import { hubFromReferrer, isHubRoom, type HubRoom } from "./play-handoff.js";

/**
 * A table opened from the House Tandem games hub (play.housetandem.com).
 *
 * The hub opens the game with its room in the URL fragment; takeHandoff()
 * reads it once and takes it out of the address bar. This remembers it for
 * the tab (sessionStorage), so a reload is still a hub table: it keeps the
 * "← Games" button and binds the same phone controller again.
 */
export type HubSession = {
  /** The hub's room on the House Tandem pad relay. */
  room: HubRoom;
  /** The hub to go back to (production, or the staging hub that opened us). */
  hub: string;
  /** The key of the phone controller this table made for the hub's first phone. */
  phoneKey?: string;
  /** The hub's phones have been sent their pages (the hub room is closed to them after that). */
  phonesSent?: boolean;
};

export const HUB_SESSION_KEY = "roulette.hub";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** sessionStorage, or null where it can't be used (private mode, sandboxed frames). */
export function tabStore(): Store | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/** A stored session, checked field by field; null if missing or not ours. */
export function parseHubSession(raw: string | null): HubSession | null {
  if (!raw) return null;
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object" || !isHubRoom(v.room)) return null;
  const room = v.room as HubRoom;
  const s: HubSession = { room: { code: room.code, hostKey: room.hostKey, shared: room.shared }, hub: hubFromReferrer(String(v.hub ?? "")) };
  if (typeof v.phoneKey === "string" && KEY_RE.test(v.phoneKey)) s.phoneKey = v.phoneKey;
  if (v.phonesSent === true) s.phonesSent = true;
  return s;
}

export function saveHubSession(store: Store | null, s: HubSession) {
  try {
    store?.setItem(HUB_SESSION_KEY, JSON.stringify(s));
  } catch {
    // storage full or blocked; a reload just won't be a hub table
  }
}

export function clearHubSession(store: Store | null) {
  try {
    store?.removeItem(HUB_SESSION_KEY);
  } catch {
    // blocked
  }
}

/**
 * The startup decision. `taken` is takeHandoff()'s result: a room in the URL
 * starts a new hub session (and replaces any old one); otherwise this tab's
 * stored session, if any, carries on. Inside Discord there is never one.
 */
export function startHubSession(taken: HubRoom | null, referrer: string, store: Store | null, inDiscord = false): HubSession | null {
  if (inDiscord) return null;
  if (taken && isHubRoom(taken)) {
    const s: HubSession = { room: taken, hub: hubFromReferrer(referrer) };
    saveHubSession(store, s);
    return s;
  }
  let raw: string | null = null;
  try {
    raw = store?.getItem(HUB_SESSION_KEY) ?? null;
  } catch {
    // blocked
  }
  return parseHubSession(raw);
}

/**
 * The name to play under without asking, or null to ask. A hub table is
 * played from the couch with a phone, so it doesn't stop for a keyboard: it
 * uses the saved name, or "TV" (not saved, so it never replaces a real one).
 */
export function nameWithoutAsking(stored: string | null, fromHub: boolean): string | null {
  return stored || (fromHub ? "TV" : null);
}

/** Whether this start should bind a phone controller for the hub: on the first start, or again with the key it made. */
export function shouldBindHubPhone(s: HubSession | null): boolean {
  return !!s && (!s.phonesSent || !!s.phoneKey);
}
