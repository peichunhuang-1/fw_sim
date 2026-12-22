// Typed DOM lookup helpers for webview scripts.

export function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el as T;
}

export function maybeById<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}
