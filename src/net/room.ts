import { HostAuthority } from "../game/host";
import { createGame, type GameState } from "../game/roulette";
import type { Spot } from "../game/rules";
import type { Envelope, Msg, Player, Role, SpinInput, SpinPlan } from "./protocol";
import { bindPlayerControllerSlotMsg, phoneControllerHelloMsg, phoneControllerIdOf, ROLE, sentByPhoneController, unbindPlayerControllerSlotMsg } from "./wire";
import { MAX_WHEEL } from "../wheel/spin";
import { Emitter, type Transport, type TransportStatus } from "./transport";

/** How long a player who disconnects (or a whole table after a host migration) has to come back before being dropped. */
export const RECONNECT_GRACE_MS = 8_000;
const PRUNE_CHECK_MS = 1_000;
/** Spacing between successive players' attempts to claim host. */
const SUCCESSION_STEP_MS = 1_500;

export type RoomEvents = {
  state: (players: Player[], game: GameState) => void;
  spun: (plan: SpinPlan, game: GameState, landsInMs: number | undefined) => void;
  twist: (from: string, rate: number) => void;
  status: (status: TransportStatus) => void;
  role: (isHost: boolean) => void;
};

/**
 * `key` proves ownership of `id` (see identityKey.ts) and is never broadcast.
 * `ticket` admits a player to a Discord room on the relay (worker/src/roomTicket.ts).
 */
export type Self = { id: string; key: string; name: string; avatarUrl?: string; ticket?: string };

/**
 * Glues a transport to the game. Whoever is host runs a HostAuthority and
 * broadcasts its results; everyone (host included) renders from the same
 * "state" and "spun" messages.
 *
 * With the phone-controller role this is a player's phone: it never joins as a
 * player or becomes host, and only twists and spins for the player whose
 * PlayerControllerSlot holds it.
 */
export class Room {
  players: Player[] = [];
  game: GameState = createGame();
  hostId: string | null = null;
  private authority: HostAuthority | null = null;
  private events = new Emitter<RoomEvents>();
  /** Host only: players we haven't heard from on the transport, and since when. */
  private missingSince = new Map<string, number>();
  private pruneTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly transport: Transport,
    readonly self: Self,
    private readonly now: () => number = Date.now,
    readonly role: Role = ROLE.player,
  ) {
    transport.on("message", (env) => this.onMessage(env));
    transport.on("host-change", (isHost) => this.onHostChange(isHost));
    transport.on("peers", (ids) => this.onPeers(ids));
    transport.on("status", (s) => this.events.emit("status", s));
    if ("successionDelay" in transport) {
      (transport as { successionDelay: () => number }).successionDelay = () => this.successionDelay();
    }
  }

  get isHost() {
    return this.authority !== null;
  }

  get transportKind() {
    return this.transport.kind;
  }

  on<K extends keyof RoomEvents>(event: K, cb: RoomEvents[K]) {
    this.events.on(event, cb);
  }

  join() {
    return this.transport.connect();
  }

  leave() {
    clearInterval(this.pruneTimer);
    this.transport.close();
  }

  start(rounds: number) {
    if (this.authority) this.broadcast(this.authority.start(rounds));
  }

  rematch() {
    if (this.authority) this.broadcast(this.authority.rematch());
  }

  /** Launch the ball (the spinner, or their phone controller). */
  spin(input: SpinInput) {
    if (this.authority) this.broadcast(this.authority.spin(this.self.id, input));
    else this.transport.send({ t: "spin", input }, "host");
  }

  /** The wheel's live angular velocity while the spinner twists it. */
  twist(rate: number) {
    this.transport.send({ t: "twist", rate }, "all");
  }

  bet(spot: Spot, amount: number) {
    this.request({ t: "bet", spot, amount });
  }

  clearBets() {
    this.request({ t: "clear-bets" });
  }

  /** Bind a phone controller to our player (replacing any other). The host creates the slot. */
  bindPlayerControllerSlot(phoneControllerId: string) {
    this.request(bindPlayerControllerSlotMsg(phoneControllerId));
  }

  unbindPlayerControllerSlot() {
    this.request(unbindPlayerControllerSlotMsg());
  }

  /** The player whose turn it is to spin, or the phone controller bound to them. */
  isSpinner(id: string) {
    const spinner = this.game.spinnerId;
    if (!spinner) return false;
    const player = this.players.find((p) => p.id === spinner);
    return id === spinner || id === (player && phoneControllerIdOf(player));
  }

  private request(msg: Msg) {
    if (this.authority) this.broadcast(this.authority.handle(this.self.id, msg));
    else this.transport.send(msg, "host");
  }

  /** Send to everyone else and apply locally, in that order. */
  private broadcast(msgs: Msg[]) {
    for (const msg of msgs) {
      this.transport.send(msg, "all");
      this.apply(msg);
    }
  }

  private apply(msg: Msg) {
    if (msg.t === "state") {
      this.players = msg.players;
      this.game = msg.game;
      this.hostId = msg.hostId;
      this.events.emit("state", msg.players, msg.game);
    } else if (msg.t === "spun") {
      this.game = msg.game;
      this.events.emit("spun", msg.plan, msg.game, msg.landsInMs);
    }
  }

  private onMessage(env: Envelope) {
    const { msg } = env;
    if (msg.t === "twist") {
      const rate = Math.min(MAX_WHEEL, Math.max(-MAX_WHEEL, Number(msg.rate) || 0));
      if (this.isSpinner(env.from)) this.events.emit("twist", env.from, rate);
      return;
    }
    if (env.to === "host") {
      if (this.authority) this.broadcast(this.authority.handle(env.from, msg, sentByPhoneController(env)));
      return;
    }
    // Only the host broadcasts state and spins (transports enforce this too).
    if (!this.authority) this.apply(msg);
  }

  private onHostChange(isHost: boolean) {
    if (this.role === ROLE.phoneController) {
      // Transports never make a phone controller the host; just ask whoever is for the state.
      this.transport.send(phoneControllerHelloMsg(), "host");
      this.events.emit("role", false);
      return;
    }
    if (isHost) {
      const authority = new HostAuthority({ selfId: this.self.id });
      const previousHost = this.hostId;
      if (this.players.length) {
        authority.restore(this.players, this.game);
        if (previousHost && previousHost !== this.self.id) authority.leave(previousHost);
        // Everyone else gets the grace period to find the new host.
        const t = this.now();
        for (const p of authority.players) if (p.id !== this.self.id) this.missingSince.set(p.id, t);
      }
      this.authority = authority;
      clearInterval(this.pruneTimer);
      this.pruneTimer = setInterval(() => this.prune(), PRUNE_CHECK_MS);
      this.broadcast(authority.join(this.self.id, { name: this.self.name, avatarUrl: this.self.avatarUrl }));
    } else {
      this.authority = null;
      this.missingSince.clear();
      clearInterval(this.pruneTimer);
      this.transport.send({ t: "hello", player: { name: this.self.name, avatarUrl: this.self.avatarUrl } }, "host");
    }
    this.events.emit("role", isHost);
  }

  /** Host only: who is connected right now (players and phone controllers). Absent players are dropped after the grace period. */
  private onPeers(ids: string[]) {
    if (!this.authority) return;
    const present = new Set(ids);
    this.broadcast(this.authority.updatePhoneControllerAvailability(present));
    const t = this.now();
    for (const p of this.authority.players) {
      if (p.id === this.self.id || present.has(p.id)) this.missingSince.delete(p.id);
      else if (!this.missingSince.has(p.id)) this.missingSince.set(p.id, t);
    }
  }

  /** Exposed for tests; runs every second on the host. */
  prune() {
    if (!this.authority) return;
    const t = this.now();
    const gone = [...this.missingSince].filter(([, since]) => t - since >= RECONNECT_GRACE_MS).map(([id]) => id);
    if (!gone.length) return;
    for (const id of gone) this.missingSince.delete(id);
    const keep = new Set(this.authority.players.map((p) => p.id).filter((id) => !gone.includes(id)));
    this.broadcast(this.authority.prune(keep));
  }

  /** PeerJS migration: claim host in join order, skipping the host that left. */
  private successionDelay(): number {
    const order = this.players
      .filter((p) => p.id !== this.hostId)
      .sort((a, b) => a.joinedAt - b.joinedAt)
      .map((p) => p.id);
    const rank = order.indexOf(this.self.id);
    return (rank === -1 ? order.length : rank) * SUCCESSION_STEP_MS;
  }
}
