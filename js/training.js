// Treningi: biblioteka moich ćwiczeń (zdjęcia maszyn), szybki zapis serii, plany od trenera.
import { sb, $, $$, h, toast, openSheet, closeSheet, callAI, compressImage, attachMic, md } from "./helpers.js";
import { localDay } from "./calc.js";

const BUCKET = "exercise-photos";
const urlCache = new Map();
let userId = null;
export const setTrainingUser = (id) => (userId = id);

const fmtKg = (v) => String(Math.round(Number(v) * 100) / 100).replace(".", ",");
const parseNum = (v) => Number(String(v).replace(",", ".")) || 0;
const tutorialUrl = (name) => `https://www.youtube.com/results?search_query=${encodeURIComponent(`${name} technika ćwiczenia`)}`;

// Zdjęcia są w prywatnym buckecie — pobieramy podpisane linki (ważne 24 h) i trzymamy w pamięci
async function photoUrls(paths) {
  const need = [...new Set(paths.filter((p) => p && !urlCache.has(p)))];
  if (need.length) {
    const { data } = await sb.storage.from(BUCKET).createSignedUrls(need, 60 * 60 * 24);
    for (const d of data ?? []) if (d.signedUrl) urlCache.set(d.path, d.signedUrl);
  }
  return (p) => urlCache.get(p) ?? null;
}

export async function loadLibrary() {
  const [exs, sets] = await Promise.all([
    sb.from("exercises").select("*").order("name"),
    sb.from("exercise_sets").select("id, exercise_id, day, reps, kg, created_at")
      .order("created_at", { ascending: false }).limit(1500),
  ]);
  const list = exs.data ?? [];
  const url = await photoUrls(list.map((e) => e.photo_path));
  const lib = new Map();
  for (const e of list) lib.set(e.id, { ...e, photo: url(e.photo_path), sets: [] });
  for (const s of sets.data ?? []) lib.get(s.exercise_id)?.sets.push(s);
  return lib;
}

const lastOf = (e) => e.sets[0] ?? null;

// ───────── Porównanie ze znajomym ─────────
// Siłę różnych serii porównujemy szacowanym maksem na 1 powtórzenie (wzór Epleya)
const e1rm = (s) => Number(s.kg) * (1 + Number(s.reps) / 30);
const bestOf = (sets) => sets.reduce((b, s) => (!b || e1rm(s) > e1rm(b) ? s : b), null);
const words = (n) => new Set(String(n).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/ł/g, "l")
  .replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !["na", "the", "lub", "przy"].includes(w)));
// Każdy nazywa ćwiczenia po swojemu, więc dopasowujemy po wspólnych słowach w nazwie
function sameExercise(a, b) {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return false;
  const common = [...A].filter((w) => B.has(w)).length;
  return common / Math.min(A.size, B.size) >= 0.75 || common / new Set([...A, ...B]).size >= 0.5;
}

let friendCache = null; // { friends, records } — ładowane raz przy wejściu w Treningi
async function loadFriends() {
  const [f, r] = await Promise.all([sb.rpc("my_friends"), sb.rpc("friend_records")]);
  if (f.error) return (friendCache = { friends: [], records: [], off: true }); // migracja 04 nieuruchomiona
  return (friendCache = { friends: f.data ?? [], records: r.data ?? [] });
}
const friendRecordFor = (e) => friendCache?.records.filter((r) => sameExercise(r.exercise, e.name))
  .sort((a, b) => e1rm({ kg: b.best_kg, reps: b.best_reps }) - e1rm({ kg: a.best_kg, reps: a.best_reps })) ?? [];

function duelLine(mine, rec) {
  const me = mine ? e1rm(mine) : 0, him = e1rm({ kg: rec.best_kg, reps: rec.best_reps });
  const diff = Math.round(Math.abs(me - him));
  const who = h(rec.friend_name);
  if (!mine) return `${who} ma tu ${fmtKg(rec.best_kg)} kg × ${rec.best_reps}, a ty jeszcze nic. Do roboty 😏`;
  if (diff < 1) return `Remis z ${who}! Ktoś musi to przełamać 🤝`;
  return me > him ? `Prowadzisz z ${who} o ~${diff} kg 👑` : `${who} prowadzi o ~${diff} kg — brakuje niewiele 🔥`;
}

export async function openCompare(lib, onChange) {
  await loadFriends();
  const { friends, records, off } = friendCache;
  const mutual = friends.filter((f) => f.status === "mutual");
  const mine = [...lib.values()].map((e) => ({ e, best: bestOf(e.sets) })).filter((x) => x.best);

  const body = mutual.map((f) => {
    const his = records.filter((r) => r.friend_id === f.friend_id);
    const used = new Set();
    let wins = 0, losses = 0;
    const rows = mine.map(({ e, best }) => {
      const r = his.find((r) => !used.has(r) && sameExercise(r.exercise, e.name));
      if (!r) return "";
      used.add(r);
      const a = e1rm(best), b = e1rm({ kg: r.best_kg, reps: r.best_reps });
      if (Math.abs(a - b) >= 1) a > b ? wins++ : losses++;
      return `<div class="duel"><b class="full">${h(e.name)}</b>
        <span class="${a > b ? "win" : ""}">Ty: ${fmtKg(best.kg)} kg × ${best.reps}${a - b >= 1 ? " 👑" : ""}</span>
        <span class="${b > a ? "win" : ""}">${h(f.name)}: ${fmtKg(r.best_kg)} kg × ${r.best_reps}${b - a >= 1 ? " 👑" : ""}</span></div>`;
    }).join("");
    const rest = his.filter((r) => !used.has(r));
    return `<div class="card">
      <div class="row"><b class="grow">Ty vs ${h(f.name)}</b><span class="score">${wins} : ${losses}</span></div>
      ${rows || `<p class="muted small">Nie macie jeszcze wspólnych ćwiczeń z zapisanymi seriami.</p>`}
      ${rest.length ? `<details class="tips"><summary>Inne rekordy: ${h(f.name)} (${rest.length})</summary>
        ${rest.map((r) => `<div class="row wrow"><span class="grow">${h(r.exercise)}</span><span>${fmtKg(r.best_kg)} kg × ${r.best_reps}</span></div>`).join("")}</details>` : ""}
      <button type="button" class="btn ghost small" data-unfriend="${f.friend_id}">Przestań porównywać</button></div>`;
  }).join("");

  const pending = friends.filter((f) => f.status !== "mutual").map((f) => `<div class="row wrow">
    <span class="grow">${h(f.name)} <span class="muted small">${f.status === "sent" ? "— czeka, aż doda ciebie" : "— chce się z tobą porównywać"}</span></span>
    ${f.status === "received" ? `<button type="button" class="btn primary small" data-accept="${f.friend_id}">Akceptuj</button>` : ""}
    <button type="button" class="icon-btn" data-unfriend="${f.friend_id}" aria-label="Usuń">✕</button></div>`).join("");

  const sheet = openSheet(`
    <div class="sheet-head"><h3>🥊 Porównanie</h3><button class="icon-btn" data-close aria-label="Zamknij">✕</button></div>
    ${off ? `<p class="note">Porównanie nie jest jeszcze włączone w bazie (brak migracji 04).</p>` : `
    <p class="muted small">Liczy się najlepsza seria w ćwiczeniu, przeliczona na szacowany maks na 1 powtórzenie —
      więc 80 kg × 8 może wygrać z 85 kg × 3. Znajomy widzi <b>tylko rekordy w ćwiczeniach</b>, nic z jedzenia ani wagi.</p>
    ${body}
    ${pending ? `<div class="card">${pending}</div>` : ""}
    <form class="row" id="fr-add"><input class="grow" name="email" type="email" required placeholder="Mail kumpla z jego konta FitKcal">
      <button class="btn primary">Dodaj</button></form>
    <p class="muted small">Porównanie ruszy, gdy on też doda twój mail (albo kliknie „Akceptuj”).</p>`}`);

  const reopen = () => { closeSheet(); openCompare(lib, onChange); };
  const add = $("#fr-add", sheet);
  if (add) add.onsubmit = async (ev) => {
    ev.preventDefault();
    const { data, error } = await sb.rpc("add_friend", { p_email: add.email.value });
    if (error) return toast(error.message, "err");
    const msg = { not_found: "Nie ma konta z takim mailem", self: "To twój własny mail 😄",
      pending: "Dodano — teraz on musi dodać ciebie", mutual: "Gotowe, porównujecie się! 💪" }[data];
    toast(msg ?? "OK", data === "mutual" || data === "pending" ? "ok" : "warn");
    if (data === "mutual" || data === "pending") reopen();
  };
  $$("[data-accept]", sheet).forEach((b) => (b.onclick = async () => {
    const { error } = await sb.rpc("accept_friend", { p_id: b.dataset.accept });
    if (error) return toast(error.message, "err");
    toast("Porównujecie się! 💪", "ok"); reopen();
  }));
  $$("[data-unfriend]", sheet).forEach((b) => (b.onclick = async () => {
    if (!confirm("Przestać się porównywać? Znikną wzajemne rekordy (wasze dane zostają).")) return;
    const id = b.dataset.unfriend;
    await sb.from("friends").delete().or(`and(user_id.eq.${userId},friend_id.eq.${id}),and(user_id.eq.${id},friend_id.eq.${userId})`);
    reopen();
  }));
}

// ───────── Kafelki ─────────
export function tile(e, extra = "") {
  const last = lastOf(e);
  return `<button type="button" class="ex-tile" data-ex="${e.id}">
    <span class="ex-photo">${e.photo ? `<img src="${e.photo}" alt="" loading="lazy">` : "🏋️"}</span>
    <span class="ex-body"><b>${h(e.name)}</b>
      <span class="muted small">${last ? `${fmtKg(last.kg)} kg × ${last.reps}` : "jeszcze nie robione"}${e.location ? ` · 📍 ${h(e.location)}` : ""}</span>
      ${extra}</span></button>`;
}

export function newTile(name, extra = "") {
  return `<span class="ex-tile new">
    <span class="ex-photo">✨</span>
    <span class="ex-body"><b>${name}</b><span class="muted small">Nowe — nie ma go w Twojej bibliotece</span>${extra}
      <span class="row"><a class="btn small" href="${tutorialUrl(name)}" target="_blank" rel="noopener">▶ Tutorial</a>
      <button type="button" class="btn ghost small add-new" data-name="${h(name)}">＋ Do moich</button></span></span></span>`;
}

function bindTiles(root, lib, onChange, extra = {}) {
  $$(".ex-tile[data-ex]", root).forEach((b) => (b.onclick = () => {
    const e = lib.get(Number(b.dataset.ex));
    if (e) openExercise(e, { onChange, ...extra, target: b.dataset.target });
  }));
  $$(".add-new", root).forEach((b) => (b.onclick = () => openAddExercise(onChange, { name: b.dataset.name })));
}

// ═════════ Zakładka Treningi ═════════
export async function renderTraining(root, askCoach) {
  const again = () => renderTraining(root, askCoach);
  const [lib, plansRes] = await Promise.all([
    loadLibrary(),
    sb.from("training_plans").select("*").order("created_at", { ascending: false }),
    loadFriends().catch(() => null),
  ]);
  const invite = friendCache?.friends.some((f) => f.status === "received");
  const plans = plansRes.data ?? [];
  const today = localDay();
  const all = [...lib.values()];
  const doneToday = all.filter((e) => e.sets.some((s) => s.day === today));

  root.innerHTML = `
    <header class="page-head"><h2>Treningi</h2>
      ${friendCache?.off ? "" : `<button class="btn ghost small" id="cmp">🥊${invite ? " •" : ""}</button>`}
      <button class="btn primary small" id="ex-new">＋ Ćwiczenie</button></header>
    ${invite ? `<button class="banner" id="cmp2">🥊 Ktoś chce się z tobą porównywać w kilogramach →</button>` : ""}
    <button class="banner" id="ask">✨ Poproś trenera o trening na dziś →</button>
    ${doneToday.length ? `<h3 class="sec">Dziś zrobione</h3><div class="card">${doneToday.map((e) => `
      <div class="row wrow"><span class="grow">${h(e.name)}</span><span class="muted">${e.sets.filter((s) => s.day === today)
        .reverse().map((s) => `${fmtKg(s.kg)}×${s.reps}`).join(", ")}</span></div>`).join("")}</div>` : ""}
    ${plans.length ? `<h3 class="sec">Plany</h3>${plans.map((p) => `
      <div class="card plan-card"><div class="row"><b class="grow">${h(p.name)}</b>
        <button class="btn primary small" data-run="${p.id}">▶ Start</button></div>
        <div class="muted small">${(p.items ?? []).map((i) => h(i.ex ? lib.get(i.ex)?.name ?? "usunięte ćwiczenie" : i.new)).join(" · ")}</div></div>`).join("")}` : ""}
    <h3 class="sec">Moje ćwiczenia</h3>
    <div class="ex-grid">${all.map((e) => tile(e)).join("") ||
      `<p class="muted">Pusto. Kliknij <b>＋ Ćwiczenie</b> i zrób zdjęcie maszyny — AI rozpozna, co to za ćwiczenie.</p>`}</div>`;

  $("#ex-new", root).onclick = () => openAddExercise(again);
  $$("#cmp, #cmp2", root).forEach((b) => (b.onclick = () => openCompare(lib, again)));
  $("#ask", root).onclick = () => askCoach("Rozpisz mi trening na dziś z moich ćwiczeń");
  bindTiles(root, lib, again);
  $$("[data-run]", root).forEach((b) => (b.onclick = () =>
    openPlan(plans.find((p) => String(p.id) === b.dataset.run), lib, again)));
}

// ───────── Ćwiczenie: zapis serii + historia ─────────
export function openExercise(e, { onChange, back, target } = {}) {
  const today = localDay();
  const step = Number(e.kg_step) || 2.5;
  const last = lastOf(e);
  let changed = false;

  const sheet = openSheet(`
    <div class="sheet-head">
      ${back ? `<button class="icon-btn" id="ex-back" aria-label="Wróć do planu">‹</button>` : ""}
      <h3 class="grow">${h(e.name)}</h3><button class="icon-btn" data-close aria-label="Zamknij">✕</button></div>
    ${e.photo ? `<img class="ex-hero" src="${e.photo}" alt="">` : ""}
    <p class="muted small">${[e.muscles, e.location && `📍 ${e.location}`].filter(Boolean).map(h).join(" · ")}</p>
    ${target ? `<p class="note">Plan: <b>${h(target)}</b></p>` : ""}
    <div class="logger">
      <div class="stepper"><span>kg</span><button type="button" data-d="kg:-1" aria-label="Mniej kg">−</button>
        <input id="kg" inputmode="decimal" value="${fmtKg(last ? last.kg : 0)}"><button type="button" data-d="kg:1" aria-label="Więcej kg">+</button></div>
      <div class="stepper"><span>powt.</span><button type="button" data-d="reps:-1" aria-label="Mniej powtórzeń">−</button>
        <input id="reps" inputmode="numeric" value="${last ? last.reps : 10}"><button type="button" data-d="reps:1" aria-label="Więcej powtórzeń">+</button></div>
      <button class="btn primary wide" id="add-set">✓ Seria</button>
    </div>
    <div id="today-sets"></div>
    <details class="tips"><summary>Technika i tutorial</summary>
      ${md(e.tips || "Brak wskazówek — dopisz je w Edytuj.")}
      <a class="btn small" href="${tutorialUrl(e.name)}" target="_blank" rel="noopener">▶ Tutorial na YouTube</a></details>
    <div id="history"></div>
    <div class="row"><button class="btn ghost grow" id="ex-edit">Edytuj</button><button class="btn danger" id="ex-del">Usuń</button></div>`);

  window.addEventListener("sheetclose", () => changed && onChange?.(), { once: true });

  const kgIn = $("#kg", sheet), repsIn = $("#reps", sheet);
  $$("[data-d]", sheet).forEach((b) => (b.onclick = () => {
    const [k, dir] = b.dataset.d.split(":");
    if (k === "kg") kgIn.value = fmtKg(Math.max(0, parseNum(kgIn.value) + step * Number(dir)));
    else repsIn.value = Math.max(1, (parseInt(repsIn.value) || 0) + Number(dir));
  }));

  const renderSets = () => {
    const todays = e.sets.filter((s) => s.day === today).reverse();
    $("#today-sets", sheet).innerHTML = todays.length ? `<div class="sets">${todays.map((s, i) => `
      <span class="set">${i + 1}. <b>${fmtKg(s.kg)} kg × ${s.reps}</b><button type="button" class="icon-btn" data-del="${s.id}" aria-label="Usuń serię">✕</button></span>`).join("")}</div>` : "";
    $$("[data-del]", sheet).forEach((b) => (b.onclick = async () => {
      const { error } = await sb.from("exercise_sets").delete().eq("id", b.dataset.del);
      if (error) return toast(error.message, "err");
      e.sets = e.sets.filter((s) => String(s.id) !== b.dataset.del);
      changed = true; renderSets();
    }));

    // Historia: ostatnie sesje (bez dzisiejszej) + rekord
    const byDay = new Map();
    for (const s of e.sets) if (s.day !== today) (byDay.get(s.day) ?? byDay.set(s.day, []).get(s.day)).push(s);
    const best = e.sets.reduce((b, s) => (!b || Number(s.kg) > Number(b.kg) ? s : b), null);
    $("#history", sheet).innerHTML = byDay.size || best || friendRecordFor(e).length ? `
      <h3 class="sec">Historia</h3>
      ${best ? `<p class="small">🏆 Rekord: <b>${fmtKg(best.kg)} kg × ${best.reps}</b> <span class="muted">(${best.day})</span></p>` : ""}
      ${friendRecordFor(e).slice(0, 1).map((r) => `<p class="small duel-line">🥊 ${duelLine(bestOf(e.sets), r)}</p>`).join("")}
      ${[...byDay].slice(0, 8).map(([d, list]) => `<div class="row wrow"><span class="muted">${new Date(d + "T12:00")
        .toLocaleDateString("pl-PL", { day: "numeric", month: "short" })}</span><span class="grow"></span>
        <span>${list.reverse().map((s) => `${fmtKg(s.kg)}×${s.reps}`).join(", ")}</span></div>`).join("")}` : "";
  };
  renderSets();

  const addBtn = $("#add-set", sheet);
  addBtn.onclick = async () => {
    const kg = parseNum(kgIn.value), reps = parseInt(repsIn.value) || 0;
    if (reps < 1) return toast("Podaj liczbę powtórzeń", "warn");
    addBtn.disabled = true;
    const { data, error } = await sb.from("exercise_sets").insert({ exercise_id: e.id, day: today, reps, kg }).select().single();
    addBtn.disabled = false;
    if (error) return toast(error.message, "err");
    e.sets.unshift(data);
    changed = true;
    navigator.vibrate?.(20);
    renderSets();
    toast(`Seria ${e.sets.filter((s) => s.day === today).length} ✓`, "ok");
  };

  if (back) $("#ex-back", sheet).onclick = back;
  $("#ex-edit", sheet).onclick = () => openAddExercise(onChange, { existing: e });
  $("#ex-del", sheet).onclick = async () => {
    if (!confirm(`Usunąć „${e.name}” razem z historią serii?`)) return;
    const { error } = await sb.from("exercises").delete().eq("id", e.id);
    if (error) return toast(error.message, "err");
    if (e.photo_path) await sb.storage.from(BUCKET).remove([e.photo_path]);
    changed = true; closeSheet(); toast("Usunięto ćwiczenie");
  };
}

// ───────── Dodawanie / edycja ćwiczenia (zdjęcie → AI) ─────────
export function openAddExercise(onDone, { name = "", existing = null } = {}) {
  let image = null;
  const e = existing ?? { name, muscles: "", tips: "", location: "", kg_step: 2.5 };
  const sheet = openSheet(`
    <div class="sheet-head"><h3>${existing ? "Edytuj ćwiczenie" : "Nowe ćwiczenie"}</h3>
      <button class="icon-btn" data-close aria-label="Zamknij">✕</button></div>
    <div class="row">
      <label class="btn grow"><input type="file" accept="image/*" capture="environment" hidden class="pick">📷 Zdjęcie maszyny</label>
      <label class="btn ghost"><input type="file" accept="image/*" hidden class="pick">🖼</label>
    </div>
    <div class="preview">${existing?.photo ? `<img src="${existing.photo}" alt="">` : ""}</div>
    <div class="mic-field">
      <textarea id="ex-text" rows="2" placeholder="Opcjonalnie dopowiedz, np. „siada się i pcha nogami platformę”"></textarea>
      <button type="button" class="icon-btn mic" aria-label="Dyktuj">🎤</button>
    </div>
    <button class="btn wide" id="ex-ai">✨ Rozpoznaj z AI</button>
    <p class="note" id="ex-note" hidden></p>
    <form class="grid-form" id="exf">
      <label class="full">Nazwa<input name="name" value="${h(e.name)}" required placeholder="np. Wypychanie nóg na suwnicy"></label>
      <label class="full">Mięśnie<input name="muscles" value="${h(e.muscles ?? "")}" placeholder="np. czworogłowe, pośladki"></label>
      <label class="full">📍 Gdzie stoi?<input name="location" value="${h(e.location ?? "")}" placeholder="np. przy oknie, obok bieżni"></label>
      <label>Skok ciężaru<select name="kg_step">${[1, 1.25, 2, 2.5, 5, 10].map((v) =>
        `<option value="${v}" ${Number(e.kg_step) === v ? "selected" : ""}>${fmtKg(v)} kg</option>`).join("")}</select></label>
      <label class="full">Technika<textarea name="tips" rows="3">${h(e.tips ?? "")}</textarea></label>
      <button class="btn primary full" id="ex-save">Zapisz</button>
    </form>`);

  attachMic($(".mic", sheet), $("#ex-text", sheet));
  $$(".pick", sheet).forEach((inp) => (inp.onchange = async () => {
    const f = inp.files?.[0];
    if (!f) return;
    image = await compressImage(f, 1024, 0.78);
    $(".preview", sheet).innerHTML = `<img src="${image.preview}" alt="">`;
    inp.value = "";
  }));

  const f = $("#exf", sheet);
  const aiBtn = $("#ex-ai", sheet);
  aiBtn.onclick = async () => {
    const text = $("#ex-text", sheet).value.trim();
    if (!text && !image) return toast("Zrób zdjęcie maszyny albo opisz ćwiczenie", "warn");
    aiBtn.disabled = true; aiBtn.textContent = "Rozpoznaję…";
    try {
      const r = await callAI({ action: "exercise", text, image: image && { data: image.data, mime: image.mime } });
      const note = $("#ex-note", sheet);
      note.hidden = !r.note;
      note.textContent = r.note;
      if (r.name) {
        f.name.value = r.name; f.muscles.value = r.muscles; f.tips.value = r.tips; f.kg_step.value = String(r.kg_step);
        f.location.focus();
      }
    } catch (err) {
      toast(err.message, "err");
    } finally {
      aiBtn.disabled = false; aiBtn.textContent = "✨ Rozpoznaj ponownie";
    }
  };

  f.onsubmit = async (ev) => {
    ev.preventDefault();
    const btn = $("#ex-save", sheet);
    btn.disabled = true; btn.textContent = "Zapisuję…";
    try {
      let photo_path = existing?.photo_path ?? null;
      if (image) {
        const path = `${userId}/${Date.now()}.jpg`;
        const blob = await (await fetch(image.preview)).blob();
        const { error } = await sb.storage.from(BUCKET).upload(path, blob, { contentType: "image/jpeg" });
        if (error) throw error;
        if (photo_path) await sb.storage.from(BUCKET).remove([photo_path]);
        photo_path = path;
      }
      const row = { name: f.name.value.trim(), muscles: f.muscles.value.trim() || null, location: f.location.value.trim() || null,
        tips: f.tips.value.trim() || null, kg_step: Number(f.kg_step.value), photo_path };
      const { error } = existing
        ? await sb.from("exercises").update(row).eq("id", existing.id)
        : await sb.from("exercises").insert(row);
      if (error) throw error;
      closeSheet();
      toast(`Zapisano „${row.name}”`, "ok");
      onDone?.();
    } catch (err) {
      toast(err.message, "err");
      btn.disabled = false; btn.textContent = "Zapisz";
    }
  };
}

// ───────── Plan: kolejne ćwiczenia z kafelkami ─────────
function planTarget(i) {
  return [i.sets && i.reps ? `${i.sets}×${i.reps}` : i.sets ? `${i.sets} serie` : "", i.rest && `przerwa ${i.rest}`, i.note]
    .filter(Boolean).join(" · ");
}

export function openPlan(plan, lib, onChange) {
  const today = localDay();
  const sheet = openSheet(`
    <div class="sheet-head"><h3>${h(plan.name)}</h3><button class="icon-btn" data-close aria-label="Zamknij">✕</button></div>
    <p class="muted small">Klikaj ćwiczenia po kolei i zapisuj serie. ✓ = dziś już zrobione.</p>
    <div class="ex-grid">${(plan.items ?? []).map((i, n) => {
      const t = planTarget(i);
      const extra = `<span class="target">${n + 1}. ${h(t)}</span>`;
      if (i.ex && lib.get(i.ex)) {
        const e = lib.get(i.ex);
        const done = e.sets.filter((s) => s.day === today).length;
        return tile(e, extra + (done ? `<span class="done">✓ ${done} serie</span>` : "")).replace("<button", `<button data-target="${h(t)}"`);
      }
      return newTile(h(i.new ?? "Ćwiczenie"), extra);
    }).join("")}</div>
    <button class="btn danger wide" id="plan-del">Usuń plan</button>`);
  const reopen = () => loadLibrary().then((l) => openPlan(plan, l, onChange));
  bindTiles(sheet, lib, onChange, { back: reopen });
  $("#plan-del", sheet).onclick = async () => {
    if (!confirm(`Usunąć plan „${plan.name}”?`)) return;
    await sb.from("training_plans").delete().eq("id", plan.id);
    closeSheet(); onChange?.();
  };
}

// ═════════ Trener: kafelki i zapisywanie planów w odpowiedziach ═════════
export function coachHtml(text, lib) {
  const plans = [];
  const clean = text.replace(/```plan\s*([\s\S]*?)```/g, (_, j) => {
    try { plans.push(JSON.parse(j)); } catch { /* uszkodzony blok — pomijamy */ }
    return "";
  });
  let html = md(clean.trim())
    .replace(/\[\[ex:(\d+)\]\]/g, (_, id) => (lib.get(Number(id)) ? tile(lib.get(Number(id))) : ""))
    .replace(/\[\[new:([^\]]+)\]\]/g, (_, n) => newTile(n));
  html += plans.map((p) => `<button type="button" class="btn primary small save-plan" data-plan="${h(JSON.stringify(p))}">💾 Zapisz plan: ${h(p.name ?? "Trening")}</button>`).join("");
  return html;
}

export function bindCoach(root, lib, onChange) {
  bindTiles(root, lib, onChange);
  $$(".save-plan", root).forEach((b) => (b.onclick = async () => {
    let p;
    try { p = JSON.parse(b.dataset.plan); } catch { return toast("Nie udało się odczytać planu", "err"); }
    const items = (p.items ?? []).filter((i) => (i.ex && lib.has(Number(i.ex))) || i.new)
      .map((i) => ({ ...(i.ex ? { ex: Number(i.ex) } : { new: String(i.new) }), sets: i.sets ?? null, reps: i.reps ?? null, rest: i.rest ?? null, note: i.note ?? null }));
    if (!items.length) return toast("Plan nie zawiera ćwiczeń", "warn");
    const { error } = await sb.from("training_plans").insert({ name: String(p.name ?? "Trening").slice(0, 80), items });
    if (error) return toast(error.message, "err");
    b.disabled = true; b.textContent = "✓ Zapisano w Treningach";
  }));
}
