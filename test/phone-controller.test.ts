import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HostAuthority } from "../src/game/host";
import type { Envelope, Msg, Target } from "../src/net/protocol";
import { RelayTransport } from "../src/net/relay";
import { FORMER_PHONE_CONTROLLER_PATH, phoneControllerKeyStorageKey, PHONE_CONTROLLER_PATH, readRole, ROLE, type Role } from "../src/net/wire";
import { Room } from "../src/net/room";
import { Emitter, type Transport, type TransportEvents } from "../src/net/transport";
import { motionVerdict, type MotionEnv } from "../src/platform/capabilities";
import { splitPeers } from "../worker/src/peers";
import { movedPhoneControllerPage } from "../worker/src/wire";
import { DISCORD_ROOM_RE, discordRoom, roomTicket, verifyRoomTicket } from "../worker/src/roomTicket";

const R1 = "0123456789abcdef";
const R2 = "fedcba9876543210";
/** What a player with a slot looks like in a "state" message. */
const slot = (phoneControllerId: string, available: boolean) => ({ phoneControllerId, phoneControllerAvailable: available });
const bind = (phoneControllerId: string): Msg => ({ t: "bind-phone-controller", phoneControllerId });
const unbind = (): Msg => ({ t: "unbind-phone-controller" });
const phoneControllerHelloMsg = (): Msg => ({ t: "phone-controller-hello" });
const spinMsg: Msg = { t: "spin", input: { wheel: 3, ball: 0.5, source: "motion" } };

function setupHost() {
  let now = 1000;
  let id = 0;
  const host = new HostAuthority({ selfId: "a", now: () => now, newId: () => `roll-${++id}` });
  host.join("a", { name: "A" });
  host.join("b", { name: "B" });
  return { host, advance: (ms: number) => (now += ms) };
}

describe("HostAuthority PlayerControllerSlots", () => {
  it("binds a phone controller to a player and broadcasts it", () => {
    const { host } = setupHost();
    const [state] = host.handle("a", bind(R1));
    expect(state.t).toBe("state");
    expect(host.players[0]).toMatchObject(slot(R1, false));
  });

  it("rejects malformed phone controller ids, player ids, and binding by non-players", () => {
    const { host } = setupHost();
    expect(host.handle("a", bind("nope"))).toEqual([]);
    expect(host.handle("a", bind("b"))).toEqual([]);
    expect(host.handle("zz", bind(R1))).toEqual([]);
  });

  it("spins for the slot's player when it's their turn, and only then", () => {
    const { host, advance } = setupHost();
    host.handle("a", bind(R1));
    host.handle("b", bind(R2));
    host.start(10); // a spins first
    expect(host.handle(R2, spinMsg, true)).toEqual([]); // b's phone controller, not b's turn
    const [roll] = host.handle(R1, spinMsg, true);
    expect(roll).toMatchObject({ t: "spun", plan: { spinner: "a" } });
    expect(roll.t === "spun" && roll.landsInMs).toBe(8250);
    advance(5000);
    expect(host.handle("c0ffee00c0ffee00", spinMsg, true)).toEqual([]); // a phone controller no slot holds
  });

  it("only lets phone controllers ask for state and spin", () => {
    const { host } = setupHost();
    host.handle("a", bind(R1));
    expect(host.handle(R1, { t: "hello", player: { name: "Sneaky" } }, true)).toEqual([]);
    expect(host.handle(R1, bind(R2), true)).toEqual([]);
    expect(host.handle(R1, unbind(), true)).toEqual([]);
    expect(host.players).toHaveLength(2);
    expect(host.handle(R1, phoneControllerHelloMsg(), true)[0].t).toBe("state");
  });

  it("binding again replaces the old slot, and a phone controller is in at most one slot", () => {
    const { host } = setupHost();
    host.handle("a", bind(R1));
    host.handle("a", bind(R2));
    host.start(10);
    expect(host.handle(R1, spinMsg, true)).toEqual([]); // the old link is dead
    host.handle("b", bind(R2));
    expect(host.players.find((p) => p.id === "a")!.phoneControllerId).toBeUndefined();
    expect(host.players.find((p) => p.id === "b")!.phoneControllerId).toBe(R2);
  });

  it("unbinds, tracks Available and Unavailable, and keeps slots across a migration", () => {
    const { host } = setupHost();
    host.handle("a", bind(R1));
    expect(host.updatePhoneControllerAvailability(new Set(["a", "b", R1]))[0]?.t).toBe("state");
    expect(host.updatePhoneControllerAvailability(new Set(["a", "b", R1]))).toEqual([]); // no change, no broadcast
    expect(host.players[0].phoneControllerAvailable).toBe(true);

    const next = new HostAuthority({ selfId: "b" });
    next.restore(host.players, host.game);
    expect(next.players[0].phoneControllerId).toBe(R1);

    host.handle("a", unbind());
    expect(host.players[0].phoneControllerId).toBeUndefined();
  });
});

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

const env = (from: string, msg: Msg, to: Target = "host", phoneController?: boolean): Envelope => ({ from, to, msg, phoneController });

describe("Room with a phone controller", () => {
  it("as host: binds a slot, accepts the spinner's phone controller's twists and spins, and marks it Available", () => {
    const t = new FakeTransport();
    const room = new Room(t, { id: "h", key: "k", name: "H" });
    t.events.emit("host-change", true);
    t.events.emit("message", env("a", { t: "hello", player: { name: "A" } }));
    room.bindPlayerControllerSlot(R1);
    t.events.emit("peers", ["h", "a", R1]);
    expect(room.players[0]).toMatchObject({ id: "h", ...slot(R1, true) });

    room.start(10); // h spins first
    const twists: string[] = [];
    room.on("twist", (from) => twists.push(from));
    t.events.emit("message", env(R1, { t: "twist", rate: 2 }, "all", true));
    t.events.emit("message", env(R2, { t: "twist", rate: 2 }, "all", true));
    expect(twists).toEqual([R1]);

    const rolls: string[] = [];
    room.on("spun", (p) => rolls.push(p.spinner));
    t.events.emit("message", env(R1, spinMsg, "host", true));
    expect(rolls).toEqual(["h"]);
  });

  it("ignores a hello from a phone controller, so it can never join as a player", () => {
    const t = new FakeTransport();
    const room = new Room(t, { id: "h", key: "k", name: "H" });
    t.events.emit("host-change", true);
    t.events.emit("message", env(R1, { t: "hello", player: { name: "X" } }, "host", true));
    expect(room.players.map((p) => p.id)).toEqual(["h"]);
  });

  it("as a phone controller: never takes the host role, and asks the host for state", () => {
    const t = new FakeTransport();
    const room = new Room(t, { id: R1, key: "k", name: "phone controller" }, Date.now, ROLE.phoneController);
    t.events.emit("host-change", true);
    expect(room.isHost).toBe(false);
    expect(t.sent).toEqual([{ msg: phoneControllerHelloMsg(), to: "host" }]);
    room.spin(spinMsg.t === "spin" ? spinMsg.input : (null as never));
    expect(t.sent.at(-1)).toMatchObject({ msg: { t: "spin" }, to: "host" });
  });
});

describe("RelayTransport roles", () => {
  class FakeSocket {
    static OPEN = 1;
    static instances: FakeSocket[] = [];
    readyState = 0;
    onopen?: () => void;
    onmessage?: (e: { data: string }) => void;
    onclose?: () => void;
    constructor(public url: string) {
      FakeSocket.instances.push(this);
    }
    send() {}
    close() {}
  }
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("location", { href: "https://roulette.example/" });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("sends role and ticket, and gives the host phone controllers as peers", async () => {
    const relay = new RelayTransport("ROOM", "h", "key", "/api", { ticket: "t1" });
    const peers: string[][] = [];
    relay.on("peers", (ids) => peers.push(ids));
    const done = relay.connect();
    const ws = FakeSocket.instances.at(-1)!;
    expect(ws.url).toContain("ticket=t1");
    expect(ws.url).not.toContain("role=");
    ws.readyState = 1;
    ws.onopen?.();
    ws.onmessage?.({ data: JSON.stringify({ type: "peers", ids: ["h", "a"], phoneControllers: [R1] }) });
    await done;
    expect(relay.isHost).toBe(true);
    expect(peers.at(-1)).toEqual(["h", "a", R1]);
    relay.close();

    const phone = new RelayTransport("ROOM", R1, "key", "/api", { role: ROLE.phoneController });
    void phone.connect();
    expect(FakeSocket.instances.at(-1)!.url).toContain("role=phone-controller");
    phone.close();
  });
});

describe("relay host election", () => {
  const sock = (id: string, joinedAt: number, role?: Role) => ({ att: { id, joinedAt, role } });

  it("never makes a phone controller the host, even if it connected first", () => {
    const { players, phoneControllers } = splitPeers([sock("b", 3), sock(R1, 1, ROLE.phoneController), sock("a", 2, ROLE.player)]);
    expect(players.map((s) => s.att.id)).toEqual(["a", "b"]);
    expect(phoneControllers.map((s) => s.att.id)).toEqual([R1]);
  });

  it("treats sockets from before roles existed as players", () => {
    expect(splitPeers([sock("a", 1)]).players).toHaveLength(1);
  });
});

describe("Discord room tickets", () => {
  it("derives a stable room that hides the instance id", async () => {
    const room = await discordRoom("secret", "i-123-gc-456-789");
    expect(room).toMatch(DISCORD_ROOM_RE);
    expect(room).not.toContain("123");
    expect(await discordRoom("secret", "i-123-gc-456-789")).toBe(room);
    expect(await discordRoom("other", "i-123-gc-456-789")).not.toBe(room);
  });

  it("binds a ticket to the room, the player and the secret", async () => {
    const room = await discordRoom("secret", "inst");
    const ticket = await roomTicket("secret", room, R1);
    expect(await verifyRoomTicket("secret", room, R1, ticket)).toBe(true);
    expect(await verifyRoomTicket("secret", room, R2, ticket)).toBe(false);
    expect(await verifyRoomTicket("other", room, R1, ticket)).toBe(false);
    expect(await verifyRoomTicket("secret", await discordRoom("secret", "x"), R1, ticket)).toBe(false);
    expect(await verifyRoomTicket("secret", room, R1, undefined)).toBe(false);
  });

  it("standalone room codes can't be mistaken for Discord rooms", () => {
    expect(DISCORD_ROOM_RE.test("ABC123")).toBe(false);
    expect(DISCORD_ROOM_RE.test("D0123456789ABCDEF0123456789ABCD")).toBe(false);
  });
});

describe("motionVerdict", () => {
  const phone: MotionEnv = {
    hasApi: true,
    hasRequestPermission: false,
    policyAllows: true,
    inDiscord: false,
    coarsePointer: true,
    touchPoints: 5,
    forceOff: false,
  };

  it("probes on an ordinary phone", () => expect(motionVerdict(phone)).toBe("probe"));
  it("asks on iOS", () => expect(motionVerdict({ ...phone, hasRequestPermission: true, policyAllows: null })).toBe("needs-permission"));
  it("is blocked when the frame's policy forbids it (Discord on Android)", () =>
    expect(motionVerdict({ ...phone, inDiscord: true, policyAllows: false })).toBe("blocked"));
  it("is blocked in Discord when the browser can't say (iOS)", () =>
    expect(motionVerdict({ ...phone, inDiscord: true, hasRequestPermission: true, policyAllows: null })).toBe("blocked"));
  it("works in Discord if Discord ever allows it", () => expect(motionVerdict({ ...phone, inDiscord: true })).toBe("probe"));
  it("is unavailable on a desktop", () =>
    expect(motionVerdict({ ...phone, coarsePointer: false, touchPoints: 0, hasRequestPermission: true })).toBe("unavailable"));
  it("is unavailable without the API, or with ?nomotion", () => {
    expect(motionVerdict({ ...phone, hasApi: false })).toBe("unavailable");
    expect(motionVerdict({ ...phone, forceOff: true })).toBe("unavailable");
  });
});

describe("phone controller links", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("put the key in the fragment and round-trip", async () => {
    vi.stubGlobal("location", { search: "", href: "https://roulette.example/", origin: "https://roulette.example" });
    const { phoneControllerLink, parsePhoneControllerLink } = await import("../src/phone-controller/link");
    const key = "0123456789abcdef0123456789abcdef";
    const link = phoneControllerLink("d0123456789abcdef0123456789abc", "relay", key, "https://roulette.housetandem.com");
    expect(link).toBe(`https://roulette.housetandem.com/phone?room=d0123456789abcdef0123456789abc&t=relay#k=${key}`);
    expect(parsePhoneControllerLink(link)).toEqual({ room: "d0123456789abcdef0123456789abc", transport: "relay", key });
    expect(parsePhoneControllerLink("https://x/phone?room=AB&t=peerjs#k=bad")).toEqual({ room: "AB", transport: "peerjs", key: null });
    expect(parsePhoneControllerLink("https://x/phone")).toBeNull();
  });
});

describe("wire names", () => {
  it("says phone controller on the wire", () => {
    expect(ROLE).toEqual({ player: "player", phoneController: "phone-controller" });
    expect(PHONE_CONTROLLER_PATH).toBe("/phone");
  });

  it("keeps the phone's sessionStorage key, which outlives a deploy", () => {
    expect(phoneControllerKeyStorageKey("ROOM")).toBe("roulette.remote.ROOM");
  });

  it("reads a missing role as a player and refuses one it doesn't know", () => {
    expect(readRole(null)).toBe("player");
    expect(readRole(undefined)).toBe("player");
    expect(readRole("player")).toBe("player");
    expect(readRole("phone-controller")).toBe("phone-controller");
    expect(readRole("remote")).toBeNull(); // what a phone page loaded before the rename still says
    expect(readRole("")).toBeNull();
  });
});

describe("the phone controller page's old address", () => {
  const moved = (href: string) => movedPhoneControllerPage(new URL(href));

  it("is redirected to the new one with its query string", () => {
    expect(FORMER_PHONE_CONTROLLER_PATH).toBe("/remote");
    expect(moved("https://roulette.housetandem.com/remote?room=AB12&t=relay")).toBe("https://roulette.housetandem.com/phone?room=AB12&t=relay");
    expect(moved("https://roulette.housetandem.com/remote?room=AB12&t=peerjs&debug")).toBe("https://roulette.housetandem.com/phone?room=AB12&t=peerjs&debug");
    expect(moved("https://roulette.housetandem.com/remote")).toBe("https://roulette.housetandem.com/phone");
    expect(moved("https://roulette.housetandem.com/remote/?room=AB12")).toBe("https://roulette.housetandem.com/phone?room=AB12");
    expect(moved("https://roulette.housetandem.com/remote.html?room=AB12")).toBe("https://roulette.housetandem.com/phone?room=AB12");
  });

  it("is the only address redirected", () => {
    for (const path of ["/", "/phone", "/remotes", "/remote/x", "/api/remote", "/practice"]) expect(moved("https://roulette.housetandem.com" + path)).toBeNull();
  });
});
