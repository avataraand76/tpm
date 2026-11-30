const DISPATCH_MS = 120;
const HOLD_MS = 30000;
const MAX_QUEUE_CHARS = 2000000;
const TEXT_INPUT_TYPES = new Set(["text", "search", ""]);

export const RFID_CODES_EVENT = "rfid-codes";

const setters = {
  TEXTAREA: Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value"
  ).set,
  INPUT: Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")
    .set,
};

let incoming = "";
let dispatchTimer = null;
let queue = "";
let queuedAt = 0;
let port = null;

function focusedField() {
  const el = document.activeElement;
  if (!el || !setters[el.tagName] || el.readOnly || el.disabled) return null;
  if (
    el.tagName === "INPUT" &&
    !TEXT_INPUT_TYPES.has((el.getAttribute("type") || "").toLowerCase())
  )
    return null;
  return el;
}

function followCaret(el) {
  const go = () => {
    if (!el.isConnected) return;
    const end = el.value.length;
    try {
      el.setSelectionRange(end, end);
    } catch {
      return;
    }
    if (el.tagName === "TEXTAREA") el.scrollTop = el.scrollHeight;
    else el.scrollLeft = el.scrollWidth;
  };
  requestAnimationFrame(go);
}

function flush() {
  if (!queue) return;
  if (Date.now() - queuedAt > HOLD_MS) {
    queue = "";
    return;
  }
  const el = focusedField();
  if (!el) return;
  const next = el.value + queue;
  queue = "";
  setters[el.tagName].call(el, next);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  followCaret(el);
}

function dispatch() {
  dispatchTimer = null;
  const data = incoming;
  incoming = "";
  if (!data) return;
  const event = new CustomEvent(RFID_CODES_EVENT, {
    cancelable: true,
    detail: data,
  });
  if (!window.dispatchEvent(event)) return;
  if (!queue || Date.now() - queuedAt > HOLD_MS) {
    queue = "";
    queuedAt = Date.now();
  }
  queue += data;
  if (queue.length > MAX_QUEUE_CHARS)
    queue = queue.slice(
      queue.indexOf("\n", queue.length - MAX_QUEUE_CHARS) + 1
    );
  flush();
}

function receive(data) {
  if (typeof data !== "string" || data.length === 0) return;
  incoming += data;
  if (!dispatchTimer) dispatchTimer = setTimeout(dispatch, DISPATCH_MS);
}

function onPortMessage(event) {
  receive(event.data);
}

document.addEventListener("focusin", flush);

const APP_ORIGIN = "android-app://" + window.location.hostname;

window.addEventListener("message", (event) => {
  if (!event.isTrusted || event.origin !== APP_ORIGIN || event.source !== null)
    return;
  if (!event.ports || !event.ports[0]) return;
  if (event.ports[0] !== port) {
    if (port) {
      port.onmessage = null;
      port.close();
    }
    port = event.ports[0];
    port.onmessage = onPortMessage;
    port.postMessage("ready");
  }
  receive(event.data);
});
