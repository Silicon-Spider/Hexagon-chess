// dom.js — small DOM helpers shared by the UI modules.

export function $(selector, root) {
  return (root || document).querySelector(selector);
}

export function $$(selector, root) {
  return Array.from((root || document).querySelectorAll(selector));
}

export function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Create an element: h('button', { class: 'btn', onclick: fn }, 'Label', child…). */
export function h(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const k in attrs) {
      const v = attrs[k];
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (k === 'class') node.className = v;
      else if (k === 'html') node.innerHTML = v;
      else if (k === 'dataset') Object.assign(node.dataset, v);
      else node.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const c of children.flat()) {
    if (c === undefined || c === null || c === false) continue;
    node.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
  return node;
}

/**
 * Copy text to the clipboard. Uses the async Clipboard API where it is available (secure
 * contexts); otherwise falls back to execCommand('copy') with the text supplied through the
 * copy event. The fallback needs no helper element or selection, so it also works while a
 * modal dialog makes the rest of the page inert. execCommand's return value alone is not
 * trusted (Chromium reports success even when nothing was copied): the result is true only
 * if the copy event really carried the text.
 */
export async function copyText(text) {
  try {
    if (navigator.clipboard && globalThis.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) {
    /* fall through */
  }
  let written = false;
  const onCopy = (e) => {
    if (!e.clipboardData) return;
    e.clipboardData.setData('text/plain', String(text));
    e.preventDefault();
    written = true;
  };
  document.addEventListener('copy', onCopy, true);
  try {
    return document.execCommand('copy') && written;
  } catch (e) {
    return false;
  } finally {
    document.removeEventListener('copy', onCopy, true);
  }
}

let toastTimer = 0;

/** Brief notice at the bottom of the screen. kind: '' | 'good' | 'warn'. */
export function toast(message, kind = '') {
  const host = document.getElementById('toast');
  if (!host) return;
  host.textContent = message;
  host.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    host.className = `toast ${kind}`;
  }, 2600);
}

export function openDialog(dlg) {
  if (!dlg || dlg.open) return;
  try {
    dlg.showModal();
  } catch (e) {
    dlg.setAttribute('open', '');
  }
}

export function closeDialog(dlg, value) {
  if (!dlg || !dlg.open) return;
  try {
    dlg.close(value);
  } catch (e) {
    dlg.removeAttribute('open');
  }
}

export function anyDialogOpen() {
  return $$('dialog').some((d) => d.open);
}

/**
 * Close a dialog when its backdrop (the area outside the dialog box) is clicked. It closes on
 * the click, not on the press: on touch screens the tap's click event follows pointerdown,
 * and closing earlier would let that click land on whatever control lies under the finger
 * (Undo, a move in the list…). Closing only when both the press and the click were outside
 * the box also keeps the dialog open after a drag that starts or ends inside it.
 */
export function closeOnBackdrop(dlg) {
  const outside = (e) => {
    if (e.target !== dlg) return false;
    const r = dlg.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let downOutside = false;
  dlg.addEventListener('pointerdown', (e) => {
    downOutside = outside(e);
  });
  dlg.addEventListener('click', (e) => {
    const close = downOutside && outside(e);
    downOutside = false;
    if (close) closeDialog(dlg, 'cancel');
  });
}
