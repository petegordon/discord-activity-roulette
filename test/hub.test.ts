import { describe, expect, it } from "vitest";
import { HostAuthority } from "../src/game/host";
import { nextTile } from "../src/hub/nav.js";
import { backToGamesUrl, handoffFragment, hubPhoneUrl, isAllowedPhoneUrl, PLAY_HUB, takeHandoff } from "../src/hub/play-handoff.js";
import { HUB_SESSION_KEY, nameWithoutAsking, parseHubSession, shouldBindHubPhone, startHubSession } from "../src/hub/session";
import { CLIENT_BROADCASTS, isEnvelope, isNavAction, type Envelope, type Msg, type NavAction, type Target } from "../src/net/protocol";
import { Room } from "../src/net/room";
import { Emitter, type Transport, type TransportEvents } from "../src/net/transport";
import { ROLE } from "../src/net/wire";

// No @types/node here: type the two calls this needs.
const { existsSync, readFileSync } = (await import(/* @vite-ignore */ "node:fs" as string)) as {
  existsSync(p: URL): boolean;
  readFileSync(p: URL): Uint8Array;
};
const ROOM = { code: "ABCD23", hostKey: "0123456789abcdef0123456789abcdef", shared: "fedcba9876543210fedcba9876543210" };
const PHONE_KEY = "202122232425262728292a2b2c2d2e2f";

class FakeTransport implements Transport {
  readonly kind = "relay";
  isHost = false;
  sent: { msg: Msg; to: Target }[] = [];
  events = new Emitter<TransportEvents>();
  on<K extends keyof TransportEvents>(e: K, cb: TransportEvents[K]) {
    this.events.on(e, cb);
  }
  connect() {
    return Promise.resolve();
  }
  send(msg: Msg, to: Target) {
    this.sent.push({ msg, to });
  }
  close() {}
}

class MemoryStore {
  data = new Map<string, string>();
  getItem(k: string) {
    return this.data.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.data.set(k, v);
  }
  removeItem(k: string) {
    this.data.delete(k);
  }
}

describe("vendored hub files", () => {
  // The lab checked out next to this repo (skipped in CI, where it isn't).
  const lab = new URL("../../tandemonium-controller-lab/play/site/", import.meta.url);
  const ours = (f: string) => readFileSync(new URL("../src/hub/" + f, import.meta.url));
  it.skipIf(!existsSync(lab))("play-handoff.js is byte-for-byte the lab's handoff.js", () => {
    expect(ours("play-handoff.js")).toEqual(readFileSync(new URL("handoff.js", lab)));
  });
  it.skipIf(!existsSync(lab))("nav.js is the lab's nav.js", () => {
    expect(ours("nav.js")).toEqual(readFileSync(new URL("nav.js", lab)));
  });
});

describe("nextTile", () => {
  // A 3 × 2 grid, like a row of board spots above a row of buttons.
  const grid = [0, 1, 2, 3, 4, 5].map((i) => ({ x: (i % 3) * 100, y: Math.floor(i / 3) * 60, w: 80, h: 40 }));
  it("moves along rows and columns", () => {
    expect(nextTile(grid, 0, "right")).toBe(1);
    expect(nextTile(grid, 1, "down")).toBe(4);
    expect(nextTile(grid, 4, "left")).toBe(3);
    expect(nextTile(grid, 5, "up")).toBe(2);
  });
  it("stays put at an edge or on an unknown direction", () => {
    expect(nextTile(grid, 0, "left")).toBe(0);
    expect(nextTile(grid, 0, "up")).toBe(0);
    expect(nextTile(grid, 2, "sideways")).toBe(2);
  });
  it("prefers its own row over a nearer diagonal", () => {
    const rects = [
      { x: 0, y: 0, w: 10, h: 10 },
      { x: 30, y: 40, w: 10, h: 10 },
      { x: 120, y: 0, w: 10, h: 10 },
    ];
    expect(nextTile(rects, 0, "right")).toBe(2);
  });
});

describe("hub session (startup decision)", () => {
  it("a room in the URL starts a session, kept for a reload", () => {
    const store = new MemoryStore();
    const loc = { hash: "#" + handoffFragment(ROOM), pathname: "/", search: "?x=1" };
    let replaced = "";
    const taken = takeHandoff(loc, { state: null, replaceState: (_s, _u, url) => (replaced = String(url)) });
    expect(replaced).toBe("/?x=1");
    const s = startHubSession(taken, "https://play.housetandem.com/", store);
    expect(s).toEqual({ room: ROOM, hub: PLAY_HUB });
    // The reload after: no fragment any more, the tab's session carries on.
    expect(startHubSession(null, "", store)).toEqual({ room: ROOM, hub: PLAY_HUB });
  });

  it("remembers a staging hub, and falls back to the live hub for anyone else", () => {
    const staging = "https://play-hub-site-staging.pete-872.workers.dev/";
    expect(startHubSession(ROOM, staging + "phone", new MemoryStore())?.hub).toBe(staging);
    expect(startHubSession(ROOM, "https://evil.example/", new MemoryStore())?.hub).toBe(PLAY_HUB);
  });

  it("no room and nothing stored: not a hub table; never inside Discord", () => {
    expect(startHubSession(null, "https://play.housetandem.com/", new MemoryStore())).toBeNull();
    expect(startHubSession(ROOM, "", new MemoryStore(), true)).toBeNull();
    expect(startHubSession(null, "", null)).toBeNull();
  });

  it("parses only well-formed stored sessions", () => {
    expect(parseHubSession("not json")).toBeNull();
    expect(parseHubSession(JSON.stringify({ room: { ...ROOM, code: "x" }, hub: PLAY_HUB }))).toBeNull();
    const s = parseHubSession(JSON.stringify({ room: ROOM, hub: "https://evil.example/", phoneKey: "nope", phonesSent: "yes" }));
    expect(s).toEqual({ room: ROOM, hub: PLAY_HUB });
    expect(parseHubSession(JSON.stringify({ room: ROOM, hub: PLAY_HUB, phoneKey: PHONE_KEY, phonesSent: true }))).toEqual({
      room: ROOM,
      hub: PLAY_HUB,
      phoneKey: PHONE_KEY,
      phonesSent: true,
    });
    const store = new MemoryStore();
    store.setItem(HUB_SESSION_KEY, "{}");
    expect(startHubSession(null, "", store)).toBeNull();
  });

  it("a hub table plays as the saved name or TV, without asking", () => {
    expect(nameWithoutAsking("Pete", true)).toBe("Pete");
    expect(nameWithoutAsking(null, true)).toBe("TV");
    expect(nameWithoutAsking(null, false)).toBeNull();
    expect(nameWithoutAsking("Pete", false)).toBe("Pete");
  });

  it("binds a hub phone on the first start, and again only with the key it made", () => {
    expect(shouldBindHubPhone(null)).toBe(false);
    expect(shouldBindHubPhone({ room: ROOM, hub: PLAY_HUB })).toBe(true);
    expect(shouldBindHubPhone({ room: ROOM, hub: PLAY_HUB, phonesSent: true, phoneKey: PHONE_KEY })).toBe(true);
    expect(shouldBindHubPhone({ room: ROOM, hub: PLAY_HUB, phonesSent: true })).toBe(false);
  });

  it("the way back carries the hub's room for the TV and the phone", () => {
    expect(backToGamesUrl(ROOM, PLAY_HUB)).toBe(`${PLAY_HUB}#${handoffFragment(ROOM)}`);
    expect(hubPhoneUrl(ROOM, PLAY_HUB)).toBe(`${PLAY_HUB}phone?code=${ROOM.code}#k=${ROOM.shared}`);
    expect(isAllowedPhoneUrl(hubPhoneUrl(ROOM, PLAY_HUB), "https://roulette.housetandem.com")).toBe(true);
    expect(isAllowedPhoneUrl("https://evil.example/phone", "https://roulette.housetandem.com")).toBe(false);
    expect(isAllowedPhoneUrl("javascript:alert(1)", "https://roulette.housetandem.com")).toBe(false);
  });
});

describe("nav, games and go on the wire", () => {
  it("are known messages that a non-host may broadcast", () => {
    for (const msg of [{ t: "nav", a: "up" }, { t: "games" }, { t: "go", phoneControllerId: "p", url: "https://x" }]) {
      expect(isEnvelope({ from: "a", to: "all", msg })).toBe(true);
      expect(CLIENT_BROADCASTS.has(msg.t)).toBe(true);
    }
  });
  it("nav actions are exactly the D-pad, OK and Back", () => {
    for (const a of ["up", "down", "left", "right", "ok", "back"]) expect(isNavAction(a)).toBe(true);
    for (const a of ["UP", "select", "", null, 1]) expect(isNavAction(a)).toBe(false);
  });
});

/** A table (player "tv", host) with its phone controller "pc" bound, and another player "b" with phone "pb". */
function table() {
  const t = new FakeTransport();
  const room = new Room(t, { id: "tv", key: "k", name: "TV", hub: true });
  t.events.emit("host-change", true);
  t.events.emit("message", { from: "b", to: "host", msg: { t: "hello", player: { name: "B" } } });
  room.bindPlayerControllerSlot("00000000000000a1");
  t.events.emit("message", { from: "b", to: "host", msg: { t: "bind-phone-controller", phoneControllerId: "00000000000000b1" } });
  const navs: NavAction[] = [];
  let games = 0;
  room.on("nav", (a) => navs.push(a));
  room.on("games", () => games++);
  return { t, room, navs, games: () => games };
}

describe("Room: the phone controller's Menu", () => {
  const fromPhone = (from: string, msg: Msg, phoneController = true): Envelope => ({ from, to: "all", msg, phoneController });

  it("passes on presses from our own phone controller", () => {
    const { t, navs, games } = table();
    t.events.emit("message", fromPhone("00000000000000a1", { t: "nav", a: "left" }));
    t.events.emit("message", fromPhone("00000000000000a1", { t: "nav", a: "ok" }));
    t.events.emit("message", fromPhone("00000000000000a1", { t: "games" }));
    expect(navs).toEqual(["left", "ok"]);
    expect(games()).toBe(1);
  });

  it("ignores another player's phone, a player posing as our phone, and bad actions", () => {
    const { t, navs, games } = table();
    t.events.emit("message", fromPhone("00000000000000b1", { t: "nav", a: "up" }));
    t.events.emit("message", fromPhone("00000000000000b1", { t: "games" }));
    t.events.emit("message", fromPhone("00000000000000a1", { t: "nav", a: "up" }, false));
    t.events.emit("message", fromPhone("00000000000000a1", { t: "nav", a: "jump" as NavAction }));
    expect(navs).toEqual([]);
    expect(games()).toBe(0);
  });

  it("sends the Menu presses and the hub flag", () => {
    const { t, room } = table();
    expect(room.players.find((p) => p.id === "tv")?.hub).toBe(true);
    expect(room.players.find((p) => p.id === "b")?.hub).toBeUndefined();
    room.sendPhoneControllerTo("00000000000000a1", "https://play.housetandem.com/phone");
    expect(t.sent.at(-1)).toEqual({ to: "all", msg: { t: "go", phoneControllerId: "00000000000000a1", url: "https://play.housetandem.com/phone" } });
  });
});

describe("Room: go, on the phone controller", () => {
  function phone() {
    const t = new FakeTransport();
    const room = new Room(t, { id: "00000000000000a1", key: "k", name: "phone controller" }, Date.now, ROLE.phoneController);
    const host = table();
    t.events.emit("message", { from: "tv", to: "all", msg: { t: "state", players: host.room.players, game: host.room.game, hostId: "tv" } });
    const went: string[] = [];
    room.on("go", (url) => went.push(url));
    return { t, room, went };
  }
  const go = (from: string, phoneControllerId: string, url = "https://play.housetandem.com/phone"): Envelope => ({
    from,
    to: "all",
    msg: { t: "go", phoneControllerId, url },
  });

  it("follows a go from the player whose slot holds it, addressed to it", () => {
    const { t, went } = phone();
    t.events.emit("message", go("tv", "00000000000000a1"));
    expect(went).toEqual(["https://play.housetandem.com/phone"]);
  });

  it("ignores a go for another phone, from another player, or from a phone", () => {
    const { t, went } = phone();
    t.events.emit("message", go("tv", "00000000000000b1"));
    t.events.emit("message", go("b", "00000000000000a1"));
    t.events.emit("message", { ...go("tv", "00000000000000a1"), phoneController: true });
    t.events.emit("message", go("tv", "00000000000000a1", "https://x/" + "a".repeat(3000)));
    expect(went).toEqual([]);
  });

  it("the hub's phone page names the table's player as having come from the hub", () => {
    const { room } = phone();
    expect(room.players.find((p) => p.phoneControllerId === "00000000000000a1")?.hub).toBe(true);
  });
});

describe("HostAuthority: hub flag", () => {
  it("keeps only a literal true, and drops it when a later hello leaves it out", () => {
    const a = new HostAuthority({ selfId: "h" });
    a.join("x", { name: "X", hub: "yes" });
    expect(a.players[0].hub).toBeUndefined();
    a.join("x", { name: "X", hub: true });
    expect(a.players[0].hub).toBe(true);
    a.join("x", { name: "X" });
    expect(a.players[0].hub).toBeUndefined();
  });
});

describe("Room: binding a phone controller that is already connected", () => {
  it("marks it Available at once (a reloaded hub table binds the phone that never left)", () => {
    const t = new FakeTransport();
    const room = new Room(t, { id: "tv", key: "k", name: "TV" });
    t.events.emit("host-change", true);
    t.events.emit("peers", ["tv", "00000000000000a1"]);
    room.bindPlayerControllerSlot("00000000000000a1");
    expect(room.players[0]).toMatchObject({ phoneControllerId: "00000000000000a1", phoneControllerAvailable: true });
  });
  it("leaves a phone that isn't connected yet Unavailable", () => {
    const t = new FakeTransport();
    const room = new Room(t, { id: "tv", key: "k", name: "TV" });
    t.events.emit("host-change", true);
    t.events.emit("peers", ["tv"]);
    room.bindPlayerControllerSlot("00000000000000a1");
    expect(room.players[0].phoneControllerAvailable).toBe(false);
  });
});
