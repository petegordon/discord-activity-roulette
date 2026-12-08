# Phone as controller

Use a phone's browser as your controller: it spins the wheel for you at a table running where motion can't reach, such as a Discord Activity, a desktop browser, or a device without motion sensors.

This is the dice game's phone controller ([SHAKER-REMOTE.md](https://github.com/petegordon/discord-activity-dice/blob/main/SHAKER-REMOTE.md) in that repo) with the gesture swapped. The design and security model are the same, and that document has the full reasoning.

## Words

The game uses the House Tandem vocabulary for players and controllers:

- A **Player** is a person at the table. In a Discord Activity the player exists first (the Discord user).
- A **Controller** is an input device. A phone is a controller of kind `phone`, a **phone controller**. Its only state is **Available** (its page is open and connected to the table) or **Unavailable**.
- A **PlayerControllerSlot** is the binding of one controller to one player. It exists from bind to unbind; there is no empty slot. The host creates it (`bindPlayerControllerSlot`) and removes it (`unbindPlayerControllerSlot`).

On screen, **Phone as controller** is the feature (buttons and headings) and **phone controller** is the thing ("Phone controller connected"). Getting one working is **connect**.

## Why

Discord runs Activities in a cross-origin iframe that isn't delegated the `accelerometer` and `gyroscope` Permissions Policy features, so `devicemotion` never fires there and a frame can't turn it back on. A phone's own browser tab is a top-level page, so motion works there.

## At the table

- Without motion, your turn shows **📱 Spin with your phone** and a smaller **Quick spin**. In the lobby, **📱 Phone as controller** offers to connect a phone before the game starts.
- **📱** opens a sheet with a QR code (made locally with `uqr`), the full link, **Copy link**. In Discord on a phone it asks for a **second phone or tablet** instead (an *Open on this phone* button was removed 2026-11-11: one phone can't be the table and the controller); Quick spin stays as the fallback.
- Once the phone connects, everyone sees a 📱 badge on your chip and the sheet closes.
- **New link** revokes the old one; **Disconnect** stops using the phone.

## On the phone (`/phone`)

- **Tap to connect** (this also asks for motion permission on iPhone, from inside the tap).
- On your turn: **HOLD & TWIST**. A little wheel on the phone turns with your twist while the real one turns on the table. Then **NOW FLICK!** launches the ball.
- The phone shows the result only once the ball lands at the table (`landsInMs`), so it never spoils the spin.
- It keeps the screen awake while connected.
- **Menu** (top bar) opens a D-pad (▲ ◀ OK ▶ ▼) and **Back** that steer the table's menus: a focus ring moves on the table screen and OK clicks what it is on (lobby, betting table, rematch, the 📱 sheet). Gestures are off while the Menu is open. On a table opened from the games hub it also has **← Games**.

## From the games hub (play.housetandem.com)

The hub opens Roulette with its room in the fragment (`#play=1.…`, read by `src/hub/play-handoff.js`, a copy of the lab's `play/site/handoff.js`). The table remembers it for the tab (`sessionStorage` `roulette.hub`), plays as the saved name or "TV" without asking, keeps its own room and relay, binds a phone controller exactly as 📱 does, and sends the hub's first phone that phone controller's link. The hub's other phones stay on the hub. A reload of the table binds the same phone controller again and sends nothing to the hub.

**← Games** (top bar on the table, or in the phone's Menu) sends the phone controller `go` with the hub's phone page, then takes the table back to the hub with the hub's room, so the hub gets its phones back. The phone opens a `go` address only if it is on a House Tandem site or the hub (`isAllowedPhoneUrl`).

## Identity, slots, and what a phone controller may do

- The table makes a random key; the phone controller's id is derived from it (`src/net/identityKey.ts`). The key travels in the link's `#` fragment, which browsers never send to servers, and the phone moves it to `sessionStorage` and out of the address bar.
- The host binds the phone controller to the player and unbinds it (`bindPlayerControllerSlot` / `unbindPlayerControllerSlot`). A phone controller is in at most one slot, and a player's new slot replaces their old one.
- A phone controller can only ask for the state, send its own player's screen Menu presses (`nav`, `games`), `twist` (cosmetic, only relayed while its player is the spinner) and `spin` for its player on their turn. It can't bet, join as a player, or become host. Both transports mark phone controller connections; the sender can't claim it.
- Anyone with the link can spin for you, so the sheet warns not to show the code on a stream.

## Names on the wire

The wire uses the same words as the code. Every deploy updates the table, the phone page and the Worker together, so a wire name can change when the vocabulary does; the names below replaced the older "remote" and "pair" ones in one step (controller lab #188).

| What | On the wire |
|---|---|
| bind a PlayerControllerSlot (player → host) | message `{ t: "bind-phone-controller", phoneControllerId }` |
| unbind it (player → host) | message `{ t: "unbind-phone-controller" }` |
| the phone controller's hello (phone → host) | message `{ t: "phone-controller-hello" }` |
| a Menu press (phone → all, acted on only by the screen of the player whose slot holds it) | message `{ t: "nav", a }`, `a` ∈ up, down, left, right, ok, back |
| "← Games" (phone → all, same rule) | message `{ t: "games" }` |
| send the phone controller to a page (player → all, acted on only by that player's phone controller) | message `{ t: "go", phoneControllerId, url }` |
| the player's screen came from the games hub | `hub: true` on the player's `hello` and in `state` |
| a player's slot: its phone controller's id | `phoneControllerId` on the player in `state` |
| that phone controller is Available | `phoneControllerAvailable` on the player in `state` |
| the sender is a phone controller | `phoneController: true` on the envelope |
| the phone-controller role | `role: "phone-controller"` (relay URL `?role=phone-controller`, PeerJS connection metadata, the relay's socket attachment) |
| connected phone controllers | `phoneControllers` in the relay's `peers` frame |
| the phone controller page | `/phone` (`phone.html`), with `?room=`, `?t=` and `#k=` |

Two things still say "remote":

- **The phone's saved key** is in `sessionStorage` under `roulette.remote.<room>`. Stored data outlives a deploy, so the key keeps its name.
- **The page's old address.** The Worker redirects `/remote` (with its query string) to `/phone`, so a QR code still on a screen, a link already shared or a phone tab left open gets to the page. The key is in the `#` fragment, which the browser carries across the redirect.

A page loaded before a deploy keeps its old script until it is reloaded. The relay and the PeerJS host refuse a connection whose role they don't know (the old `role=remote`), so an old phone page can never be taken for a player; reloading it fixes it.

`test/wire.test.ts` plays one whole session through the relay Worker code and through PeerJS, and compares every URL dialled, every frame, every socket attachment and every close code with `test/fixtures/wire.json`. Change the wire only on purpose: record the fixture again and say what changed.

## Tests

`scripts/e2e-phone-controller.mjs` (relay and PeerJS):
1. A phone controller that connects before anyone is at the table never becomes host.
2. Bob connects a phone from the lobby. The phone twists (synthetic `rotationRate.alpha`), sees **NOW FLICK!**, flicks, and the spin is credited to Bob. The phone shows the same result.
3. The host leaves; Bob takes over and his phone keeps working.
4. **New link** makes the old phone link stop working.

`scripts/e2e-hub.mjs`: a table opened with a hub room (the hub's pad relay is a stand-in inside the page) sends the hub's phone its link; the phone connects, its Menu moves the table's focus ring and OK starts the game; a reload keeps the hub table; **← Games** sends the table and the phone back to the hub with its room.
