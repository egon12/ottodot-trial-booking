// Small helpers shared by the 3 session-flow pages. Session state (which
// student, which booking) lives server-side, tied to the browser's session
// cookie - these pages never pass a bookingId around themselves.

async function api(path, options) {
  const res = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options && options.headers) },
  });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

async function getSession() {
  const { body } = await api("/api/session");
  return body;
}

async function resetSession() {
  await api("/api/session/reset", { method: "POST" });
  window.location.href = "/flow/booking.html";
}

function wireResetButton() {
  const btn = document.getElementById("resetSessionBtn");
  if (btn) btn.addEventListener("click", resetSession);
}

document.addEventListener("DOMContentLoaded", wireResetButton);
