// The site's own question box, in place of the browser's confirm, prompt and
// alert pop-ups. One <AskHost/> is mounted in App; everything else calls:
//   askConfirm({ title, rows, body, amount, confirmLabel, cancelLabel, danger, careful }) -> true | false
//     rows: [[name, price], …], a column of prices above the body
//     amount: { label, value, note }; the note says the dollars charged (approxNote)
//   askForm({ title, body, fields, confirmLabel, ... })  -> { name: text } | null
//   askText({ title, label, initial, required, ... })    -> text | null
//   askCopy(title, text)  shows text the clipboard refused, ready to copy
// The page keeps running while the box is open (it froze under confirm()), so
// a caller re-checks its own "already in flight" latch after the await. Going
// to another page, or the account changing, answers the box with Cancel here.
import { h, React, useState, useEffect, useRef } from './utils.js';
import { openLayer } from './router.js';
import { closeX } from './dialog-a11y.js';

let current = null;   // the open question
let asked = 0;
let show = null;      // set while AskHost is mounted
let closeBox = null;  // takes the box off the screen at once
let boxKeys = null;   // the open box's key handler
let escapeHeld = false;
let pressed = null;   // where and when a button of the box was last pressed

// The second half of a double tap on an answer comes after the box is gone and
// lands on whatever was under it: "List 3 items" also opened the card behind.
window.addEventListener('click', (e) => {
  if (current || !pressed || e.detail === 0) return;
  const p = pressed;
  pressed = null;
  if (e.timeStamp - p.at < 500 && Math.hypot(e.clientX - p.x, e.clientY - p.y) < 40) {
    e.preventDefault(); e.stopImmediatePropagation();
  }
}, true);

// Listening from page load, before any dialog can mount, puts this ahead of
// every other key handler: some dialogs listen this early for Escape too.
window.addEventListener('keydown', (e) => {
  // Escape kept down repeats; without this the next repeat closed the dialog
  // that was under the box as well.
  if (escapeHeld && e.key === 'Escape' && e.repeat) { e.preventDefault(); e.stopImmediatePropagation(); return; }
  escapeHeld = false;
  if (boxKeys) boxKeys(e);
}, true);

function ask(opts, dismissed) {
  // One at a time: the second half of a double click must not ask again.
  if (current || !show) return Promise.resolve(dismissed);
  return new Promise(resolve => {
    current = { ...opts, id: ++asked, dismissed, resolve, opener: document.activeElement };
    show(current);
  });
}

function settle(q, value) {
  if (!q || current !== q) return;
  current = null;
  // Closed and focus handed back before the caller goes on, so what it does
  // next with the focused control works as it did after confirm().
  if (closeBox) closeBox();
  if (q.opener && q.opener.isConnected) {
    try { q.opener.focus({ preventScroll: true }); } catch (_) {}
  }
  if (show) show(null);
  q.resolve(value);
}
const dismiss = (q) => settle(q, q && q.dismissed);

export const askConfirm = (opts) => ask({ kind: 'confirm', ...opts }, false);
export const askForm = (opts) => ask({ kind: 'form', ...opts }, null);
export const askText = ({ title, body, confirmLabel, cancelLabel, danger, amount, ...field }) =>
  askForm({ title, body, confirmLabel, cancelLabel, danger, amount, fields: [{ ...field, name: 'text' }] })
    .then(v => (v ? v.text : null));
export const askCopy = (title, text) => ask({
  kind: 'copy', title, body: 'Your browser did not let us copy this for you.', confirmLabel: 'Copy', cancelLabel: 'Close',
  fields: [{ name: 'text', label: 'Text to copy', initial: String(text), readOnly: true, multiline: String(text).includes('\n') }]
}, null);
export const askNotice = (title, body) => ask({ kind: 'notice', title, body, confirmLabel: 'Close' }, null);

export function AskHost({ path, account }) {
  const [q, setQ] = useState(null);
  useEffect(() => {
    show = setQ;
    return () => { dismiss(current); show = null; };
  }, []);
  // Another page or another account: the question no longer stands. Learning
  // who is signed in while the page loads (null until then) is not a change.
  const asker = useRef({ path, account });
  useEffect(() => {
    const was = asker.current;
    asker.current = { path, account: account ?? was.account };
    if (was.path !== path || (was.account != null && account != null && was.account !== account)) dismiss(current);
  }, [path, account]);
  useEffect(() => {
    const onPop = () => dismiss(current);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  return q && h(AskBox, { key: q.id, q });
}

const stop = (e) => e.stopPropagation();

function AskBox({ q }) {
  const boxRef = useRef(null);
  const pressedOutside = useRef(false);
  const fields = q.fields || [];
  const [values, setValues] = useState(() => Object.fromEntries(fields.map(f => [f.name, f.initial || ''])));
  const [errs, setErrs] = useState({});
  const [copied, setCopied] = useState(false);

  React.useLayoutEffect(() => {
    const box = boxRef.current;
    // showModal puts the box above every page and dialog and makes them inert.
    try { box.showModal(); } catch (_) { box.setAttribute('open', ''); }
    closeBox = () => { try { box.close(); } catch (_) { box.removeAttribute('open'); } };
    // A question that destroys something or moves money (it names an amount, or
    // says careful) starts on the way out: Enter twice must not answer it.
    const first = box.querySelector('input, textarea') || box.querySelector(q.danger || q.amount || q.careful ? '.ask-cancel' : '.ask-confirm');
    if (first) { first.focus({ preventScroll: true }); if (first.select) first.select(); }
    // showModal scrolls to the first button: a long list opened with its title cut off.
    if (q.kind === 'confirm' || q.kind === 'notice') box.scrollTop = 0;

    // The phone's Back gesture, or a browser closing the box by itself.
    const onCancel = (e) => { e.preventDefault(); dismiss(q); };
    const onClose = () => dismiss(q);
    // Escape and Tab belong to this box, not to the dialog or page under it.
    boxKeys = (e) => {
      if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault(); e.stopImmediatePropagation();
        escapeHeld = true;
        dismiss(q);
      } else if (e.key === 'Tab') {
        e.preventDefault(); e.stopImmediatePropagation();
        const stops = Array.from(box.querySelectorAll('input, textarea, button'));
        const at = stops.indexOf(document.activeElement);
        const to = at < 0 ? (e.shiftKey ? stops.length - 1 : 0) : (at + (e.shiftKey ? -1 : 1) + stops.length) % stops.length;
        stops[to].focus();
      } else if (!box.contains(e.target)) {
        e.stopImmediatePropagation();
      }
    };
    box.addEventListener('cancel', onCancel);
    box.addEventListener('close', onClose);
    const closed = openLayer(() => dismiss(q));
    return () => {
      box.removeEventListener('cancel', onCancel);
      box.removeEventListener('close', onClose);
      closed();
      closeBox = boxKeys = null;
    };
  }, []);

  const submit = (e) => {
    e.preventDefault();
    if (q.kind === 'copy') {
      const field = boxRef.current.querySelector('input, textarea');
      field.focus(); field.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (_) {}
      setCopied(ok);
      return;
    }
    const bad = {};
    fields.forEach(f => {
      const text = values[f.name].trim();
      const err = f.required && !text ? `${f.label} is required.` : text && f.validate ? f.validate(text) : null;
      if (err) bad[f.name] = err;
    });
    setErrs(bad);
    const firstBad = fields.find(f => bad[f.name]);
    if (firstBad) { boxRef.current.querySelector(`[name="${firstBad.name}"]`).focus(); return; }
    settle(q, q.kind === 'form' ? Object.fromEntries(fields.map(f => [f.name, values[f.name].trim()])) : true);
  };
  // detail > 1: the second click of the double click that opened the box. It
  // lands on whatever the box put under the pointer and must not answer it.
  const again = (e) => e.detail > 1;
  const paragraphs = String(q.body || '').split('\n\n').filter(Boolean);

  return h('dialog', {
    ref: boxRef,
    className: 'ask',
    role: q.kind === 'confirm' || q.kind === 'notice' ? 'alertdialog' : 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': 'ask-title',
    'aria-describedby': paragraphs.length || q.amount || q.rows ? 'ask-body' : undefined,
    // Menus and drawers close on a press or key outside them; one in here is not that.
    onPointerDown: stop, onTouchStart: stop,
    onMouseDown: (e) => { e.stopPropagation(); pressedOutside.current = e.target === e.currentTarget; },
    onClick: (e) => {
      e.stopPropagation();
      if (e.detail > 0) pressed = { x: e.clientX, y: e.clientY, at: e.timeStamp };
      // The backdrop is part of the <dialog>. Only a press that began there
      // counts: selecting text and letting go outside must not cancel.
      if (e.target === e.currentTarget && pressedOutside.current && !again(e)) dismiss(q);
    },
    onKeyDown: (e) => {
      e.stopPropagation();
      if (e.key !== 'Enter') return;
      // Enter still held down from the button that opened the box.
      if (e.repeat) e.preventDefault();
      else if (e.target.tagName === 'TEXTAREA' && (e.ctrlKey || e.metaKey)) submit(e);
    }
  },
    h('form', { className: 'ask-panel', noValidate: true, onSubmit: submit },
      h('h2', { id: 'ask-title', className: 'ask-title' }, q.title),
      (paragraphs.length > 0 || q.amount || q.rows) && h('div', { id: 'ask-body', className: 'ask-body' },
        q.rows && h('ul', { className: 'ask-rows' }, q.rows.map(([name, price], i) =>
          h('li', { key: i }, h('span', null, name), ' ', h('strong', null, price)))),
        paragraphs.map((p, i) => h('p', { key: i }, p)),
        q.amount && h('div', { className: 'ask-amount' },
          h('span', null, q.amount.label), ' ', h('strong', null, q.amount.value)),
        q.amount?.note && h('p', null, q.amount.note)),
      fields.map(f => h('label', { key: f.name, className: 'field' },
        h('span', { className: 'field-label' }, f.label),
        h(f.multiline ? 'textarea' : 'input', {
          name: f.name,
          type: f.multiline ? undefined : 'text',
          value: values[f.name],
          readOnly: f.readOnly,
          placeholder: f.placeholder,
          maxLength: f.maxLength,
          inputMode: f.inputMode,
          autoComplete: 'off',
          'aria-required': f.required || undefined,
          'aria-invalid': errs[f.name] ? 'true' : undefined,
          'aria-describedby': errs[f.name] ? `ask-err-${f.name}` : undefined,
          onChange: (e) => { const v = e.target.value; setValues(o => ({ ...o, [f.name]: v })); setErrs(o => ({ ...o, [f.name]: null })); }
        }),
        errs[f.name] && h('span', { id: `ask-err-${f.name}`, className: 'field-error', role: 'alert' }, errs[f.name]))),
      h('div', { className: 'ask-actions' },
        q.kind !== 'notice' && h('button', {
          type: 'button', className: 'btn btn-ghost ask-cancel', onClick: (e) => { if (!again(e)) dismiss(q); }
        }, q.cancelLabel || 'Go back'),
        h('button', {
          type: 'submit', className: `btn ask-confirm ${q.danger ? 'ask-danger' : 'btn-accent'}`,
          onClick: (e) => { if (again(e)) e.preventDefault(); }
        }, copied ? 'Copied' : q.confirmLabel)),
      q.kind === 'copy' && h('span', { className: 'visually-hidden', role: 'status' }, copied ? 'Copied to clipboard.' : ''),
      // A notice and a copy box already end in a Close button.
      q.kind !== 'notice' && q.kind !== 'copy' && closeX((e) => { if (!again(e)) dismiss(q); }))
  );
}
