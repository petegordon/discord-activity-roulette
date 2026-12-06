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
- **New link** revokes the old one; **Disconnect phone** stops using the phone.

## On the phone (`/remote`)

- **Tap to connect** (this also asks for motion permission on iPhone, from inside the tap).
- On your turn: **HOLD & TWIST**. A little wheel on the phone turns with your twist while the real one turns on the table. Then **NOW FLICK!** launches the ball.
- The phone shows the result only once the ball lands at the table (`landsInMs`), so it never spoils the spin.
- It keeps the screen awake while connected.

## Identity, slots, and what a phone controller may do

- The table makes a random key; the phone controller's id is derived from it (`src/net/identityKey.ts`). The key travels in the link's `#` fragment, which browsers never send to servers, and the phone moves it to `sessionStorage` and out of the address bar.
- The host binds the phone controller to the player and unbinds it (`bindPlayerControllerSlot` / `unbindPlayerControllerSlot`). A phone controller is in at most one slot, and a player's new slot replaces their old one.
- A phone controller can only ask for the state, `twist` (cosmetic, only relayed while its player is the spinner) and `spin` for its player on their turn. It can't bet, join as a player, or become host. Both transports mark phone controller connections; the sender can't claim it.
- Anyone with the link can spin for you, so the sheet warns not to show the code on a stream.

## Names on the wire

The code used to call the phone a "spinner remote" and the slot a "pairing". Those words still travel and are still stored, because tabs stay open across deploys, the relay serves old and new clients at once, and QR codes and links outlive both. They must not be renamed. They are kept in two files, `src/net/wire.ts` (shared) and `worker/src/wire.ts` (what only the Worker writes), and nothing else in the code uses them.

| In the code | On the wire or in storage |
|---|---|
| bind a PlayerControllerSlot (player → host) | message `{ t: "pair", remoteId }` |
| unbind it (player → host) | message `{ t: "unpair" }` |
| the phone controller's hello (phone → host) | message `{ t: "remote-hello" }` |
| a player's slot: its phone controller's id | `remoteId` on the player in `state` |
| that phone controller is Available | `remoteOnline` on the player in `state` |
| the sender is a phone controller | `remote: true` on the envelope |
| the phone-controller role | `role: "remote"` (relay URL `?role=remote`, PeerJS connection metadata, the relay's socket attachment) |
| connected phone controllers | `remotes` in the relay's `peers` frame |
| the phone controller page | `/remote` (`remote.html`), with `?room=`, `?t=` and `#k=` |
| the phone's saved key | `sessionStorage` key `roulette.remote.<room>` |

`test/wire.test.ts` plays one whole session through the relay Worker code and through PeerJS, and compares every URL dialled, every frame, every socket attachment and every close code with `test/fixtures/wire.json`, a capture made before the rename.

## Tests

`scripts/e2e-phone-controller.mjs` (relay and PeerJS):
1. A phone controller that connects before anyone is at the table never becomes host.
2. Bob connects a phone from the lobby. The phone twists (synthetic `rotationRate.alpha`), sees **NOW FLICK!**, flicks, and the spin is credited to Bob. The phone shows the same result.
3. The host leaves; Bob takes over and his phone keeps working.
4. **New link** makes the old phone link stop working.
