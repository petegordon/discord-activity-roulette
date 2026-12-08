import type { NavAction } from "../net/protocol";
import { keyAction, nextTile, padActions, type Rect } from "./nav.js";

/**
 * A focus ring for the TV: move it through whatever menu is on screen with a
 * phone controller's Menu D-pad, the arrow keys or a gamepad's D-pad, and
 * press OK (Enter, A) to click what it is on. Back (Escape, B) closes the open
 * sheet, if there is one.
 *
 * The game says which elements can take focus right now (candidates), so this
 * knows nothing about the page.
 */
export type TvFocusOptions = {
  /** The elements that can take focus right now, in reading order. */
  candidates: () => HTMLElement[];
  /** Where focus starts when it is on nothing in the menu. Defaults to the first candidate. */
  preferred?: (candidates: HTMLElement[]) => HTMLElement | null;
  /** Back: close the open sheet or dialog, if any. */
  back: () => void;
  /** True while the game itself uses the arrow keys, Enter or Escape; the keyboard is left alone then. */
  gameUsesKeys?: () => boolean;
};

export const FOCUS_CLASS = "tv-focus";
const FOCUSABLE = "button, a[href], input, select";

/** The focusable elements under `roots` that are shown and enabled, in document order. */
export function focusableIn(roots: (HTMLElement | null | undefined)[]): HTMLElement[] {
  return roots
    .filter((r): r is HTMLElement => !!r && r.isConnected)
    .flatMap((r) => Array.from(r.querySelectorAll<HTMLElement>(FOCUSABLE)))
    .filter((el) => !(el as HTMLButtonElement).disabled && !el.closest("[hidden]") && el.getClientRects().length > 0);
}

const rectOf = (el: HTMLElement): Rect => {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
};

const isTextField = (el: Element | null): el is HTMLInputElement | HTMLTextAreaElement =>
  el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !["button", "submit", "checkbox", "radio", "range"].includes(el.type));

export class TvFocus {
  private current: HTMLElement | null = null;
  private padHeld = new Map<number, Set<string>>();
  private polling = false;

  constructor(private readonly opts: TvFocusOptions) {}

  /** One step from the phone controller's Menu, a key or a gamepad button. */
  act(a: NavAction) {
    if (a === "back") {
      this.opts.back();
      return;
    }
    const list = this.opts.candidates();
    if (!list.length) return;
    const active = document.activeElement as HTMLElement | null;
    let from = list.indexOf(active && list.includes(active) ? active : (this.current as HTMLElement));
    if (from === -1) {
      // Nothing in this menu has focus yet: the first press only shows where you are.
      this.focus(this.opts.preferred?.(list) ?? list[0]);
      return;
    }
    const el = list[from];
    if (a === "ok") {
      if (el instanceof HTMLSelectElement) this.stepSelect(el, 1);
      else if (isTextField(el)) el.form ? el.form.requestSubmit() : el.blur();
      else el.click();
      this.mark(el);
      return;
    }
    if (el instanceof HTMLSelectElement && (a === "left" || a === "right")) {
      this.stepSelect(el, a === "left" ? -1 : 1);
      return;
    }
    from = nextTile(list.map(rectOf), from, a);
    this.focus(list[from]);
  }

  /** Arrow keys, Enter and Escape on the TV's keyboard (or a TV remote that sends them). */
  attachKeyboard(target: Document = document) {
    target.addEventListener("keydown", (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.defaultPrevented) return;
      // Space and Backspace stay with the page (Space presses buttons, Backspace edits text).
      if (e.key === " " || e.key === "Backspace") return;
      const a = keyAction(e.key);
      if (!a || this.opts.gameUsesKeys?.()) return;
      const active = document.activeElement as HTMLElement | null;
      if (isTextField(active)) {
        // While typing only Enter (submits as usual), Escape and up/down (leave the field) mean anything.
        if (a === "ok" || a === "left" || a === "right") return;
        e.preventDefault();
        active.blur();
        if (a === "back") this.opts.back();
        else this.act(a);
        return;
      }
      // Enter on a focused button or link already clicks it.
      if (a === "ok" && active && (active instanceof HTMLButtonElement || active instanceof HTMLAnchorElement) && this.opts.candidates().includes(active)) {
        this.mark(active);
        return;
      }
      e.preventDefault();
      this.act(a);
    });
    // A mouse or touch user doesn't need the TV ring.
    target.addEventListener("pointerdown", () => this.unmark(), { capture: true });
  }

  /** A gamepad's D-pad or left stick, A (OK) and B (Back), polled only while one is connected. */
  attachGamepads() {
    if (typeof navigator === "undefined" || !navigator.getGamepads) return;
    const poll = () => {
      const pads = navigator.getGamepads().filter((p): p is Gamepad => !!p && p.connected);
      if (!pads.length) {
        this.polling = false;
        this.padHeld.clear();
        return;
      }
      for (const pad of pads) {
        const { pressed, held } = padActions(pad, this.padHeld.get(pad.index) ?? new Set());
        this.padHeld.set(pad.index, held);
        if (this.opts.gameUsesKeys?.()) continue;
        for (const a of pressed) this.act(a);
      }
      requestAnimationFrame(poll);
    };
    addEventListener("gamepadconnected", () => {
      if (this.polling) return;
      this.polling = true;
      requestAnimationFrame(poll);
    });
  }

  private stepSelect(el: HTMLSelectElement, by: number) {
    const n = el.options.length;
    if (!n) return;
    el.selectedIndex = (el.selectedIndex + by + n) % n;
    el.dispatchEvent(new Event("change", { bubbles: true }));
    this.mark(el);
  }

  private focus(el: HTMLElement) {
    el.focus();
    el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    this.mark(el);
  }

  private mark(el: HTMLElement) {
    if (this.current !== el) this.unmark();
    this.current = el;
    el.classList.add(FOCUS_CLASS);
  }

  private unmark() {
    this.current?.classList.remove(FOCUS_CLASS);
    this.current = null;
  }
}
