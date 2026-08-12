// Small helpers shared by the 4 session-flow pages. Session state (which
// parent, which student, which booking) lives server-side, tied to the
// browser's session cookie - these pages never pass a bookingId around.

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

async function loginParent(email) {
  return api("/api/session/login", { method: "POST", body: JSON.stringify({ email }) });
}

async function logoutParent() {
  await api("/api/session/logout", { method: "POST" });
  window.location.href = "/flow/booking.html";
}

function statusClasses(status) {
  return {
    confirmed: "bg-emerald-50 text-emerald-700 ring-emerald-600/20",
    pending_payment: "bg-amber-50 text-amber-700 ring-amber-600/20",
    payment_failed: "bg-red-50 text-red-700 ring-red-600/20",
  }[status] ?? "bg-slate-50 text-slate-600 ring-slate-500/20";
}

function statusBadge(status) {
  const label = status.replace(/_/g, " ");
  return `<span class="inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset ${statusClasses(status)}">${label}</span>`;
}

async function renderSessionBar() {
  const el = document.getElementById("sessionBar");
  if (!el) return;
  const session = await getSession();
  if (session.parent) {
    el.innerHTML = `
      <div class="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white px-4 py-2.5 text-sm shadow-sm">
        <div class="flex items-center gap-3">
          <span class="hidden sm:flex h-8 w-8 items-center justify-center rounded-full bg-indigo-600 font-semibold text-white">${session.parent.name.split(" ").map((n) => n[0]).join("")}</span>
          <div>
            <p class="font-medium text-slate-900">${session.parent.name}</p>
            <p class="text-xs text-slate-500">${session.parent.email}</p>
          </div>
        </div>
        <button id="logoutBtn" type="button" class="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50">Log out</button>
      </div>`;
    document.getElementById("logoutBtn").addEventListener("click", logoutParent);
  } else {
    el.innerHTML = `
      <div class="rounded-2xl border border-indigo-200 bg-indigo-50 px-4 py-3 text-sm">
        <p>Not signed in. <a href="/flow/login.html" class="font-semibold text-indigo-700 underline">Log in as a parent</a> to book.</p>
      </div>`;
  }
}

function wireResetButton() {
  const btn = document.getElementById("resetSessionBtn");
  if (btn) btn.addEventListener("click", resetSession);
}

document.addEventListener("DOMContentLoaded", () => {
  wireResetButton();
  renderSessionBar();
});