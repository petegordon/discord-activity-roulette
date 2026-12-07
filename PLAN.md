# Discord Activity Roulette: Plan & Specification

A multiplayer **European roulette** game with a 3D wheel. It runs **as a Discord Activity** and **as a standalone web app** at **https://roulette.housetandem.com**. Everyone bets at the same time on one shared table. The spinner **twists their phone to spin the wheel, then flicks it to launch the ball**. Every player sees the same ball land in the same pocket.

It's a sibling of [discord-activity-dice](https://github.com/petegordon/discord-activity-dice) (dice.housetandem.com) and reuses its networking, Discord, Worker and phone-controller infrastructure. Its [PLAN.md](https://github.com/petegordon/discord-activity-dice/blob/main/PLAN.md) documents those parts in depth. This file covers what's different.

**Stack:** Three.js (rendering) · DeviceMotion API (twist & flick) · PeerJS / WebRTC (peer-to-peer sync) · Cloudflare Workers with static assets + a Durable Object (hosting, Discord OAuth token exchange, WebSocket relay) · Vite + TypeScript

**Play chips only.** No real money, nothing to buy, no prizes (see the [Terms](public/terms.html)).

---

## 1. Game design (decided 2026-10-15)

| Decision | Choice |
|---|---|
| Round structure | **Shared table, rotating spinner.** Everyone starts each game with **1,000 chips**. Each spin, everyone bets at the same time until the spinner launches the ball. The spinner seat rotates in join order. |
| Match length | **10 spins** by default; the host can pick 5, 10 or 20. Most chips at the end wins; ties are shared. |
| Spin gesture | **Two steps: twist, then flick.** Hold the spin zone and twist the phone like a dial to spin the wheel, then flick the phone forward to launch the ball. |
| Wheel | **European single zero** (37 pockets). |
| Bets | **Straight-up numbers** (35:1) and **all outside bets**: red/black, odd/even, 1–18/19–36 (1:1), dozens and columns (2:1). Zero loses every outside bet. No splits, streets, corners or six-lines. |

### 1.1 Rules
- Chips are **5, 25 or 100** per tap. Tapping a spot adds the selected chip. **Undo** takes back the last chip and **Clear** takes back all of yours. At most 1,000 on one spot.
- Bets close when the spinner launches. While the ball rolls, the table is locked.
- On landing: each winning bet returns its stake plus `payout × stake`. Losing chips are gone. The table is cleared, and the next player spins.
- Players joining mid-game get 1,000 chips and go to the end of the spin order. A player who leaves gets their chips on the table back into hand. They're kept, so rejoining mid-game restores them.
- Every bet returns 36/37 of its stake on average (the house edge of a single-zero wheel). This is checked in `test/game.test.ts`.
- **Rematch**: the next player becomes first spinner, and everyone gets 1,000 chips again.

### 1.2 State (`src/game/roulette.ts`)
`GameState` holds `phase` (`lobby | betting | matchOver`), `spinnerId`, `turnOrder`, `chips` (in hand), `bets` (on the table, per player per spot), `rounds`, `spun`, `winnerIds`, `lastSpin` and `history`. A pure reducer (`placeBet`, `clearBets`, `applySpin`, …) runs on the host only.

---

## 2. The spin

### 2.1 Input (`src/input/controller.ts`, `src/input/motion.ts`)
1. **Twist.** While holding the zone, the gyroscope's rotation about the axis out of the screen (`rotationRate.alpha`) drives the wheel like a **ratchet**. Twisting faster than the wheel turns speeds it up. Twisting back to wind up again is ignored while the wheel moves, so repeated twists build speed. Otherwise the wheel coasts with friction. The wheel's speed is broadcast as `twist` (~15 Hz), so everyone sees it spin up live.
2. **Flick.** When you've twisted the wheel this turn **and** it turns at least 1 rad/s, the zone says **NOW FLICK!** (with a buzz). Any sharp jerk of the phone, in any direction, of about 1.3 g or more launches the ball (`FlickDetector`). Its strength sets how long the ball runs. Unlike the dice throw, it needs no stillness afterwards and no particular direction. Jerks while twisting hard (or within 120 ms of it) are ignored. Flicking too early shows a hint and keeps your hold.
3. **Without motion** (fallback where motion permission is pending or denied): drag sideways on the zone to spin the wheel, then flick upward. Desktops and Discord use a phone as controller (§4) or **Quick spin**.

### 2.1a Cues you can hear, and Learn to spin (`/practice`)
While twisting, the spinner usually can't see the screen, and iPhones can't vibrate from a web page. So the spin is built to be followed **by ear**. The wheel ticks faster as it speeds up. A rising two-note **chime** (`WheelAudio.ready`) means "flick now", and a **whoosh** confirms the launch. The game page and the phone controller page play the same sounds.

**Learn to spin** (`practice.html`, `src/practice/`) is a local practice wheel with no room and no network. It's linked from the lobby and the phone controller page's start card, and is hidden inside Discord, where motion is blocked. It has four lessons:
1. **Hold**: keep a thumb on the pad.
2. **Twist**: until the chime.
3. **Flick**: launches a real spin on the 3D wheel.
4. **By ear**: two spins with only the game's own cues.

Each lesson loops a CSS demo animation (`src/practice/demo.ts`). It shows Pete's grip: thumb on the pad, phone turned screen-down over the wheel, twisted flat like the wheel itself, then the arm thrown right and the wrist snapped. The lesson plays the matching sounds and gives spoken coaching (`speechSynthesis`, toggle 🗣️). **Every twist stroke and every flick is judged soft, good or strong.** The judgement arrives three ways: a tone, a spoken word, and a badge on the pad. A flick under the launch threshold is "too soft". If the twist isn't working, `twistTip` (`src/practice/coach.ts`) reads raw rotation and acceleration and says why: tipping the phone instead of dialling it, shaking it, or twisting too gently. `scripts/e2e-practice.mjs` walks every lesson with synthetic motion.

### 2.1b Calibrate (`/calibrate`) and the motion profile (`src/input/profile.ts`)
The player shows the page **6 twists** and **5 flicks**, each judged soft, good or strong against the defaults. The page then fits a `MotionProfile` and saves it on the phone (`localStorage` `roulette.motionProfile`). The game, the phone controller and the practice page all load it through `SpinController.profile`. Without calibration, `DEFAULT_PROFILE` holds the tuned defaults.
- **Twist axis.** The principal axis of the rotation-rate vectors, so any grip works. The default is the screen normal.
- **Twist gain.** Set so the player's median twist drives the wheel to about 3.2 rad/s. That median becomes "good": soft below 0.7×, strong from 1.35×.
- **Flick.** The launch threshold is 0.55× the median flick, clamped to 8–22 m/s². It is raised above 1.15× the jolts their own twisting makes, where their flicks allow it. "Good" is the median, and full strength is 1.35× the median.
- **Twist guard.** Jerks while twisting faster than the guard are ignored. If the player's flick itself turns the phone about the twist axis (screen-down wrist flicks do), the guard is raised above it so their flicks still count.

`scripts/e2e-calibrate.mjs` runs a gentle player through it: 160°/s twists, and 1.1 g flicks that wouldn't launch on the defaults. Afterwards, their own flick launches and is judged GOOD.

### 2.2 Fair, identical results (`src/wheel/spin.ts`)
- The host picks the pocket with `crypto.getRandomValues` (rejection sampling, so every pocket is exactly 1/37). The gesture only shapes how the spin *looks*.
- The host broadcasts `spun { plan: { pocket, wheel, ball, seed }, game, landsInMs }`. `game` is the settled state, shown only once the ball lands.
- Each client builds a `BallPath`, worked out **relative to the wheel**. The ball laps the wheel against its spin, slows, drops off the rim, hops over frets (seeded, the same on every client) and settles into `pocket`. Because the path is relative, it lands correctly whatever angle that client's wheel was at, so no physics engine and no cross-device determinism are needed.
- The duration depends only on `ball` (7–9.5 s), so the host knows when the ball lands and keeps the table locked until then.

### 2.3 Rendering (`src/render/scene.ts`)
The wheel is procedural Three.js. The stator (bowl, ball track, brass deflectors) stays still. The rotor (cone, coloured pockets, number ring, frets, turret) turns. The rotor face is one canvas texture drawn top-down in polar coordinates. A gold ring marks the winning pocket. On wide screens the wheel sits left of the betting table; on phones it sits above it.

---

## 3. Networking & platform

Unchanged from the dice game except for renames: `shake` → `twist` (the only message a non-host may broadcast, rate-limited by both transports), `throw` → `spin`, `roll` → `spun`, plus `bet` and `clear-bets` to the host. The host-authoritative star, host migration, the PeerJS and relay transports, Discord room tickets, and stale-host eviction are the same code.

## 4. Phone as controller

Discord doesn't let Activities read motion sensors, so any phone can be a player's controller and spin for them. See [PHONE-CONTROLLER.md](PHONE-CONTROLLER.md).

## 5. Configuration

| Name | Where | Value |
|---|---|---|
| `VITE_DISCORD_CLIENT_ID` | `.env.production` | **Empty until the Discord app is created** |
| `DISCORD_CLIENT_ID` | `wrangler.jsonc` vars | Same |
| `DISCORD_CLIENT_SECRET` | `wrangler secret put` | From the Developer Portal |
| `VITE_PUBLIC_ORIGIN` | `.env.production` | `https://roulette.housetandem.com` (where phones open the phone controller page from inside Discord) |

## 6. Build status (2026-10-15)

| Item | Status |
|---|---|
| Rules, reducer, payouts, host | ✅ Unit-tested (`npm test`) |
| Ball path lands in the host's pocket for any wheel angle/direction/speed/seed | ✅ Unit-tested |
| Twist ratchet, flick launch, phone controller | ✅ e2e with synthetic DeviceMotion (`scripts/e2e-phone-controller.mjs`), relay and PeerJS |
| Multiplayer betting & spins, chips conserved, all players agree | ✅ e2e (`scripts/e2e.mjs`), relay and PeerJS |
| Learn to spin (`/practice`) | ✅ e2e with synthetic DeviceMotion (`scripts/e2e-practice.mjs`); coaching tips unit-tested |
| Calibrate (`/calibrate`) | ✅ e2e with synthetic screen-down motion (`scripts/e2e-calibrate.mjs`); profile fitting, grading, strokes, axis unit-tested |
| Real phones | 🟡 Not yet tried. Twist uses `rotationRate.alpha`; confirm on iPhone and Android that it's the screen-normal axis |
| Discord Activity | 🟡 Needs a Discord application (ID + secret) and URL mappings, as for the dice app |
| Deploy | ✅ Live at https://roulette.housetandem.com (also https://discord-activity-roulette.pete-872.workers.dev); e2e passes against production on both transports |

## 7. Ideas not in v1 (need a design decision first)
- Split/street/corner bets, "repeat last bet", a bet timer, and per-player win streak callouts.
- Throw calibration (🎯) from the dice game, adapted to the flick.
