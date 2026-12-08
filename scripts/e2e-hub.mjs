// End-to-end test for a table opened from the House Tandem games hub (play.housetandem.com).
// Usage: node scripts/e2e-hub.mjs [baseUrl]
// Expects `npm run preview` (wrangler dev) to be serving baseUrl.
//
// Nothing here talks to the real hub: the hub's pad relay is a stand-in WebSocket inside the TV
// page, and play.housetandem.com is answered locally. The TV opens with a hub room in its
// fragment, binds a phone controller and sends the hub's first phone its link; the phone connects,
// steers the TV's lobby with its Menu D-pad, and "← Games" sends both back to the hub.
import { chromium } from "playwright-core";
import { mkdirSync } from "node:fs";

const base = process.argv[2] ?? "http://127.0.0.1:8787";
const outDir = "scripts/out";
mkdirSync(outDir, { recursive: true });
const HUB_ROOM = { code: "HUBE2E", hostKey: "0123456789abcdef0123456789abcdef", shared: "fedcba9876543210fedcba9876543210" };
const fragment = `play=1.${HUB_ROOM.code}.${HUB_ROOM.hostKey}.${HUB_ROOM.shared}`;

const browser = await chromium.launch({
  channel: "chrome",
  headless: true,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--autoplay-policy=no-user-gesture-required"],
});
const errors = [];
const fail = (msg) => {
  throw new Error(msg);
};
const stubHub = (ctx) =>
  ctx.route("https://play.housetandem.com/**", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>hub</title>hub" }));

try {
  // ---- TV ----
  const tvCtx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await stubHub(tvCtx);
  await tvCtx.addInitScript(() => {
    // The hub's pad relay, played here: one phone (number 1) is in the hub's room.
    const Real = window.WebSocket;
    window.__hubSent = [];
    window.WebSocket = class extends Real {
      constructor(url, ...rest) {
        if (!String(url).startsWith("wss://tandemonium-remote.housetandem.com/")) return new Real(url, ...rest);
        const fake = new EventTarget();
        fake.readyState = 1;
        fake.send = (data) => window.__hubSent.push({ url: String(url), msg: JSON.parse(data) });
        fake.close = () => {
          fake.readyState = 3;
        };
        const deliver = (data) => fake.onmessage?.({ data: JSON.stringify(data) });
        setTimeout(() => {
          deliver({ type: "relay" });
          deliver({ type: "phone-controller-joined", phoneController: 1 });
        }, 50);
        return fake;
      }
    };
  });
  const tv = await tvCtx.newPage();
  tv.on("pageerror", (e) => errors.push(`[tv] ${e.message}`));
  await tv.goto(`${base}/?t=relay&debug#${fragment}`, { referer: "https://play.housetandem.com/" });
  await tv.waitForFunction(() => window.roulette?.room?.players?.length > 0, null, { timeout: 30_000, polling: 200 });
  if (tv.url().includes("play=")) fail("the hub room was left in the address bar");
  if (await tv.locator("#name-prompt:not([hidden])").count()) fail("a hub table asked for a name");
  const tvName = await tv.evaluate(() => window.roulette.room.players[0].name);
  if (tvName !== "TV") fail(`hub table name is ${tvName}, expected TV`);
  if (!(await tv.locator("#back-to-games").isVisible())) fail("← Games isn't shown on a hub table");

  // The first hub phone is sent this table's phone controller link.
  await tv.waitForFunction(() => window.__hubSent.some((s) => s.msg.type === "to-phone-controller"), null, { timeout: 10_000 });
  const sent = await tv.evaluate(() => window.__hubSent);
  const go = sent.find((s) => s.msg.type === "to-phone-controller");
  if (go.msg.phoneController !== 1 || go.msg.msg.type !== "go") fail(`unexpected hand-off ${JSON.stringify(go.msg)}`);
  if (!go.url.includes(`code=${HUB_ROOM.code}`) || !go.url.includes("role=host")) fail(`hand-off joined ${go.url}`);
  const phoneLink = go.msg.msg.url.replace(/^https?:\/\/[^/]+/, base);
  console.log("hand-off: phone sent to", go.msg.msg.url.replace(/#.*/, "#k=…"));

  const session = await tv.evaluate(() => JSON.parse(sessionStorage.getItem("roulette.hub")));
  if (!session?.phonesSent || !session.phoneKey) fail(`hub session not kept: ${JSON.stringify(session)}`);

  // ---- phone ----
  const phCtx = await browser.newContext({ viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true });
  await stubHub(phCtx);
  const phone = await phCtx.newPage();
  phone.on("pageerror", (e) => errors.push(`[phone] ${e.message}`));
  await phone.goto(phoneLink);
  await phone.click("#r-connect");
  await tv.waitForFunction(
    () => {
      const r = window.roulette.room;
      const me = r.players.find((p) => p.id === window.roulette.self.id);
      return !!me?.phoneControllerAvailable;
    },
    null,
    { timeout: 20_000, polling: 200 },
  );
  console.log("phone controller connected and bound to the TV player");
  await phone.waitForSelector("#r-games:not([hidden])", { state: "attached", timeout: 10_000 });

  // ---- Menu D-pad steers the TV's lobby ----
  await phone.click("#r-menu-btn");
  if (!(await phone.locator("#r-menu").isVisible())) fail("Menu sheet didn't open");
  const focused = () => tv.evaluate(() => document.querySelector(".tv-focus")?.id || document.querySelector(".tv-focus")?.textContent || null);
  await phone.click('[data-nav="down"]');
  await tv.waitForFunction(() => !!document.querySelector(".tv-focus"), null, { timeout: 5_000 });
  const first = await focused();
  if (first !== "start") fail(`first press focused ${first}, expected Start game`);
  await phone.click('[data-nav="up"]');
  await tv.waitForTimeout(400);
  const second = await focused();
  if (second === "start") fail("up didn't move the focus ring");
  console.log("Menu D-pad: focus", first, "→", second);
  await phone.click('[data-nav="down"]');
  await tv.waitForTimeout(400);
  // Get back to Start game (down from the rounds picker) and press OK.
  for (let i = 0; i < 3 && (await focused()) !== "start"; i++) {
    await phone.click('[data-nav="down"]');
    await tv.waitForTimeout(300);
  }
  if ((await focused()) !== "start") fail(`couldn't reach Start game, at ${await focused()}`);
  await phone.click('[data-nav="ok"]');
  await tv.waitForFunction(() => window.roulette.room.game.phase === "betting", null, { timeout: 5_000 });
  console.log("OK on the phone started the game");

  // The betting table takes focus too.
  await phone.click('[data-nav="down"]');
  await tv.waitForTimeout(300);
  await phone.click('[data-nav="down"]');
  await tv.waitForTimeout(300);
  console.log("in play, focus on", await focused());
  await tv.screenshot({ path: `${outDir}/hub-tv.png` });
  await phone.screenshot({ path: `${outDir}/hub-phone-menu.png` });

  // ---- a reload keeps the hub table: same phone bound again, nothing sent to the hub twice ----
  const handoffs = sent.filter((s) => s.msg.type === "to-phone-controller").length;
  await tv.reload();
  await tv.waitForFunction(
    () => {
      const r = window.roulette?.room;
      const me = r?.players.find((p) => p.id === window.roulette.self.id);
      return !!me?.phoneControllerAvailable;
    },
    null,
    { timeout: 30_000, polling: 200 },
  );
  if (!(await tv.locator("#back-to-games").isVisible())) fail("← Games gone after a reload");
  const again = await tv.evaluate(() => window.__hubSent.filter((s) => s.msg.type === "to-phone-controller").length);
  if (again !== 0) fail(`the reload sent the hub's phones again (${again}, before ${handoffs})`);
  console.log("reload: still a hub table, the same phone controller bound again");

  // ---- ← Games: phone to the hub's phone page, TV to the hub, both with the hub's room ----
  const phoneNav = phone.waitForURL(/play\.housetandem\.com\/phone/, { timeout: 10_000 });
  const tvNav = tv.waitForURL(/play\.housetandem\.com\//, { timeout: 10_000 });
  await phone.click("#r-games");
  await Promise.all([phoneNav, tvNav]);
  if (!phone.url().includes(`code=${HUB_ROOM.code}`) || !phone.url().includes(`#k=${HUB_ROOM.shared}`)) fail(`phone went to ${phone.url()}`);
  if (!tv.url().endsWith(`#${fragment}`)) fail(`TV went to ${tv.url()}`);
  console.log("← Games: TV and phone are back on the hub with its room");

  if (errors.length) fail(`page errors:\n${errors.join("\n")}`);
  console.log("PASS");
} catch (e) {
  console.log("FAILED:", e.message);
  if (errors.length) console.log(errors.join("\n"));
  process.exitCode = 1;
} finally {
  await browser.close();
}
