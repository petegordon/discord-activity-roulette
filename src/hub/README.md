# Games hub hand-off

`play-handoff.js` and `nav.js` are copies of `play/site/handoff.js` and `play/site/nav.js` in
[tandemonium-controller-lab](https://github.com/UsersFirst/tandemonium-controller-lab) (lab #174).
Don't edit them here: copy them again from the lab. `test/hub.test.ts` checks `play-handoff.js`
against the lab's copy when the lab is checked out next to this repo. The `.d.ts` files beside
them are this repo's types for them.

`session.ts` decides what a page opened from the hub (play.housetandem.com) does, and `focus.ts`
moves a TV-visible focus ring through the menus with a phone controller's Menu D-pad, the arrow
keys or a gamepad.
