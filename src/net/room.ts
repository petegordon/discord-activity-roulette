import { HostAuthority } from "../game/host";
import { createGame, type GameState } from "../game/roulette";
import type { Spot } from "../game/rules";
import { isNavAction, type Envelope, type Msg, type NavAction, type Player, type Role, type SpinInput, type SpinPlan } from "./protocol";
import { ROLE } from "./wire";
import { MAX_WHEEL } from "../wheel/spin";
import { Emitter, type Transport, type TransportStatus } from "./transport";

/** How long a player who disconnects (or a whole table after a host migration) has to come back before being dropped. */
export const RECONNECT_GRACE_MS = 8_000;
const PRUNE_CHECK_MS = 1_000;
/** Spacing between successive players' attempts to claim host. */
const SUCCESSION_STEP_MS = 1_500;
/** Longest page address a "go" may carry. */
const MAX_GO_URL = 2_000;

export type RoomEvents = {
  state: (players: Player[], game: GameState) => void;
  spun: (plan: SpinPlan, game: GameState, landsInMs: number | undefined) => void;
  twist: (from: string, rate: number) => void;
  status: (status: TransportStatus) => void;
  role: (isHost: boolean) => void;
  /** Player only: a Menu D-pad press from our own phone controller. */
  nav: (action: NavAction) => void;
  /** Player only: our own phone controller pressed "← Games". */
  games: () => void;
  /** Phone controller only: the player whose slot holds us sends us to this page. Check the address before opening it. */
  go: (url: string) => void;
};

/**
 * `key` proves ownership of `id` (see identityKey.ts) and is never broadcast.
 * `ticket` admits a player to a Discord room on the relay (worker/src/roomTicket.ts).
 * `hub`: this screen came from the House Tandem games hub (sent in hello).
 */
export type Self = { id: string; key: string; name: string; avatarUrl?: string; ticket?: string; hub?: boolean };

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
  /** Host only: who the transport last said is connected (players and phone controllers), once it has said. */
  private connected: Set<string> | null = null;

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
    this.request({ t: "bind-phone-controller", phoneControllerId });
  }

  unbindPlayerControllerSlot() {
    this.request({ t: "unbind-phone-controller" });
  }

  /** Phone controller: a Menu D-pad press for our player's screen. */
  nav(a: NavAction) {
    this.transport.send({ t: "nav", a }, "all");
  }

  /** Phone controller: "← Games" for our player's screen. */
  games() {
    this.transport.send({ t: "games" }, "all");
  }

  /** Player: send our phone controller to `url` (its page checks the address). */
  sendPhoneControllerTo(phoneControllerId: string, url: string) {
    this.transport.send({ t: "go", phoneControllerId, url }, "all");
  }

  /** The player whose turn it is to spin, or the phone controller bound to them. */
  isSpinner(id: string) {
    const spinner = this.game.spinnerId;
    if (!spinner) return false;
    const player = this.players.find((p) => p.id === spinner);
    return id === spinner || id === player?.phoneControllerId;
  }

  private request(msg: Msg) {
    if (this.authority) this.hostHandle(this.self.id, msg, false);
    else this.transport.send(msg, "host");
  }

  /** Host only: run a request. A phone controller bound while it is already connected (a reloaded table) is Available at once. */
  private hostHandle(from: string, msg: Msg, fromPhoneController: boolean) {
    if (!this.authority) return;
    this.broadcast(this.authority.handle(from, msg, fromPhoneController));
    if (msg.t === "bind-phone-controller" && this.connected) this.broadcast(this.authority.updatePhoneControllerAvailability(this.connected));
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
    if (msg.t === "nav" || msg.t === "games") {
      // Only from the phone controller bound to our own player (the transport, not the sender, says it is a phone controller).
      const mine = this.players.find((p) => p.id === this.self.id);
      if (this.role !== ROLE.player || env.phoneController !== true || !mine?.phoneControllerId || env.from !== mine.phoneControllerId) return;
      if (msg.t === "games") this.events.emit("games");
      else if (isNavAction(msg.a)) this.events.emit("nav", msg.a);
      return;
    }
    if (msg.t === "go") {
      // Only for us, and only from the player whose slot holds us.
      const owner = this.players.find((p) => p.phoneControllerId === this.self.id);
      if (this.role !== ROLE.phoneController || env.phoneController === true || !owner || env.from !== owner.id) return;
      if (msg.phoneControllerId !== this.self.id || typeof msg.url !== "string" || msg.url.length > MAX_GO_URL) return;
      this.events.emit("go", msg.url);
      return;
    }
    if (env.to === "host") {
      this.hostHandle(env.from, msg, env.phoneController === true);
      return;
    }
    // Only the host broadcasts state and spins (transports enforce this too).
    if (!this.authority) this.apply(msg);
  }

  /** What we say about ourselves on joining. `hub` is left out unless set, so the wire is unchanged for everyone else. */
  private helloPlayer(): { name: string; avatarUrl?: string; hub?: true } {
    return { name: this.self.name, avatarUrl: this.self.avatarUrl, ...(this.self.hub ? { hub: true as const } : {}) };
  }

  private onHostChange(isHost: boolean) {
    if (this.role === ROLE.phoneController) {
      // Transports never make a phone controller the host; just ask whoever is for the state.
      this.transport.send({ t: "phone-controller-hello" }, "host");
      this.events.emit("role", false);
      return;
    }
    this.connected = null;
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
      this.broadcast(authority.join(this.self.id, this.helloPlayer()));
    } else {
      this.authority = null;
      this.missingSince.clear();
      clearInterval(this.pruneTimer);
      this.transport.send({ t: "hello", player: this.helloPlayer() }, "host");
    }
    this.events.emit("role", isHost);
  }

  /** Host only: who is connected right now (players and phone controllers). Absent players are dropped after the grace period. */
  private onPeers(ids: string[]) {
    if (!this.authority) return;
    const present = new Set(ids);
    this.connected = present;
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
