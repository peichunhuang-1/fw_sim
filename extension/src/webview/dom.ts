// Typed DOM lookup helpers for webview scripts.

export function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el as T;
}

/** `f` on a click, and on Enter or Space while `el` has the focus. */
export function onActivate(el: HTMLElement, f: () => void): void {
  el.addEventListener("click", f);
  el.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    ev.preventDefault();
    f();
  });
}
