import "./style.css";
import { renderSVG } from "uqr";
import { WheelAudio } from "./audio";
import { createGame, type GameState } from "./game/roulette";
import type { Spot } from "./game/rules";
import { SpinController } from "./input/controller";
import { TvFocus, focusableIn } from "./hub/focus";
import { backToGamesUrl, hubPhoneUrl, sendPhonesTo, takeHandoff } from "./hub/play-handoff.js";
import { clearHubSession, nameWithoutAsking, saveHubSession, shouldBindHubPhone, startHubSession, tabStore } from "./hub/session";
import { newIdentity, playerIdFromKey } from "./net/identityKey";
import { PeerJsTransport } from "./net/peerjs";
import { peerOptions } from "./net/peerOptions";
import type { Player, SpinInput } from "./net/protocol";
import { RelayTransport } from "./net/relay";
import { Room, type Self } from "./net/room";
import type { Transport } from "./net/transport";
import { startDiscord, type DiscordSession } from "./platform/discord";
import { apiBase, debug, inDiscord, transportChoice } from "./platform/env";
import { inviteLink, standaloneRoom, storedName, storeName } from "./platform/identity";
import { phoneControllerLink } from "./phone-controller/link";
import { WheelScene } from "./render/scene";
import { UI } from "./ui";
import { buttonSpin } from "./wheel/spin";

/** If the host never answers a spin, give the ball back after this long. */
const SPIN_ACK_TIMEOUT_MS = 4_000;
/** Let the result callout breathe before the next spin. */
const AFTER_LANDING_MS = 1_600;
/** Don't re-send a bind the host hasn't reflected yet more often than this. */
const REBIND_MS = 3_000;

/** How long the phone controller gets to leave for the hub's phone page before the TV goes back to the hub. */
const GAMES_PHONE_HEAD_START_MS = 300;

async function boot() {
  // Opened from the House Tandem games hub? Read (and remove) the hub's room before anything picks a room code.
  const store = tabStore();
  const hubSession = startHubSession(takeHandoff(), document.referrer, store, inDiscord);
  const audio = new WheelAudio();
  const transportKind = transportChoice();
  let roomId = "";
  let room: Room | null = null;
  let controller: SpinController | null = null;
  let discord: DiscordSession | null = null;
  /** Our phone controller's identity, once the 📱 sheet has been opened. */
  let phoneController: { id: string; key: string; sentAt: number } | null = null;
  /** Chips placed this spin, newest last, for Undo. */
  let placed: { spot: Spot; amount: number }[] = [];

  const ui = new UI(
    {
      start: (rounds) => room?.start(rounds),
      rematch: () => room?.rematch(),
      quickSpin: () => {
        if (!room || !myTurn()) return;
        audio.unlock();
        launch(buttonSpin());
      },
      enableMotion: async () => {
        const ok = await controller?.requestMotionPermission();
        ui.showEnableMotion(false);
        ui.hint(ok ? "Motion on: hold and twist your phone!" : "Motion isn't available here. Drag and flick instead.");
        refresh();
      },
      toggleMute: () => {
        audio.setMuted(!audio.muted);
        audio.unlock();
        return audio.muted;
      },
      copyInvite: () => navigator.clipboard.writeText(inviteLink(roomId, transportKind)),
      bet: (spot, amount) => {
        if (!room || !bettingOpen()) return;
        audio.unlock();
        if ((shown.chips[self.id] ?? 0) < amount) {
          ui.hint("Not enough chips for that");
          return;
        }
        placed.push({ spot, amount });
        audio.hop(0.15);
        room.bet(spot, amount);
      },
      undoBet: () => {
        if (!room || !bettingOpen()) return;
        const mine = shown.bets[self.id] ?? {};
        // Skip chips the host turned down (or that were already cleared).
        while (placed.length && (mine[placed[placed.length - 1].spot] ?? 0) < placed[placed.length - 1].amount) placed.pop();
        const last = placed.pop();
        if (last) room.bet(last.spot, -last.amount);
      },
      clearBets: () => {
        if (!room || !bettingOpen()) return;
        placed = [];
        room.clearBets();
      },
      openPhoneSheet: () => void openPhoneSheet(false),
      newPhoneControllerLink: () => void openPhoneSheet(true),
      disconnectPhone: () => {
        room?.unbindPlayerControllerSlot();
        phoneController = null;
        if (hubSession?.phoneKey) {
          delete hubSession.phoneKey;
          saveHubSession(store, hubSession);
        }
        ui.hidePhoneSheet();
      },
      backToGames: () => goToGames(),
    },
    audio.muted,
  );
  document.addEventListener("pointerdown", () => audio.unlock(), { capture: true });

  // ---- TV focus: a phone controller's Menu D-pad, the arrow keys or a gamepad move through the menus ----
  const topbar = document.querySelector<HTMLElement>(".topbar");
  const focus = new TvFocus({
    candidates: () => {
      // The open card (phone sheet first, it sits on top) with the top bar, else the betting table and spin buttons.
      const card = ["phone-sheet", "name-prompt", "match-over", "lobby"].map((id) => document.getElementById(id)).find((el) => el && !el.hidden);
      if (card?.id === "phone-sheet") return focusableIn([card]);
      return focusableIn(card ? [card, topbar] : [topbar, document.querySelector<HTMLElement>(".bottom")]);
    },
    preferred: (list) =>
      list.find((el) => el.closest(".card-layer") && el.classList.contains("primary")) ??
      list.find((el) => el.id === "quick-spin" || el.id === "use-phone") ??
      list.find((el) => el.classList.contains("spot")) ??
      null,
    back: () => {
      if (ui.phoneSheetOpen) ui.hidePhoneSheet();
    },
  });
  focus.attachKeyboard();
  focus.attachGamepads();

  // Keep the wheel in the space above the betting table.
  const footer = document.querySelector<HTMLElement>(".bottom")!;
  new ResizeObserver(() => document.documentElement.style.setProperty("--footer-h", `${footer.offsetHeight}px`)).observe(footer);
  const scene = new WheelScene(document.getElementById("stage")!);
  setInterval(() => audio.wheel(scene.wheelRate), 40);

  // ---- identity & room ----
  let self: Self;
  if (inDiscord) {
    try {
      discord = await startDiscord();
      ({ self, roomId } = discord);
    } catch (err) {
      ui.fatal(`Couldn't connect to Discord: ${(err as Error).message}`);
      return;
    }
  } else {
    roomId = standaloneRoom();
    // A hub table doesn't stop for a keyboard (see nameWithoutAsking), so it never needs the reload below either.
    let name = nameWithoutAsking(storedName(), !!hubSession);
    if (!name) {
      name = await ui.askName("");
      storeName(name);
      // iOS "Shake to Undo" keeps offering to undo the name typing even after the field is gone,
      // and pops up on every twist and flick. A reload (same room, name now saved) starts a page
      // with no typing history. Skipped if storage doesn't work, so it can't loop.
      if (storedName() === name) {
        location.reload();
        return;
      }
    }
    self = { ...(await newIdentity()), name, ...(hubSession ? { hub: true } : {}) };
  }
  ui.removeNamePrompt(); // no-op if already gone; see removeNamePrompt
  ui.setRoom(roomId, !inDiscord);
  ui.showBackToGames(!!hubSession);
  // Discord lists the Terms and Privacy links on the app's own page; plain links can't leave the Activity frame.
  document.getElementById("legal-links")!.hidden = inDiscord;
  // Motion is blocked in Discord; there the 📱 phone controller page has the same link.
  document.getElementById("learn")!.hidden = inDiscord;

  ui.status({ kind: "connecting" });
  const transport: Transport =
    transportKind === "relay"
      ? new RelayTransport(roomId, self.id, self.key, apiBase, { ticket: self.ticket })
      : new PeerJsTransport(roomId, self.id, self.key, await peerOptions());
  room = new Room(transport, self);
  const r = room;

  // ---- what's on screen ----
  // `shown` lags the room's game while the ball rolls, so chips and
  // callouts never spoil a spin before it lands.
  let players: Player[] = [];
  let shown: GameState = createGame();
  let spinSeq = 0;
  let spinning = false;
  let cooling = false;
  let awaitingAck: ReturnType<typeof setTimeout> | undefined;
  let lastSpun = -1;

  const playerById = (id: string | null) => players.find((p) => p.id === id);
  const myTurn = () => shown.phase === "betting" && shown.spinnerId === self.id && !spinning && !cooling && awaitingAck === undefined;
  const bettingOpen = () => shown.phase === "betting" && !spinning;
  const me = () => playerById(self.id);
  /** The host has bound our PlayerControllerSlot to the phone controller we made the link for. */
  const slotBound = () => {
    const mine = me();
    return !!phoneController && !!mine && mine.phoneControllerId === phoneController.id;
  };
  /** Our phone controller is Available: bound to us and connected to the table right now. */
  const phoneAvailable = () => {
    const mine = me();
    return slotBound() && !!mine && !!mine.phoneControllerAvailable;
  };
  let phoneWasAvailable = false;

  /** Why the phone does the spinning here; shown on the 📱 sheet. */
  function phoneSheetWhy() {
    // On Discord mobile the same phone can't be the table and the controller (leaving Discord drops the table), so ask for a second device.
    if (inDiscord && discord?.mobile) {
      return "Discord doesn't let Activities read motion sensors. Scan this with a second phone or tablet to spin the wheel with it, or use Quick spin.";
    }
    if (controller?.motion === "blocked" && inDiscord) {
      return "Discord doesn't let Activities read motion sensors. Scan this with your phone's camera to spin the wheel with it.";
    }
    if (controller?.motionOff) return "Scan this with your phone's camera to spin the wheel with it.";
    return "Scan this with another phone to spin with it, handy with this device on a stand.";
  }

  function paintPhoneSheet() {
    if (!phoneController || !ui.phoneSheetOpen) return;
    const link = phoneControllerLink(roomId, transportKind, phoneController.key);
    ui.showPhoneSheet({
      link,
      qrSvg: renderSVG(link, { ecc: "M", border: 1 }),
      why: phoneSheetWhy(),
      slotBound: slotBound(),
      available: phoneAvailable(),
    });
  }

  /** Show the 📱 sheet, binding a new phone controller first if we have none (or `fresh` asks for a new link). */
  async function openPhoneSheet(fresh: boolean) {
    if (!room) return;
    if (fresh || !phoneController) {
      const { id, key } = await newIdentity();
      phoneController = { id, key, sentAt: Date.now() };
      room.bindPlayerControllerSlot(id);
      if (hubSession) {
        // A reload of a hub table binds this one again.
        hubSession.phoneKey = key;
        saveHubSession(store, hubSession);
      }
    }
    ui.openPhoneSheet();
    paintPhoneSheet();
  }

  /**
   * Hub table: bind a phone controller to our player exactly as 📱 does, then
   * send the hub's first phone to its page. Only that phone becomes ours (one
   * phone per player); the hub's other phones stay on the hub's phone page.
   * After a reload this binds the same key again, and sends nothing.
   */
  let hubBindStarted = false;
  async function bindHubPhone() {
    if (!hubSession || hubBindStarted || phoneController || !shouldBindHubPhone(hubSession)) return;
    hubBindStarted = true;
    const key = hubSession.phoneKey ?? (await newIdentity()).key;
    const id = await playerIdFromKey(key);
    if (phoneController) return; // 📱 got there first
    phoneController = { id, key, sentAt: Date.now() };
    r.bindPlayerControllerSlot(id);
    hubSession.phoneKey = key;
    saveHubSession(store, hubSession);
    if (hubSession.phonesSent) return;
    const link = phoneControllerLink(roomId, transportKind, key);
    const sent = await sendPhonesTo(hubSession.room, (order) => (order === 0 ? link : null));
    hubSession.phonesSent = true;
    saveHubSession(store, hubSession);
    ui.hint(sent.length ? "📱 Your phone is on its way. Tap to connect on it." : "Tap 📱 to connect a phone controller", 4000);
  }

  /** "← Games": send our phone controller to the hub's phone page, then the TV back to the hub, both with the hub's room. */
  let leavingForGames = false;
  function goToGames() {
    if (!hubSession || leavingForGames) return;
    leavingForGames = true;
    const { room: hubRoom, hub } = hubSession;
    if (phoneController) room?.sendPhoneControllerTo(phoneController.id, hubPhoneUrl(hubRoom, hub));
    clearHubSession(store);
    setTimeout(() => location.assign(backToGamesUrl(hubRoom, hub)), GAMES_PHONE_HEAD_START_MS);
  }

  /** The host may have lost our slot (e.g. we were dropped and rejoined); quietly bind it again. */
  function keepSlotBound() {
    const mine = me();
    if (!phoneController || !mine || mine.phoneControllerId === phoneController.id || Date.now() - phoneController.sentAt < REBIND_MS) return;
    phoneController.sentAt = Date.now();
    r.bindPlayerControllerSlot(phoneController.id);
  }

  function refresh() {
    if (shown.spun !== lastSpun) {
      lastSpun = shown.spun;
      placed = [];
    }
    ui.render({ players, game: shown, selfId: self.id, hostId: r.hostId, isHost: r.isHost, bettingOpen: bettingOpen() });
    const spinner = playerById(shown.spinnerId);
    const mine = myTurn();
    // No motion here: the phone (or Quick spin) does the spinning.
    const phoneSpins = !!controller?.motionOff || phoneAvailable();
    controller?.setEnabled(mine && !phoneSpins, scene.wheelRate);
    ui.showLobbyPhone(!!controller?.motionOff && !phoneAvailable());
    if (shown.phase !== "betting") ui.setZone("hidden");
    else if (spinning || awaitingAck !== undefined) ui.setZone("spinning");
    else if (cooling) ui.setZone("settling", { spinnerName: spinner?.id === self.id ? undefined : spinner?.name });
    else if (mine) {
      ui.setZone(phoneSpins ? "twist" : (controller?.currentStep ?? "twist"), {
        color: spinner?.color,
        motion: controller?.motion === "active",
        phoneController: phoneSpins ? { available: phoneAvailable(), why: "Spin with your phone, or use Quick spin" } : undefined,
      });
    } else ui.setZone("waiting", { spinnerName: spinner?.name });
    ui.showEnableMotion(mine && !phoneSpins && controller?.motion === "needs-permission");
  }

  function launch(input: SpinInput) {
    awaitingAck = setTimeout(() => {
      awaitingAck = undefined;
      ui.hint("The host didn't catch that. Try again.");
      refresh();
    }, SPIN_ACK_TIMEOUT_MS);
    refresh();
    r.spin(input);
  }

  controller = new SpinController(ui.zone, {
    onWheel: (rate) => {
      scene.setWheelRate(rate);
      r.twist(rate);
    },
    onLaunch: (input) => {
      audio.launch(input.ball);
      launch(input);
    },
    onHint: (text) => ui.hint(text),
    onHoldChange: (holding) => {
      ui.setHolding(holding);
      if (holding) scene.toHand();
    },
    onMotionState: () => refresh(),
    onStep: (step) => {
      if (step === "flick") {
        audio.ready();
        if ("vibrate" in navigator) navigator.vibrate([30, 40, 30]);
      }
      refresh();
    },
  });

  r.on("state", (p, game) => {
    players = p;
    if (!spinning) shown = game;
    if (me()) void bindHubPhone();
    keepSlotBound();
    const available = phoneAvailable();
    if (available !== phoneWasAvailable) {
      ui.hint(available ? "📱 Phone controller connected. Spin with it on your turn!" : "📱 Phone controller disconnected");
      if (available && ui.phoneSheetOpen) setTimeout(() => ui.hidePhoneSheet(), 1200);
    }
    phoneWasAvailable = available;
    paintPhoneSheet();
    refresh();
  });

  r.on("spun", async (plan, game) => {
    const seq = ++spinSeq;
    clearTimeout(awaitingAck);
    awaitingAck = undefined;
    spinning = true;
    refresh();
    await scene.play(plan, { onHop: (hop) => audio.hop(hop.strength), onRoll: (speed) => audio.roll(speed) });
    audio.roll(0);
    if (seq !== spinSeq) return;
    spinning = false;
    cooling = true;
    shown = r.game;
    refresh();
    setTimeout(() => {
      if (seq !== spinSeq) return;
      cooling = false;
      refresh();
    }, AFTER_LANDING_MS);
    const record = game.lastSpin;
    if (record) {
      ui.announceSpin(record, players, self.id, game.phase === "matchOver");
      const mine = record.results[self.id];
      if (mine && mine.returned > mine.staked && "vibrate" in navigator) navigator.vibrate([60, 40, 120]);
    }
  });

  r.on("twist", (_from, rate) => {
    if (spinning) return;
    scene.toHand();
    scene.setWheelRate(rate);
  });

  r.on("role", () => refresh());
  // Our phone controller's Menu (the Room only passes on presses from the phone bound to us).
  r.on("nav", (a) => focus.act(a));
  r.on("games", () => goToGames());
  r.on("status", (s) => ui.showPhoneControllerButton(s.kind === "connected"));
  r.on("status", (s) => ui.status(s, transportKind === "peerjs" && s.kind === "failed" ? inviteLink(roomId, "relay") : undefined));

  if (debug) Object.assign(window, { roulette: { room: r, scene, self } });
  (window as { __rouletteLoaded?: () => void }).__rouletteLoaded?.(); // see public/boot-guard.js
  addEventListener("pagehide", () => r.leave());

  try {
    await r.join();
  } catch {
    // The status banner already explains what went wrong.
  }
}

void boot();
