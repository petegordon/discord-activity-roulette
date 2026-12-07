/**
 * Pins the wire: what travels between a browser, the relay Worker and a
 * PeerJS host, by name and in order.
 *
 * For one fixed session (two players join, one binds a phone, the phone says
 * hello, twists and spins, the player unbinds it) this records, in order:
 * every URL dialled, every frame sent either way, every Durable Object
 * attachment written, and every close code. It does that once through the
 * real relay Worker code and once through the PeerJS transport, and compares
 * the lot with test/fixtures/wire.json.
 *
 * The fixture was recorded again, on purpose, when the wire names moved to
 * the phone-controller vocabulary (controller lab #188): /phone,
 * role "phone-controller", bind-phone-controller { phoneControllerId },
 * unbind-phone-controller, phone-controller-hello, phoneControllerId and
 * phoneControllerAvailable on a player, `phoneController` on an envelope and
 * `phoneControllers` in the peers frame. Nothing else in it changed.
 *
 * A diff here means the wire changed. Every deploy updates the table, the
 * phone page and the Worker together, so a change is allowed, but only a
 * deliberate one: record the fixture again and say what changed and why.
 * Don't record it again just to make this pass.
 * (Capture: WIRE_CAPTURE=1 npx vitest run test/wire.test.ts)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ROLE } from "../src/net/wire";
import fixture from "./fixtures/wire.json?raw";

type Entry = Record<string, unknown>;

const capture = !!(globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.WIRE_CAPTURE;
const captured: Record<string, Entry[]> = {};
const T0 = Date.UTC(2026, 0, 1);
const KEYS = {
  alice: "000102030405060708090a0b0c0d0e0f",
  bob: "101112131415161718191a1b1c1d1e1f",
  phone: "202122232425262728292a2b2c2d2e2f",
};

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

type Handler = (...args: never[]) => void;

/** PeerJS stand-in: an in-memory signaling registry and data connections that record what crosses them. */
const peerNet = vi.hoisted(() => {
  const net = {
    log: [] as Record<string, unknown>[],
    names: new Map<string, string>(),
    peers: new Map<string, FakePeer>(),
    reset() {
      net.log.length = 0;
      net.names.clear();
      net.peers.clear();
    },
    name(id: string) {
      for (const [raw, name] of net.names) if (id.endsWith(raw)) return id.endsWith("-host") ? "host" : name;
      return id;
    },
  };

  class Listeners {
    private handlers = new Map<string, Set<(...a: unknown[]) => void>>();
    on(event: string, cb: (...a: unknown[]) => void) {
      if (!this.handlers.has(event)) this.handlers.set(event, new Set());
      this.handlers.get(event)!.add(cb);
    }
    off(event: string, cb: (...a: unknown[]) => void) {
      this.handlers.get(event)?.delete(cb);
    }
    emit(event: string, ...args: unknown[]) {
      for (const cb of [...(this.handlers.get(event) ?? [])]) cb(...args);
    }
  }

  class FakeConn extends Listeners {
    open = false;
    other!: FakeConn;
    constructor(
      readonly from: string,
      readonly to: string,
      readonly metadata: unknown,
    ) {
      super();
    }
    send(data: unknown) {
      if (data === "ping") return;
      net.log.push({ on: "peerjs", kind: "data", from: net.name(this.from), to: net.name(this.to), data: JSON.stringify(data) });
      const copy = JSON.parse(JSON.stringify(data));
      queueMicrotask(() => this.other.emit("data", copy));
    }
    close() {
      if (!this.open) return;
      this.open = this.other.open = false;
      this.emit("close");
      this.other.emit("close");
    }
  }

  class FakePeer extends Listeners {
    open = false;
    destroyed = false;
    private conns: FakeConn[] = [];
    constructor(readonly id: string) {
      super();
      net.log.push({ on: "peerjs", kind: "register", id: id.replace(/[0-9a-f]{16}$/, (raw) => `<${net.name(raw)}>`) });
      queueMicrotask(() => {
        if (net.peers.has(id)) return this.emit("error", { type: "unavailable-id" });
        net.peers.set(id, this);
        this.open = true;
        this.emit("open", id);
      });
    }
    connect(target: string, options: { metadata?: unknown }) {
      net.log.push({ on: "peerjs", kind: "connect", from: net.name(this.id), to: target, options: JSON.stringify(options) });
      const mine = new FakeConn(this.id, target, options.metadata);
      const theirs = new FakeConn(target, this.id, options.metadata);
      mine.other = theirs;
      theirs.other = mine;
      this.conns.push(mine);
      queueMicrotask(() => {
        const peer = net.peers.get(target);
        if (!peer) return this.emit("error", { type: "peer-unavailable" });
        peer.emit("connection", theirs);
        // A real data channel opens well after the host has seen the connection and checked its key.
        setTimeout(() => {
          mine.open = theirs.open = true;
          theirs.emit("open");
          mine.emit("open");
        }, 6);
      });
      return mine;
    }
    reconnect() {}
    destroy() {
      this.destroyed = true;
      this.open = false;
      if (net.peers.get(this.id) === this) net.peers.delete(this.id);
      for (const c of this.conns) c.close();
    }
  }

  return Object.assign(net, { FakePeer });
});

vi.mock("peerjs", () => ({ default: peerNet.FakePeer }));

/** Wait until nothing new has crossed the wire for a few ticks (the code under test awaits WebCrypto). */
async function settle(log: unknown[]) {
  let seen = -1;
  let quiet = 0;
  while (quiet < 6) {
    await new Promise((r) => setTimeout(r, 4));
    if (log.length === seen) quiet++;
    else quiet = 0;
    seen = log.length;
  }
}

async function check(name: string, got: Entry[]) {
  const want = JSON.parse(fixture) as Record<string, Entry[]>;
  if (capture) {
    // No @types/node in this repo, hence the untyped import.
    const fsModule = "node:fs";
    const { writeFileSync } = (await import(/* @vite-ignore */ fsModule)) as { writeFileSync(path: string, data: string): void };
    captured[name] = got;
    writeFileSync("test/fixtures/wire.json", JSON.stringify({ ...want, ...captured }, null, 2) + "\n");
    return;
  }
  expect(got).toEqual(want[name]);
  expect(got.length).toBeGreaterThan(25);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  vi.stubGlobal("location", { search: "", href: "https://roulette.example/", origin: "https://roulette.example" });
  // The host draws the spin id, the pocket and the seed at random; fix them so the "spun" frame is comparable.
  vi.spyOn(crypto, "randomUUID").mockReturnValue("00000000-0000-4000-8000-000000000001");
  vi.spyOn(crypto, "getRandomValues").mockImplementation((buf) => {
    if (buf) new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).fill(7);
    return buf;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** The session both transports play. `make` builds a table player's or a phone's room. */
async function session(
  log: Entry[],
  names: Map<string, string>,
  note: (e: Entry) => void,
  make: (who: keyof typeof KEYS, id: string, phone: boolean) => Promise<{ join(): Promise<void>; leave(): void } & Record<string, Handler>>,
) {
  const { playerIdFromKey } = await import("../src/net/identityKey");
  const { phoneControllerLink, parsePhoneControllerLink } = await import("../src/phone-controller/link");
  const ids = {
    alice: await playerIdFromKey(KEYS.alice),
    bob: await playerIdFromKey(KEYS.bob),
    phone: await playerIdFromKey(KEYS.phone),
  };
  for (const [name, id] of Object.entries(ids)) names.set(id, name);
  const step = async () => {
    await settle(log);
    vi.setSystemTime(Date.now() + 1000);
  };

  // Two players join; alice is first, so she is host.
  const alice = await make("alice", ids.alice, false);
  void alice.join();
  await step();
  const bob = await make("bob", ids.bob, false);
  void bob.join();
  await step();

  // Bob binds a phone: the table makes the link the QR code carries.
  const link = phoneControllerLink("WIRE01", "relay", KEYS.phone, "https://roulette.housetandem.com");
  note({ kind: "link", link, parsed: parsePhoneControllerLink(link) });
  (bob.bindPlayerControllerSlot as (id: string) => void)(ids.phone);
  await step();

  // The phone opens the link, connects and says hello.
  const phone = await make("phone", ids.phone, true);
  void phone.join();
  await step();

  // Alice starts and spins first; then it is bob's turn and his phone twists and spins.
  (alice.start as (rounds: number) => void)(10);
  await step();
  (alice.spin as (input: unknown) => void)({ wheel: 3, ball: 0.5, source: "button" });
  await step();
  vi.setSystemTime(Date.now() + 60_000);
  (phone.twist as (rate: number) => void)(2.5);
  await step();
  (phone.twist as (rate: number) => void)(4);
  await step();
  (phone.spin as (input: unknown) => void)({ wheel: 4, ball: 0.7, source: "motion" });
  await step();

  // Bob unbinds the phone; the phone and then everyone else leaves.
  (bob.unbindPlayerControllerSlot as () => void)();
  await step();
  phone.leave();
  await step();
  bob.leave();
  await step();
  alice.leave();
  await step();
}

describe("the wire", () => {
  it("relay: URLs dialled, frames both ways, Durable Object attachments and close codes", async () => {
    const log: Entry[] = [];
    const names = new Map<string, string>();
    const who = (id: string) => names.get(id) ?? id;

    // ---- A Durable Object's WebSocket surface, as far as RelayRoom uses it ----
    class ServerSocket {
      readyState = 1;
      attachment: unknown = null;
      client: ClientSocket | null = null;
      queued: string[] = [];
      constructor(readonly id: string) {}
      send(data: string) {
        log.push({ on: "relay", kind: "frame", dir: "relay→client", who: who(this.id), data });
        if (this.client) this.client.onmessage?.({ data });
        else this.queued.push(data);
      }
      serializeAttachment(value: unknown) {
        this.attachment = JSON.parse(JSON.stringify(value));
        log.push({ on: "relay", kind: "attachment", who: who(this.id), data: JSON.stringify(value) });
      }
      deserializeAttachment() {
        return this.attachment;
      }
      close(code: number, reason: string) {
        if (this.readyState !== 1) return;
        this.readyState = 3;
        log.push({ on: "relay", kind: "close", dir: "relay→client", who: who(this.id), code, reason });
        this.client?.onclose?.();
      }
    }
    const rooms = new Map<string, { sockets: ServerSocket[]; room: RelayRoomLike }>();
    type RelayRoomLike = {
      fetch(req: unknown): Promise<{ status: number }>;
      webSocketMessage(ws: ServerSocket, data: string): Promise<void>;
      webSocketClose(ws: ServerSocket, code: number): Promise<void>;
    };
    let accepting: ServerSocket[] | null = null;
    vi.stubGlobal(
      "WebSocketPair",
      class {
        0 = {};
        1: ServerSocket;
        constructor() {
          this[1] = new ServerSocket("?");
        }
      },
    );
    vi.stubGlobal("WebSocketRequestResponsePair", class {});
    vi.stubGlobal(
      "Response",
      class {
        status: number;
        constructor(
          readonly body: unknown,
          init: { status?: number } = {},
        ) {
          this.status = init.status ?? 200;
        }
      },
    );

    const workerPath = "../worker/src/index";
    const worker = (await import(/* @vite-ignore */ workerPath)) as {
      default: { fetch(req: unknown, env: unknown): Promise<{ status: number; body: unknown }> };
      RelayRoom: new (ctx: unknown, env: unknown) => RelayRoomLike;
    };
    const { discordRoom, roomTicket } = await import("../worker/src/roomTicket");
    const SECRET = "wire-test-secret";
    const env = {
      DISCORD_CLIENT_SECRET: SECRET,
      RELAY: {
        idFromName: (name: string) => name,
        get: (name: string) => {
          if (!rooms.has(name)) {
            const sockets: ServerSocket[] = [];
            const ctx = {
              setWebSocketAutoResponse() {},
              // Every client pings every 5 s, so nobody here is ever stale.
              getWebSocketAutoResponseTimestamp: () => new Date(),
              getWebSockets: (tag?: string) => sockets.filter((s) => s.readyState === 1 && (tag === undefined || s.id === tag)),
              acceptWebSocket(ws: ServerSocket, tags: string[]) {
                Object.assign(ws, { id: tags[0] });
                sockets.push(ws);
                accepting?.push(ws);
              },
            };
            rooms.set(name, { sockets, room: new worker.RelayRoom(ctx, env) });
          }
          return rooms.get(name)!.room;
        },
      },
    };

    // ---- The browser's WebSocket, dialling the Worker above ----
    class ClientSocket {
      static OPEN = 1;
      readyState = 0;
      onopen?: () => void;
      onmessage?: (e: { data: string }) => void;
      onclose?: () => void;
      private server: ServerSocket | null = null;
      private room: RelayRoomLike | null = null;
      private name: string;
      constructor(readonly url: string) {
        const u = new URL(url);
        this.name = who(u.searchParams.get("id") ?? "");
        log.push({ on: "relay", kind: "dial", who: this.name, url });
        void this.dial(u);
      }
      private async dial(u: URL) {
        const accepted: ServerSocket[] = [];
        accepting = accepted;
        const res = await worker.default.fetch({ url: u.toString(), method: "GET", headers: new Headers({ Upgrade: "websocket" }) }, env);
        accepting = null;
        if (res.status !== 101) {
          log.push({ on: "relay", kind: "refused", who: this.name, status: res.status, body: res.body });
          return this.onclose?.();
        }
        this.server = accepted[0];
        this.room = rooms.get(decodeURIComponent(u.pathname.split("/").pop()!))!.room;
        this.readyState = 1;
        this.onopen?.();
        this.server.client = this;
        for (const data of this.server.queued.splice(0)) this.onmessage?.({ data });
      }
      send(data: string) {
        if (data === "ping") return;
        log.push({ on: "relay", kind: "frame", dir: "client→relay", who: this.name, data });
        void this.room!.webSocketMessage(this.server!, data);
      }
      close() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        log.push({ on: "relay", kind: "close", dir: "client→relay", who: this.name });
        if (this.server) {
          this.server.client = null;
          void this.room!.webSocketClose(this.server, 1005);
        }
      }
    }
    vi.stubGlobal("WebSocket", ClientSocket);

    const { RelayTransport } = await import("../src/net/relay");
    const { Room } = await import("../src/net/room");
    const room = await discordRoom(SECRET, "wire-test-instance");
    log.push({ on: "relay", kind: "room", room });

    await session(log, names, (e) => log.push({ on: "table", ...e }), async (name, id, phone) => {
      const transport = phone
        ? new RelayTransport(room, id, KEYS[name], "/api", { role: ROLE.phoneController })
        : new RelayTransport(room, id, KEYS[name], "/api", { ticket: await roomTicket(SECRET, room, id) });
      const self = { id, key: KEYS[name], name: phone ? "phone controller" : name };
      return (phone ? new Room(transport, self, Date.now, ROLE.phoneController) : new Room(transport, self)) as never;
    });

    await check("relay", log);
  });

  it("relay: after a deploy, the old phone link is redirected and the old role is refused", async () => {
    const workerPath = "../worker/src/index";
    const worker = (await import(/* @vite-ignore */ workerPath)) as { default: { fetch(req: Request, env: unknown): Promise<Response> } };
    const { playerIdFromKey } = await import("../src/net/identityKey");

    // A QR code still on a screen, or a phone tab left open and reloaded: one redirect to the page's new address.
    const moved = await worker.default.fetch(new Request("https://roulette.example/remote?room=WIRE01&t=relay"), {});
    expect(moved.status).toBe(302);
    expect(moved.headers.get("Location")).toBe("https://roulette.example/phone?room=WIRE01&t=relay");

    // A phone page loaded before the deploy still dials with role=remote. It must not be taken for a player.
    const id = await playerIdFromKey(KEYS.phone);
    const dial = (role: string) =>
      worker.default.fetch(new Request(`https://roulette.example/api/relay/WIRE01?id=${id}&key=${KEYS.phone}&role=${role}`, { headers: { Upgrade: "websocket" } }), {});
    const refused = await dial("remote");
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "bad role" });
  });

  it("peerjs: peer ids registered, connection metadata, and every envelope sent", async () => {
    peerNet.reset();
    const log = peerNet.log as Entry[];
    const { PeerJsTransport } = await import("../src/net/peerjs");
    const { Room } = await import("../src/net/room");

    await session(log, peerNet.names, (e) => log.push({ on: "table", ...e }), async (name, id, phone) => {
      const transport = phone ? new PeerJsTransport("WIRE01", id, KEYS[name], {}, ROLE.phoneController) : new PeerJsTransport("WIRE01", id, KEYS[name], {});
      const self = { id, key: KEYS[name], name: phone ? "phone controller" : name };
      return (phone ? new Room(transport, self, Date.now, ROLE.phoneController) : new Room(transport, self)) as never;
    });

    await check("peerjs", log);
  });
});
