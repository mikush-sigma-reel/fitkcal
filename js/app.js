import { sb, $, $$, h, r0, r1, MEALS, toast, openSheet, closeSheet, callAI, compressImage, attachMic, md } from "./helpers.js";
import { ACTIVITY, targets, sum, scale, localDay, shiftDay, mealForNow } from "./calc.js";
import { startScanner, lookupBarcode } from "./scanner.js";
import { SUPABASE_URL } from "./config.js";
import { renderTraining, loadLibrary, coachHtml, bindCoach, setTrainingUser } from "./training.js";

const state = { user: null, profile: null, weight: null, day: localDay(), pendingCoach: null };
const sel = new Set(); // zaznaczone wpisy w dzienniku (id)
const tgt = () => targets(state.profile, state.weight);
const view = () => $("#view");

// ═════════ Start ═════════
async function boot() {
  if (SUPABASE_URL.includes("TWOJ-PROJEKT")) return renderSetupNeeded();
  const { data: { session } } = await sb.auth.getSession();
  sb.auth.onAuthStateChange((event, s) => {
    if (event === "SIGNED_OUT") { state.user = null; renderLogin(); }
    if (event === "SIGNED_IN" && !state.user && s) { state.user = s.user; start(); }
  });
  if (!session) return renderLogin();
  state.user = session.user;
  start();
}

async function start() {
  document.body.classList.remove("auth");
  setTrainingUser(state.user.id);
  await loadProfile();
  window.onhashchange = route;
  if (!state.profile?.sex || !state.weight) location.hash = "#settings";
  route();
}

async function loadProfile() {
  const [{ data: p }, { data: w }] = await Promise.all([
    sb.from("profiles").select("*").maybeSingle(),
    sb.from("weights").select("day, weight_kg").order("day", { ascending: false }).limit(1),
  ]);
  state.profile = p ?? { id: state.user.id, training: {} };
  state.weight = w?.[0] ? Number(w[0].weight_kg) : null;
}

const VIEWS = { today: renderToday, coach: renderCoach, workouts: renderWorkouts, progress: renderProgress, settings: renderSettings };

function route() {
  const name = location.hash.slice(1) || "today";
  const fn = VIEWS[name] ?? renderToday;
  $$("#tabs a").forEach((a) => a.classList.toggle("active", a.getAttribute("href") === `#${name}`));
  document.body.dataset.view = name;
  sel.clear();
  closeSheet();
  fn().catch((e) => { console.error(e); toast(e.message, "err"); });
}

// ═════════ Logowanie ═════════
function renderSetupNeeded() {
  document.body.classList.add("auth");
  view().innerHTML = `<div class="auth-box"><div class="logo">🔥</div><h1>FitKcal</h1>
    <p class="muted">Uzupełnij <code>js/config.js</code> danymi projektu Supabase (instrukcja w README.md).</p></div>`;
}

function renderLogin() {
  document.body.classList.add("auth");
  view().innerHTML = `
    <form class="auth-box" id="login">
      <div class="logo">🔥</div><h1>FitKcal</h1>
      <p class="muted">Twój licznik kalorii z trenerem AI</p>
      <input name="email" type="email" placeholder="E-mail" autocomplete="email" required>
      <input name="password" type="password" placeholder="Hasło (min. 6 znaków)" autocomplete="current-password" minlength="6" required>
      <button class="btn primary" type="submit">Zaloguj</button>
      <button class="btn ghost" type="button" id="signup">Załóż konto</button>
    </form>`;
  const f = $("#login");
  f.onsubmit = async (e) => {
    e.preventDefault();
    const { error } = await sb.auth.signInWithPassword({ email: f.email.value, password: f.password.value });
    if (error) toast(error.message === "Invalid login credentials" ? "Zły e-mail lub hasło" : error.message, "err");
  };
  $("#signup").onclick = async () => {
    if (!f.reportValidity()) return;
    const { data, error } = await sb.auth.signUp({ email: f.email.value, password: f.password.value });
    if (error) return toast(error.message, "err");
    if (!data.session) toast("Sprawdź skrzynkę i potwierdź e-mail, potem się zaloguj");
  };
}

// ═════════ Dziś ═════════
async function renderToday() {
  const { data: entries = [], error } = await sb.from("food_entries").select("*").eq("day", state.day).order("created_at");
  if (error) throw error;
  const t = tgt(), s = sum(entries);
  const isToday = state.day === localDay();
  const dayLabel = isToday ? "Dziś" : state.day === shiftDay(localDay(), -1) ? "Wczoraj"
    : state.day === shiftDay(localDay(), 1) ? "Jutro"
    : new Date(state.day + "T12:00").toLocaleDateString("pl-PL", { weekday: "short", day: "numeric", month: "short" });

  const C = 2 * Math.PI * 52;
  const pct = t ? Math.min(1, s.kcal / t.kcal) : 0;
  const left = t ? t.kcal - r0(s.kcal) : null;

  const bar = (label, val, goal, cls) => `
    <div class="macro ${cls}">
      <div class="macro-top"><span>${label}</span><span><b>${r0(val)}</b>${goal ? ` / ${goal} g` : " g"}</span></div>
      <div class="track"><div style="width:${goal ? Math.min(100, (val / goal) * 100) : 0}%"></div></div>
    </div>`;

  const mealHtml = Object.entries(MEALS).map(([key, label]) => {
    const list = entries.filter((e) => e.meal === key);
    const kc = sum(list).kcal;
    return `<section class="meal">
      <div class="meal-head"><h3>${label}</h3><span class="muted">${r0(kc)} kcal</span>
        <button class="icon-btn add-meal" data-meal="${key}" aria-label="Dodaj do: ${label}">＋</button></div>
      ${list.map((e) => `
        <button class="entry ${sel.has(e.id) ? "sel" : ""}" data-id="${e.id}">
          <span class="entry-name"><span class="check">✓</span>${h(e.name)}${e.grams ? ` <span class="muted">${r0(e.grams)} g</span>` : ""}</span>
          <span class="entry-kcal">${r0(e.kcal)}</span>
          <span class="entry-macros muted">B ${r1(e.protein)} · T ${r1(e.fat)} · W ${r1(e.carbs)}</span>
        </button>`).join("") || `<div class="empty muted">—</div>`}
    </section>`;
  }).join("");

  view().innerHTML = `
    <header class="day-nav">
      <button class="icon-btn" id="prev" aria-label="Poprzedni dzień">‹</button>
      <h2>${dayLabel}</h2>
      <button class="icon-btn" id="next" aria-label="Następny dzień" ${state.day >= shiftDay(localDay(), 2) ? "disabled" : ""}>›</button>
    </header>
    ${t ? "" : `<a class="banner" href="#settings">Uzupełnij profil i wagę, żeby wyliczyć Twój dzienny cel →</a>`}
    <div class="card summary">
      <svg class="ring ${left !== null && left < 0 ? "over" : ""}" viewBox="0 0 120 120">
        <circle cx="60" cy="60" r="52" class="ring-bg"/>
        <circle cx="60" cy="60" r="52" class="ring-fg" stroke-dasharray="${C}" stroke-dashoffset="${C * (1 - pct)}"/>
        <text x="60" y="56" class="ring-num">${left !== null ? Math.abs(left) : r0(s.kcal)}</text>
        <text x="60" y="76" class="ring-sub">${left === null ? "kcal" : left >= 0 ? "zostało" : "ponad cel"}</text>
      </svg>
      <div class="summary-side">
        <div class="kv"><span class="muted">Zjedzone</span><b>${r0(s.kcal)} kcal</b></div>
        <div class="kv"><span class="muted">Cel</span><b>${t ? t.kcal + " kcal" : "—"}</b></div>
        ${bar("Białko", s.protein, t?.protein, "p")}
        ${bar("Tłuszcze", s.fat, t?.fat, "f")}
        ${bar("Węglowodany", s.carbs, t?.carbs, "c")}
      </div>
    </div>
    ${mealHtml}
    ${sel.size ? "" : `<p class="hint muted">Przytrzymaj wpis, żeby zaznaczyć kilka — zapiszesz je jako danie albo skopiujesz na inny dzień.</p>`}
    ${sel.size
      ? `<div class="selbar">
          <span class="grow"><b>${sel.size}</b> zazn. · ${r0(sum(entries.filter((e) => sel.has(e.id))).kcal)} kcal</span>
          <button class="btn small" id="sel-save">⭐ Danie</button>
          <button class="btn small" id="sel-copy">↔ Dzień</button>
          <button class="icon-btn" id="sel-del" aria-label="Usuń zaznaczone">🗑</button>
          <button class="icon-btn" id="sel-x" aria-label="Anuluj zaznaczanie">✕</button>
        </div>`
      : `<button class="fab" id="fab" aria-label="Dodaj jedzenie">＋</button>`}`;

  const go = (n) => { sel.clear(); state.day = shiftDay(state.day, n); renderToday(); };
  $("#prev").onclick = () => go(-1);
  $("#next").onclick = () => { if (state.day < shiftDay(localDay(), 2)) go(1); };
  $$(".add-meal").forEach((b) => (b.onclick = () => openAdd(b.dataset.meal)));

  const picked = () => entries.filter((e) => sel.has(e.id));
  const toggle = (id) => { sel.has(id) ? sel.delete(id) : sel.add(id); renderToday(); };
  $$(".entry").forEach((b) => {
    const id = Number(b.dataset.id);
    onLongPress(b, () => { navigator.vibrate?.(15); toggle(id); });
    b.onclick = () => (sel.size ? toggle(id) : openEntry(entries.find((e) => e.id === id)));
  });

  if (sel.size) {
    $("#sel-x").onclick = () => { sel.clear(); renderToday(); };
    $("#sel-save").onclick = () => openSaveDish(picked().map(({ name, grams, kcal, protein, fat, carbs }) =>
      ({ name, grams, kcal, protein, fat, carbs })));
    $("#sel-copy").onclick = () => openCopyMove(picked());
    $("#sel-del").onclick = async () => {
      if (!confirm(`Usunąć ${sel.size} wpis(y)?`)) return;
      const { error } = await sb.from("food_entries").delete().in("id", [...sel]);
      if (error) return toast(error.message, "err");
      sel.clear(); renderToday();
    };
  } else {
    $("#fab").onclick = () => openAdd();
  }
}

// Przytrzymanie palca (iOS nie ma natywnego "long press" dla przycisków)
function onLongPress(el, fn, ms = 450) {
  let timer = null, fired = false, x = 0, y = 0;
  const cancel = () => clearTimeout(timer);
  el.addEventListener("touchstart", (e) => {
    fired = false;
    x = e.touches[0].clientX; y = e.touches[0].clientY;
    timer = setTimeout(() => { fired = true; fn(); }, ms);
  }, { passive: true });
  el.addEventListener("touchmove", (e) => {
    if (Math.abs(e.touches[0].clientX - x) > 10 || Math.abs(e.touches[0].clientY - y) > 10) cancel();
  }, { passive: true });
  el.addEventListener("touchend", (e) => { cancel(); if (fired) e.preventDefault(); });
  el.addEventListener("contextmenu", (e) => { e.preventDefault(); if (!fired) fn(); }); // desktop: prawy klik
}

// ───────── Pasek dni (14 wstecz, 2 do przodu) ─────────
function dayStrip(selected) {
  const today = localDay();
  const days = Array.from({ length: 17 }, (_, i) => shiftDay(today, i - 14));
  return `<div class="daystrip">${days.map((d) => {
    const dt = new Date(d + "T12:00");
    const label = d === today ? "Dziś" : d === shiftDay(today, 1) ? "Jutro" : d === shiftDay(today, -1) ? "Wczoraj"
      : dt.toLocaleDateString("pl-PL", { weekday: "short" });
    return `<button type="button" data-day="${d}" class="${d === selected ? "on" : ""}"><small>${label}</small><b>${dt.getDate()}</b></button>`;
  }).join("")}</div>`;
}

function bindDayStrip(root, onPick) {
  const strip = $(".daystrip", root);
  $$("button", strip).forEach((b) => (b.onclick = () => {
    $$("button", strip).forEach((x) => x.classList.toggle("on", x === b));
    onPick(b.dataset.day);
  }));
  $(".on", strip)?.scrollIntoView({ inline: "center", block: "nearest" });
}

// ───────── Kopiuj / przenieś na inny dzień ─────────
function openCopyMove(list) {
  let day = state.day === localDay() ? shiftDay(localDay(), 1) : localDay();
  let meal = "keep";
  const sheet = openSheet(`
    <div class="sheet-head"><h3>${list.length > 1 ? `${list.length} wpisy` : h(list[0].name)} → inny dzień</h3>
      <button class="icon-btn" data-close aria-label="Zamknij">✕</button></div>
    <p class="muted small">Kopiuj = zjadłeś to samo jeszcze raz (zostaje też tutaj). Przenieś = pomyłka, wpis zmienia dzień.</p>
    ${dayStrip(day)}
    <div class="seg meal-seg">
      <button type="button" data-meal="keep" class="on">Bez zmian</button>
      ${Object.entries(MEALS).map(([k, l]) => `<button type="button" data-meal="${k}">${l}</button>`).join("")}
    </div>
    <div class="row">
      <button class="btn primary grow" id="cm-copy">⧉ Kopiuj</button>
      <button class="btn grow" id="cm-move">→ Przenieś</button>
    </div>`);
  bindDayStrip(sheet, (d) => (day = d));
  $$(".meal-seg button", sheet).forEach((b) => (b.onclick = () => {
    meal = b.dataset.meal;
    $$(".meal-seg button", sheet).forEach((x) => x.classList.toggle("on", x === b));
  }));
  const done = (msg) => {
    sel.clear(); closeSheet(); renderToday();
    toast(`${msg} na ${new Date(day + "T12:00").toLocaleDateString("pl-PL", { weekday: "long", day: "numeric", month: "short" })}`, "ok");
  };
  $("#cm-copy", sheet).onclick = async () => {
    const { error } = await sb.from("food_entries").insert(list.map((e) => ({
      day, meal: meal === "keep" ? e.meal : meal, name: e.name, grams: e.grams, kcal: e.kcal,
      protein: e.protein, fat: e.fat, carbs: e.carbs, source: e.source, barcode: e.barcode,
    })));
    if (error) return toast(error.message, "err");
    done("Skopiowano");
  };
  $("#cm-move", sheet).onclick = async () => {
    const patch = meal === "keep" ? { day } : { day, meal };
    const { error } = await sb.from("food_entries").update(patch).in("id", list.map((e) => e.id));
    if (error) return toast(error.message, "err");
    done("Przeniesiono");
  };
}

// ───────── Moje dania ─────────
function openSaveDish(items, existing = null) {
  const sheet = openSheet(`
    <div class="sheet-head"><h3>${existing ? "Edytuj danie" : "⭐ Zapisz jako danie"}</h3>
      <button class="icon-btn" data-close aria-label="Zamknij">✕</button></div>
    <label>Nazwa<input id="dish-name" value="${h(existing?.name ?? "")}" placeholder="np. Klasyczne tosty"></label>
    <div id="dish-items"></div>
    <div class="total" id="dish-total"></div>
    <button class="btn primary wide" id="dish-save">Zapisz</button>
    ${existing ? `<button class="btn danger wide" id="dish-del">Usuń danie</button>` : ""}`);
  const ed = itemsEditor($("#dish-items", sheet), items, () => {
    const s = sum(ed.items());
    $("#dish-total", sheet).innerHTML = `Razem: <b>${r0(s.kcal)} kcal</b> · B ${r1(s.protein)} · T ${r1(s.fat)} · W ${r1(s.carbs)}`;
  });
  $("#dish-name", sheet).focus();
  $("#dish-save", sheet).onclick = async () => {
    const name = $("#dish-name", sheet).value.trim();
    if (!name) return toast("Podaj nazwę dania", "warn");
    const clean = ed.items().map(({ name, grams, kcal, protein, fat, carbs }) =>
      ({ name, grams: r0(grams), kcal: r0(kcal), protein: r1(protein), fat: r1(fat), carbs: r1(carbs) }));
    if (!clean.length) return toast("Danie musi mieć choć jeden składnik", "warn");
    const row = { name, items: clean, updated_at: new Date().toISOString() };
    const { error } = existing
      ? await sb.from("saved_meals").update(row).eq("id", existing.id)
      : await sb.from("saved_meals").insert(row);
    if (error) return toast(error.message, "err");
    sel.clear(); closeSheet(); toast(`Zapisano „${name}” w ⭐ Moje`, "ok");
    if (document.body.dataset.view === "today") renderToday();
  };
  if (existing) $("#dish-del", sheet).onclick = async () => {
    if (!confirm(`Usunąć danie „${existing.name}”?`)) return;
    await sb.from("saved_meals").delete().eq("id", existing.id);
    closeSheet(); toast("Usunięto danie");
  };
}

// Edytowalna lista składników: zmiana gramów od razu przelicza kcal i makro danego składnika.
// Zwraca { items(), setMultiplier(m) }; checkboxy pozwalają pominąć składnik.
function itemsEditor(box, initial, onChange, { checkable = false } = {}) {
  const base = initial.map((i) => ({ ...i, grams: Number(i.grams) || 0 }));
  let cur = base.map((i) => ({ ...i }));
  const on = base.map(() => true);
  const num = (k, v, step) => `<label>${k}<input data-k="${k}" type="number" inputmode="decimal" step="${step}" value="${v}"></label>`;
  const render = () => {
    box.innerHTML = cur.map((it, i) => `
      <div class="item ${on[i] ? "" : "off"}" data-i="${i}">
        <div class="row">
          ${checkable ? `<input type="checkbox" class="it-on" ${on[i] ? "checked" : ""} aria-label="Uwzględnij">` : ""}
          <input class="it-name" value="${h(it.name)}">
          ${checkable ? "" : `<button type="button" class="icon-btn it-rm" aria-label="Usuń składnik">✕</button>`}
        </div>
        <div class="item-nums">
          ${num("g", r0(it.grams), "any")}${num("kcal", r0(it.kcal), "any")}
          ${num("B", r1(it.protein), "any")}${num("T", r1(it.fat), "any")}${num("W", r1(it.carbs), "any")}
        </div>
      </div>`).join("");
    $$(".item", box).forEach((row) => {
      const i = Number(row.dataset.i);
      const fields = { kcal: "kcal", B: "protein", T: "fat", W: "carbs" };
      const refresh = () => {
        $('[data-k="kcal"]', row).value = r0(cur[i].kcal);
        for (const k of ["B", "T", "W"]) $(`[data-k="${k}"]`, row).value = r1(cur[i][fields[k]]);
      };
      $(".it-name", row).oninput = (e) => (cur[i].name = e.target.value);
      $('[data-k="g"]', row).oninput = (e) => {
        // skalujemy od wartości bazowych, żeby wielokrotne zmiany nie kumulowały zaokrągleń
        const g = Number(e.target.value) || 0;
        cur[i] = { ...scale(base[i], g), name: cur[i].name };
        refresh(); onChange();
      };
      for (const [k, key] of Object.entries(fields)) {
        $(`[data-k="${k}"]`, row).oninput = (e) => {
          cur[i][key] = Number(e.target.value) || 0;
          // ręczna zmiana wartości ustala nową bazę dla dalszego skalowania
          base[i] = { ...cur[i] };
          onChange();
        };
      }
      const rm = $(".it-rm", row);
      if (rm) rm.onclick = () => { base.splice(i, 1); cur.splice(i, 1); on.splice(i, 1); render(); onChange(); };
      const cb = $(".it-on", row);
      if (cb) cb.onchange = () => { on[i] = cb.checked; row.classList.toggle("off", !cb.checked); onChange(); };
    });
  };
  render();
  queueMicrotask(onChange); // po zwróceniu obiektu, żeby wywołujący miał już do niego dostęp
  return {
    items: () => cur.filter((_, i) => on[i]),
    setMultiplier: (m) => { cur = base.map((b, i) => ({ ...scale(b, b.grams * m), name: cur[i].name })); render(); onChange(); },
  };
}

async function addEntries(rows, meal) {
  const { error } = await sb.from("food_entries").insert(rows.map((r) => ({
    day: state.day, meal, name: r.name, grams: r.grams || null,
    kcal: r0(r.kcal), protein: r1(r.protein), fat: r1(r.fat), carbs: r1(r.carbs),
    source: r.source ?? "manual", barcode: r.barcode ?? null,
  })));
  if (error) { toast(error.message, "err"); return false; }
  closeSheet();
  toast(`Dodano: ${r0(sum(rows).kcal)} kcal`, "ok");
  if (location.hash === "#today" || !location.hash) renderToday();
  return true;
}

// ───────── Arkusz dodawania ─────────
function mealPicker(selected) {
  return `<div class="seg meal-seg">${Object.entries(MEALS).map(([k, l]) =>
    `<button type="button" data-meal="${k}" class="${k === selected ? "on" : ""}">${l}</button>`).join("")}</div>`;
}

function openAdd(presetMeal) {
  let meal = presetMeal ?? (state.day === localDay() ? mealForNow() : "snack");
  let image = null, items = [], stopScan = null;

  const sheet = openSheet(`
    <div class="sheet-head"><h3>Dodaj jedzenie</h3><button class="icon-btn" data-close aria-label="Zamknij">✕</button></div>
    ${mealPicker(meal)}
    <div class="seg mode-seg">
      <button type="button" data-mode="ai" class="on">✨ AI</button>
      <button type="button" data-mode="mine">⭐ Moje</button>
      <button type="button" data-mode="code">▥ Kod</button>
      <button type="button" data-mode="manual">✎ Ręcznie</button>
    </div>

    <div class="pane" data-pane="ai">
      <div class="row">
        <label class="btn"><input type="file" accept="image/*" capture="environment" hidden class="pick">📷 Zdjęcie</label>
        <label class="btn ghost"><input type="file" accept="image/*" hidden class="pick">🖼 Galeria</label>
      </div>
      <div class="preview"></div>
      <div class="mic-field">
        <textarea id="ai-text" rows="3" placeholder="Opisz lub dopowiedz, np. „pół paczki frytek 750 g z piekarnika + 2 łyżki ketchupu”. Możesz dyktować mikrofonem z klawiatury."></textarea>
        <button type="button" class="icon-btn mic" aria-label="Dyktuj">🎤</button>
      </div>
      <button class="btn primary wide" id="analyze">Policz z AI</button>
      <div id="ai-result"></div>
    </div>

    <div class="pane" data-pane="mine" hidden>
      <input id="mine-q" type="search" placeholder="Szukaj w moich daniach…">
      <div id="mine-list"></div>
    </div>

    <div class="pane" data-pane="code" hidden>
      <div id="scan-area"></div>
      <div class="row"><input id="code-input" inputmode="numeric" placeholder="lub wpisz kod ręcznie"><button class="btn" id="code-go">Szukaj</button></div>
      <div id="code-result"></div>
    </div>

    <form class="pane grid-form" data-pane="manual" hidden>
      <label class="full">Nazwa<input name="name" required></label>
      <label>Gramy<input name="grams" type="number" inputmode="decimal" step="any"></label>
      <label>Kcal<input name="kcal" type="number" inputmode="decimal" step="any" required></label>
      <label>Białko<input name="protein" type="number" inputmode="decimal" step="any" value="0"></label>
      <label>Tłuszcze<input name="fat" type="number" inputmode="decimal" step="any" value="0"></label>
      <label>Węgle<input name="carbs" type="number" inputmode="decimal" step="any" value="0"></label>
      <button class="btn primary full">Dodaj</button>
    </form>`);

  const stop = () => { stopScan?.(); stopScan = null; };
  window.addEventListener("sheetclose", stop, { once: true });

  $$(".meal-seg button", sheet).forEach((b) => (b.onclick = () => {
    meal = b.dataset.meal;
    $$(".meal-seg button", sheet).forEach((x) => x.classList.toggle("on", x === b));
  }));

  $$(".mode-seg button", sheet).forEach((b) => (b.onclick = async () => {
    $$(".mode-seg button", sheet).forEach((x) => x.classList.toggle("on", x === b));
    $$(".pane", sheet).forEach((p) => (p.hidden = p.dataset.pane !== b.dataset.mode));
    stop();
    if (b.dataset.mode === "mine") renderMine();
    if (b.dataset.mode === "code") {
      try { stopScan = await startScanner("scan-area", (code) => { stopScan = null; showProduct(code); }); }
      catch (e) { $("#scan-area", sheet).innerHTML = `<p class="muted">Kamera niedostępna (${h(e.message || e)}). Wpisz kod ręcznie.</p>`; }
    }
  }));

  // — AI —
  attachMic($(".mic", sheet), $("#ai-text", sheet));
  $$(".pick", sheet).forEach((inp) => (inp.onchange = async () => {
    const f = inp.files?.[0];
    if (!f) return;
    image = await compressImage(f);
    $(".preview", sheet).innerHTML = `<img src="${image.preview}" alt=""><button class="icon-btn" id="rm-img" aria-label="Usuń zdjęcie">✕</button>`;
    $("#rm-img", sheet).onclick = () => { image = null; $(".preview", sheet).innerHTML = ""; };
    inp.value = "";
  }));

  const analyzeBtn = $("#analyze", sheet);
  analyzeBtn.onclick = async () => {
    const text = $("#ai-text", sheet).value.trim();
    if (!text && !image) return toast("Zrób zdjęcie albo opisz, co jesz", "warn");
    analyzeBtn.disabled = true; // blokuje podwójne kliknięcie = podwójne zapytanie
    analyzeBtn.textContent = "Liczę…";
    try {
      const res = await callAI({ action: "food", day: state.day, text, image: image && { data: image.data, mime: image.mime } });
      items = res.items.map((i) => ({ ...i, source: "ai" }));
      renderItems(res);
    } catch (e) {
      toast(e.message, "err");
    } finally {
      analyzeBtn.disabled = false;
      analyzeBtn.textContent = "Policz ponownie";
    }
  };

  function renderItems(res) {
    const box = $("#ai-result", sheet);
    if (!items.length) { box.innerHTML = `<p class="note">${h(res?.note || "Nic nie rozpoznano.")}</p>`; return; }
    const conf = { low: "niska", medium: "średnia", high: "wysoka" }[res?.confidence] ?? "";
    box.innerHTML = `
      ${res ? `<p class="note">${h(res.note)}${conf ? ` <span class="muted">(pewność: ${conf})</span>` : ""}</p>` : ""}
      <div id="ai-items"></div>
      <div class="total" id="ai-total"></div>
      <button class="btn primary wide" id="ai-add">Dodaj do dziennika</button>
      <button class="btn ghost wide" id="ai-dish">⭐ Zapisz jako moje danie</button>`;
    const ed = itemsEditor($("#ai-items", box), items, () => {
      const s = sum(ed.items());
      $("#ai-total", sheet).innerHTML = `Razem: <b>${r0(s.kcal)} kcal</b> · B ${r1(s.protein)} · T ${r1(s.fat)} · W ${r1(s.carbs)}`;
    });
    $("#ai-add", sheet).onclick = () => addEntries(ed.items().map((i) => ({ ...i, source: "ai" })), meal);
    $("#ai-dish", sheet).onclick = () => {
      // dodaj do dziennika i od razu zaproponuj zapis jako danie
      const list = ed.items();
      addEntries(list.map((i) => ({ ...i, source: "ai" })), meal).then((ok) => ok && openSaveDish(list));
    };
  }

  // — Moje dania —
  async function renderMine() {
    const box = $("#mine-list", sheet);
    box.innerHTML = `<p class="muted">Ładuję…</p>`;
    const { data: dishes = [], error } = await sb.from("saved_meals").select("*").order("name");
    if (error) { box.innerHTML = `<p class="note">${h(error.message)}</p>`; return; }
    if (!dishes.length) {
      box.innerHTML = `<p class="note">Nie masz jeszcze zapisanych dań. W dzienniku przytrzymaj wpisy i kliknij <b>⭐ Danie</b>, albo zapisz wynik z ✨ AI.</p>`;
      return;
    }
    const filter = $("#mine-q", sheet).value.trim().toLowerCase();
    box.innerHTML = dishes.filter((d) => !filter || d.name.toLowerCase().includes(filter)).map((d) => {
      const s = sum(d.items ?? []);
      return `<button class="dish" data-id="${d.id}"><span class="grow"><b>${h(d.name)}</b>
        <span class="muted small">${(d.items ?? []).map((i) => h(i.name)).join(", ")}</span></span>
        <span class="entry-kcal">${r0(s.kcal)}</span></button>`;
    }).join("") || `<p class="muted">Brak dań pasujących do „${h(filter)}”.</p>`;
    $$(".dish", box).forEach((b) => {
      const d = dishes.find((x) => String(x.id) === b.dataset.id);
      b.onclick = () => openDish(d);
      onLongPress(b, () => openSaveDish(d.items, d));
    });
  }

  function openDish(d) {
    const box = $("#mine-list", sheet);
    box.innerHTML = `
      <div class="row"><button class="icon-btn" id="dish-back" aria-label="Wróć">‹</button><b class="grow">${h(d.name)}</b>
        <button class="btn ghost small" id="dish-edit">Edytuj</button></div>
      <div class="seg mult-seg">${[0.5, 1, 1.5, 2].map((m) =>
        `<button type="button" data-m="${m}" class="${m === 1 ? "on" : ""}">${m === 0.5 ? "½" : m === 1.5 ? "1½" : m}×</button>`).join("")}</div>
      <p class="muted small">Odznacz składnik, którego dziś nie było. Zmiana gramów przelicza resztę.</p>
      <div id="dish-items"></div>
      <div class="total" id="dish-total"></div>
      <button class="btn primary wide" id="dish-add">Dodaj do dziennika</button>`;
    const ed = itemsEditor($("#dish-items", box), d.items ?? [], () => {
      const s = sum(ed.items());
      $("#dish-total", box).innerHTML = `Razem: <b>${r0(s.kcal)} kcal</b> · B ${r1(s.protein)} · T ${r1(s.fat)} · W ${r1(s.carbs)}`;
    }, { checkable: true });
    $$(".mult-seg button", box).forEach((b) => (b.onclick = () => {
      $$(".mult-seg button", box).forEach((x) => x.classList.toggle("on", x === b));
      ed.setMultiplier(Number(b.dataset.m));
    }));
    $("#dish-back", box).onclick = renderMine;
    $("#dish-edit", box).onclick = () => openSaveDish(d.items, d);
    $("#dish-add", box).onclick = () => {
      const list = ed.items();
      if (!list.length) return toast("Zaznacz choć jeden składnik", "warn");
      addEntries(list, meal);
    };
  }
  $("#mine-q", sheet).oninput = renderMine;

  // — Kod kreskowy —
  $("#code-go", sheet).onclick = () => { const c = $("#code-input", sheet).value.trim(); if (c) { stop(); showProduct(c); } };

  async function showProduct(code) {
    const box = $("#code-result", sheet);
    $("#scan-area", sheet).innerHTML = "";
    box.innerHTML = `<p class="muted">Szukam ${h(code)}…</p>`;
    let p = null;
    try { p = await lookupBarcode(code); } catch { /* sieć */ }
    if (!p) {
      box.innerHTML = `<p class="note">Nie znalazłem produktu <b>${h(code)}</b> w Open Food Facts. Zrób zdjęcie etykiety w zakładce ✨ AI — odczyta wartości.</p>`;
      return;
    }
    const g0 = p.serving ?? 100;
    box.innerHTML = `
      <div class="card product">
        <b>${h(p.name)}</b> <span class="muted">${h(p.quantity)}</span>
        <p class="muted">na 100 g: ${r0(p.per100.kcal)} kcal · B ${r1(p.per100.protein)} · T ${r1(p.per100.fat)} · W ${r1(p.per100.carbs)}</p>
        <div class="row"><label class="grow">Ile gramów?<input id="p-g" type="number" inputmode="decimal" value="${g0}"></label></div>
        <p id="p-calc"></p>
        <button class="btn primary wide" id="p-add">Dodaj</button>
      </div>`;
    const calc = () => {
      const g = Number($("#p-g", sheet).value) || 0, k = g / 100;
      return { name: p.name, grams: g, kcal: p.per100.kcal * k, protein: p.per100.protein * k,
        fat: p.per100.fat * k, carbs: p.per100.carbs * k, source: "barcode", barcode: code };
    };
    const show = () => { const c = calc(); $("#p-calc", sheet).innerHTML = `<b>${r0(c.kcal)} kcal</b> · B ${r1(c.protein)} · T ${r1(c.fat)} · W ${r1(c.carbs)}`; };
    $("#p-g", sheet).oninput = show;
    show();
    $("#p-add", sheet).onclick = () => addEntries([calc()], meal);
  }

  // — Ręcznie —
  $('[data-pane="manual"]', sheet).onsubmit = (e) => {
    e.preventDefault();
    const f = e.target;
    addEntries([{ name: f.name.value, grams: Number(f.grams.value) || null, kcal: Number(f.kcal.value),
      protein: Number(f.protein.value), fat: Number(f.fat.value), carbs: Number(f.carbs.value) }], meal);
  };
}

// ───────── Edycja wpisu ─────────
function openEntry(e) {
  let meal = e.meal;
  const sheet = openSheet(`
    <div class="sheet-head"><h3>Edytuj wpis</h3><button class="icon-btn" data-close aria-label="Zamknij">✕</button></div>
    ${mealPicker(meal)}
    <form class="grid-form" id="ef">
      <label class="full">Nazwa<input name="name" value="${h(e.name)}" required></label>
      <label>Gramy<input name="grams" type="number" inputmode="decimal" step="any" value="${e.grams ?? ""}"></label>
      <label>Kcal<input name="kcal" type="number" inputmode="decimal" step="any" value="${r0(e.kcal)}"></label>
      <label>Białko<input name="protein" type="number" inputmode="decimal" step="any" value="${r1(e.protein)}"></label>
      <label>Tłuszcze<input name="fat" type="number" inputmode="decimal" step="any" value="${r1(e.fat)}"></label>
      <label>Węgle<input name="carbs" type="number" inputmode="decimal" step="any" value="${r1(e.carbs)}"></label>
      <button class="btn primary full">Zapisz</button>
    </form>
    <div class="row">
      <button class="btn ghost grow" id="again">↔ Kopiuj / przenieś</button>
      <button class="btn ghost" id="dish">⭐</button>
      <button class="btn danger" id="del">Usuń</button>
    </div>`);
  const f = $("#ef", sheet);
  $$(".meal-seg button", sheet).forEach((b) => (b.onclick = () => {
    meal = b.dataset.meal;
    $$(".meal-seg button", sheet).forEach((x) => x.classList.toggle("on", x === b));
  }));
  // gramy przeliczają resztę na bieżąco; ręczna zmiana kcal/makro ustala nową bazę
  let base = { grams: Number(e.grams) || 0, kcal: +e.kcal, protein: +e.protein, fat: +e.fat, carbs: +e.carbs };
  f.grams.oninput = () => {
    const s = scale(base, Number(f.grams.value) || 0);
    f.kcal.value = r0(s.kcal); f.protein.value = r1(s.protein); f.fat.value = r1(s.fat); f.carbs.value = r1(s.carbs);
  };
  for (const k of ["kcal", "protein", "fat", "carbs"]) {
    f[k].oninput = () => {
      base = { grams: Number(f.grams.value) || 0, kcal: +f.kcal.value, protein: +f.protein.value, fat: +f.fat.value, carbs: +f.carbs.value };
    };
  }
  $("#dish", sheet).onclick = () => openSaveDish([{ name: f.name.value, grams: +f.grams.value, kcal: +f.kcal.value,
    protein: +f.protein.value, fat: +f.fat.value, carbs: +f.carbs.value }]);
  f.onsubmit = async (ev) => {
    ev.preventDefault();
    const { error } = await sb.from("food_entries").update({
      meal, name: f.name.value, grams: Number(f.grams.value) || null, kcal: +f.kcal.value,
      protein: +f.protein.value, fat: +f.fat.value, carbs: +f.carbs.value,
    }).eq("id", e.id);
    if (error) return toast(error.message, "err");
    closeSheet(); renderToday();
  };
  $("#again", sheet).onclick = () => openCopyMove([e]);
  $("#del", sheet).onclick = async () => {
    if (!confirm(`Usunąć „${e.name}”?`)) return;
    const { error } = await sb.from("food_entries").delete().eq("id", e.id);
    if (error) return toast(error.message, "err");
    closeSheet(); renderToday();
  };
}

// ═════════ Trener ═════════
const QUICK = [
  "Co zjeść, żeby domknąć dzisiejsze makro?",
  "Zaproponuj mi trening na dziś",
  "Podsumuj mój ostatni tydzień",
  "Rozpisz mi plan treningowy na tydzień",
];

async function renderCoach() {
  const { data: msgs = [] } = await sb.from("chat_messages").select("role, content, created_at")
    .order("created_at", { ascending: false }).limit(60);
  msgs.reverse();
  let lib = new Map();
  try { lib = await loadLibrary(); } catch { /* bez biblioteki kafelki się po prostu nie pokażą */ }
  const bubble = (m) => m.role === "assistant" ? coachHtml(m.content, lib) : `<p>${h(m.content)}</p>`;

  view().innerHTML = `
    <header class="page-head"><h2>Trener</h2><button class="btn ghost small" id="clear">Wyczyść</button></header>
    <div class="chat" id="chat">
      ${msgs.length ? "" : `<div class="bubble assistant"><p>Cześć! Znam Twój profil, cel i to, co dziś zjadłeś. Pytaj o treningi, jedzenie albo postępy 💪</p></div>`}
      ${msgs.map((m) => `<div class="bubble ${m.role}">${bubble(m)}</div>`).join("")}
    </div>
    <div class="chips">${QUICK.map((q) => `<button class="chip">${h(q)}</button>`).join("")}</div>
    <form class="composer" id="composer">
      <textarea id="msg" rows="1" placeholder="Napisz albo dyktuj…"></textarea>
      <button type="button" class="icon-btn mic" aria-label="Dyktuj">🎤</button>
      <button class="icon-btn send" aria-label="Wyślij">➤</button>
    </form>`;

  const chat = $("#chat"), input = $("#msg"), form = $("#composer");
  const rebind = () => bindCoach(chat, lib, async () => { lib = await loadLibrary(); });
  rebind();
  const scroll = () => window.scrollTo(0, document.body.scrollHeight);
  scroll();
  attachMic($(".mic", form), input);
  input.oninput = () => { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 140) + "px"; };

  let busy = false;
  const send = async (text) => {
    text = text.trim();
    if (!text || busy) return;
    busy = true;
    form.classList.add("busy");
    chat.insertAdjacentHTML("beforeend", `<div class="bubble user"><p>${h(text)}</p></div><div class="bubble assistant typing"><span></span><span></span><span></span></div>`);
    input.value = ""; input.oninput(); scroll();
    try {
      const res = await callAI({ action: "chat", day: localDay(), message: text });
      $(".typing", chat).outerHTML = `<div class="bubble assistant">${coachHtml(res.reply, lib)}</div>`;
      rebind();
    } catch (e) {
      $(".typing", chat).outerHTML = `<div class="bubble assistant error"><p>⚠️ ${h(e.message)}</p></div>`;
    } finally {
      busy = false;
      form.classList.remove("busy");
      scroll();
    }
  };

  form.onsubmit = (e) => { e.preventDefault(); send(input.value); };
  input.onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey && !("ontouchstart" in window)) { e.preventDefault(); send(input.value); } };
  $$(".chip").forEach((c) => (c.onclick = () => send(c.textContent)));
  $("#clear").onclick = async () => {
    if (!confirm("Wyczyścić historię rozmowy?")) return;
    await sb.from("chat_messages").delete().eq("user_id", state.user.id);
    renderCoach();
  };

  if (state.pendingCoach) { const q = state.pendingCoach; state.pendingCoach = null; send(q); }
}

// ═════════ Treningi ═════════
// deklaracje funkcji (nie const), bo VIEWS odwołuje się do nich na górze pliku
function askCoach(q) { state.pendingCoach = q; location.hash = "#coach"; }
function renderWorkouts() { return renderTraining(view(), askCoach); }

// ═════════ Postępy ═════════
async function renderProgress() {
  const today = localDay(), from = shiftDay(today, -6);
  const [{ data: weights = [] }, { data: food = [] }] = await Promise.all([
    sb.from("weights").select("id, day, weight_kg").order("day", { ascending: false }).limit(90),
    sb.from("food_entries").select("day, kcal, protein").gte("day", from).lte("day", today),
  ]);
  const t = tgt();

  // Wykres wagi (SVG)
  const pts = [...weights].reverse();
  let chart = `<p class="muted center">Dodaj co najmniej 2 pomiary, żeby zobaczyć wykres.</p>`;
  if (pts.length >= 2) {
    const W = 320, H = 140, pad = 24;
    const ws = pts.map((p) => Number(p.weight_kg));
    const min = Math.min(...ws) - 0.5, max = Math.max(...ws) + 0.5;
    const t0 = new Date(pts[0].day).getTime(), t1 = new Date(pts.at(-1).day).getTime() || t0 + 1;
    const x = (d) => pad + ((new Date(d).getTime() - t0) / (t1 - t0 || 1)) * (W - pad * 2);
    const y = (v) => H - pad - ((v - min) / (max - min)) * (H - pad * 2);
    const line = pts.map((p) => `${x(p.day).toFixed(1)},${y(p.weight_kg).toFixed(1)}`).join(" ");
    chart = `<svg class="wchart" viewBox="0 0 ${W} ${H}">
      <text x="2" y="${y(max - 0.5) + 4}" class="axis">${r1(max - 0.5)}</text>
      <text x="2" y="${y(min + 0.5) + 4}" class="axis">${r1(min + 0.5)}</text>
      <polyline points="${line}" class="wline"/>
      ${pts.map((p) => `<circle cx="${x(p.day).toFixed(1)}" cy="${y(p.weight_kg).toFixed(1)}" r="2.5" class="wdot"/>`).join("")}
    </svg>`;
  }
  const change = pts.length >= 2 ? r1(pts.at(-1).weight_kg - pts[0].weight_kg) : null;

  // Ostatnie 7 dni kcal
  const days = Array.from({ length: 7 }, (_, i) => shiftDay(from, i));
  const per = Object.fromEntries(days.map((d) => [d, 0]));
  for (const f of food) per[f.day] = (per[f.day] ?? 0) + Number(f.kcal);
  const logged = days.filter((d) => per[d] > 0);
  const avg = logged.length ? r0(logged.reduce((s, d) => s + per[d], 0) / logged.length) : 0;
  const top = Math.max(t?.kcal ?? 0, ...Object.values(per), 1);

  view().innerHTML = `
    <header class="page-head"><h2>Postępy</h2></header>
    <form class="card row" id="wform">
      <label class="grow">Waga dziś (kg)<input name="w" type="number" inputmode="decimal" step="0.1" value="${weights[0]?.day === today ? weights[0].weight_kg : ""}" placeholder="${state.weight ?? "np. 85.4"}" required></label>
      <button class="btn primary">Zapisz</button>
    </form>
    <div class="card">
      <div class="row"><b class="grow">Waga</b>${change !== null ? `<span class="${change <= 0 ? "good" : "bad"}">${change > 0 ? "+" : ""}${change} kg</span>` : ""}</div>
      ${chart}
    </div>
    <div class="card">
      <div class="row"><b class="grow">Kalorie — 7 dni</b><span class="muted">śr. ${avg} kcal${t ? ` / cel ${t.kcal}` : ""}</span></div>
      <div class="bars">
        ${days.map((d) => `<div class="bar-col"><div class="bar-wrap"><div class="bar ${t && per[d] > t.kcal ? "over" : ""}" style="height:${(per[d] / top) * 100}%"></div></div>
          <span>${new Date(d + "T12:00").toLocaleDateString("pl-PL", { weekday: "narrow" })}</span></div>`).join("")}
        ${t ? `<div class="goal-line" style="bottom:${18 + (t.kcal / top) * 120}px"></div>` : ""}
      </div>
    </div>
    <div class="card">
      <b>Pomiary</b>
      ${weights.slice(0, 15).map((w) => `<div class="row wrow"><span class="grow">${w.day}</span><b>${w.weight_kg} kg</b>
        <button class="icon-btn wdel" data-id="${w.id}" aria-label="Usuń pomiar">✕</button></div>`).join("") || `<p class="muted">Brak</p>`}
    </div>`;

  $("#wform").onsubmit = async (e) => {
    e.preventDefault();
    const val = Number(String(e.target.w.value).replace(",", "."));
    const { error } = await sb.from("weights").upsert({ user_id: state.user.id, day: today, weight_kg: val }, { onConflict: "user_id,day" });
    if (error) return toast(error.message, "err");
    await loadProfile();
    toast("Zapisano wagę — cel przeliczony", "ok");
    renderProgress();
  };
  $$(".wdel").forEach((b) => (b.onclick = async () => {
    if (!confirm("Usunąć pomiar?")) return;
    await sb.from("weights").delete().eq("id", b.dataset.id);
    await loadProfile();
    renderProgress();
  }));
}

// ═════════ Ustawienia ═════════
async function renderSettings() {
  const p = state.profile ?? {}, tr = p.training ?? {}, fp = p.food_prefs ?? {};
  const [{ data: usage }, { data: secret, error: secretErr }] = await Promise.all([
    sb.from("ai_usage").select("count").eq("day", localDay()).maybeSingle(),
    sb.from("user_secrets").select("gemini_key").eq("user_id", state.user.id).maybeSingle(),
  ]);
  const ownKey = secret?.gemini_key ?? "";
  const opt = (val, cur, label) => `<option value="${val}" ${String(cur) === String(val) ? "selected" : ""}>${label}</option>`;

  view().innerHTML = `
    <header class="page-head"><h2>Profil</h2></header>
    <form id="sf">
      <div class="card grid-form">
        <h3 class="full">O mnie</h3>
        <label class="full">Imię<input name="name" value="${h(p.name ?? "")}"></label>
        <label>Płeć<select name="sex">${opt("", p.sex, "—")}${opt("m", p.sex, "Mężczyzna")}${opt("f", p.sex, "Kobieta")}</select></label>
        <label>Data urodzenia<input name="birth_date" type="date" value="${p.birth_date ?? ""}"></label>
        <label>Wzrost (cm)<input name="height_cm" type="number" inputmode="decimal" value="${p.height_cm ?? ""}"></label>
        <label>Waga (kg)<input name="weight" type="number" inputmode="decimal" step="0.1" value="${state.weight ?? ""}"></label>
        <label class="full">Aktywność<select name="activity_level">${Object.entries(ACTIVITY).map(([k, v]) => opt(k, p.activity_level ?? "light", v.label)).join("")}</select></label>
      </div>

      <div class="card grid-form">
        <h3 class="full">Cel</h3>
        <label>Cel<select name="goal">${opt("cut", p.goal ?? "cut", "Redukcja")}${opt("maintain", p.goal, "Utrzymanie")}${opt("bulk", p.goal, "Masa")}</select></label>
        <label>Tempo (kg/tydz.)<select name="rate_kg_week">${[0.25, 0.5, 0.75, 1].map((v) => opt(v, Number(p.rate_kg_week ?? 0.5), v)).join("")}</select></label>
        <label>Białko (g/kg)<input name="protein_g_kg" type="number" step="0.1" inputmode="decimal" value="${p.protein_g_kg ?? 2}"></label>
        <label>Tłuszcz (g/kg)<input name="fat_g_kg" type="number" step="0.1" inputmode="decimal" value="${p.fat_g_kg ?? 0.8}"></label>
        <div class="full targets" id="tg"></div>
      </div>

      <div class="card grid-form">
        <h3 class="full">Treningi <span class="muted small">— trener bierze to pod uwagę</span></h3>
        <label>Gdzie<select name="t_place">${["siłownia", "dom", "plener", "mieszane"].map((v) => opt(v, tr.place ?? "siłownia", v)).join("")}</select></label>
        <label>Poziom<select name="t_level">${["początkujący", "średni", "zaawansowany"].map((v) => opt(v, tr.experience ?? "średni", v)).join("")}</select></label>
        <label>Dni w tygodniu<input name="t_days" type="number" min="1" max="7" inputmode="numeric" value="${tr.days_per_week ?? 3}"></label>
        <label>Minut na sesję<input name="t_min" type="number" inputmode="numeric" value="${tr.session_min ?? 60}"></label>
        <label class="full">Sprzęt<input name="t_eq" value="${h(tr.equipment ?? "")}" placeholder="np. pełna siłownia / hantle 2×20 kg, drążek"></label>
        <label class="full">Kontuzje / ograniczenia<input name="t_inj" value="${h(tr.injuries ?? "")}" placeholder="np. bolące kolano, bez skoków"></label>
        <label class="full">Co lubisz / czego nie<input name="t_likes" value="${h(tr.likes ?? "")}" placeholder="np. lubię martwy ciąg, nie znoszę biegania"></label>
        <label class="full">Inne uwagi dla trenera<textarea name="t_notes" rows="2">${h(tr.notes ?? "")}</textarea></label>
      </div>

      <div class="card grid-form">
        <h3 class="full">Jedzenie <span class="muted small">— żeby trener proponował to, co zjesz</span></h3>
        <label class="full">Co lubisz jeść<textarea name="f_likes" rows="2" placeholder="np. tosty, makaron, kurczak, twaróg, pizza z piekarnika">${h(fp.likes ?? "")}</textarea></label>
        <label class="full">Czego nie jesz<input name="f_dislikes" value="${h(fp.dislikes ?? "")}" placeholder="np. ryby, komosa, brokuły"></label>
        <label class="full">Budżet<input name="f_budget" value="${h(fp.budget ?? "")}" placeholder="np. ~60–70 zł/tydz., dużo jedzenia z domu"></label>
        <label class="full">Gotowanie<input name="f_cooking" value="${h(fp.cooking ?? "")}" placeholder="np. mikrofala i patelnia, max 15 min"></label>
        <label class="full">Inne<input name="f_notes" value="${h(fp.notes ?? "")}" placeholder="np. jem w szkole/pracy z pudełka"></label>
      </div>

      <div class="card grid-form">
        <h3 class="full">Co trener ma pamiętać</h3>
        <label class="full"><textarea name="coach_notes" rows="3">${h(p.coach_notes ?? "Redukcja tłuszczu, ale chcę budować mięśnie i robić progresję siłową. Nowości proponuj rzadko, chyba że poproszę.")}</textarea></label>
      </div>
      <button class="btn primary wide">Zapisz</button>
    </form>
    ${secretErr ? "" : `<div class="card grid-form" id="keycard">
      <h3 class="full">🔑 Własny klucz AI <span class="muted small">— opcjonalnie, za darmo</span></h3>
      <p class="full muted small">Bez klucza korzystasz ze wspólnej puli, którą dzielicie się we dwoje.
        Z własnym kluczem masz swoją osobną darmową pulę od Google. Klucz zakładasz w 2 minuty:
        <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">aistudio.google.com/apikey</a> →
        „Create API key” → skopiuj i wklej tutaj. Widzisz go tylko ty.</p>
      ${ownKey
        ? `<div class="full row"><span class="grow">Ustawiony ✓ <span class="muted">(…${h(ownKey.slice(-4))})</span></span>
             <button type="button" class="btn ghost small" id="key-del">Usuń</button></div>`
        : `<label class="full">Klucz Gemini<input id="key-in" type="password" autocomplete="off" placeholder="AIza…"></label>
           <button type="button" class="btn full" id="key-save">Zapisz klucz</button>`}
    </div>`}
    <div class="card">
      <div class="row"><span class="grow muted">Zapytania AI dziś</span><b>${usage?.count ?? 0}${ownKey ? ` <span class="muted small">(twój klucz)</span>` : ""}</b></div>
      <div class="row"><span class="grow muted">Mocny model (Gemini 3.8 Flash)</span><b>${Math.min(usage?.count ?? 0, 10)} / 10</b></div>
      <p class="muted small">Pierwsze 10 zapytań dnia liczy mądrzejszy model, potem apka sama przechodzi na szybszy „Lite”.</p>
      <div class="row"><span class="grow muted">Konto</span><span>${h(state.user.email)}</span></div>
      <button class="btn ghost wide" id="logout">Wyloguj</button>
    </div>`;

  const f = $("#sf");
  const read = () => ({
    id: state.user.id,
    name: f.name.value || null,
    sex: f.sex.value || null,
    birth_date: f.birth_date.value || null,
    height_cm: Number(f.height_cm.value) || null,
    activity_level: f.activity_level.value,
    goal: f.goal.value,
    rate_kg_week: Number(f.rate_kg_week.value),
    protein_g_kg: Number(f.protein_g_kg.value) || 2,
    fat_g_kg: Number(f.fat_g_kg.value) || 0.8,
    training: {
      place: f.t_place.value, experience: f.t_level.value,
      days_per_week: Number(f.t_days.value) || null, session_min: Number(f.t_min.value) || null,
      equipment: f.t_eq.value, injuries: f.t_inj.value, likes: f.t_likes.value, notes: f.t_notes.value,
    },
    food_prefs: {
      likes: f.f_likes.value, dislikes: f.f_dislikes.value, budget: f.f_budget.value,
      cooking: f.f_cooking.value, notes: f.f_notes.value,
    },
    coach_notes: f.coach_notes.value || null,
    updated_at: new Date().toISOString(),
  });
  const ov = p.target_override;
  const preview = () => {
    // podgląd zawsze pokazuje wynik wzoru dla wpisanych danych; aktywny cel od AI jest opisany niżej
    const t = targets(read(), Number(f.weight.value) || null);
    $("#tg").innerHTML = t
      ? `<div><span class="muted">BMR</span><b>${t.bmr}</b></div><div><span class="muted">TDEE</span><b>${t.tdee}</b></div>
         <div class="hl"><span class="muted">${ov?.kcal ? "Wzór (punkt wyjścia)" : "Cel dzienny (wzór)"}</span><b>${t.kcal} kcal</b></div>
         <div><span class="muted">Białko</span><b>${t.protein} g</b></div><div><span class="muted">Tłuszcz</span><b>${t.fat} g</b></div><div><span class="muted">Węgle</span><b>${t.carbs} g</b></div>
         ${ov?.kcal ? `<div class="ai-target"><span>✨ Aktywny cel od AI <span class="muted">(${new Date(ov.at).toLocaleDateString("pl-PL")}, przy wadze ${ov.weight} kg)</span></span>
           <b>${ov.kcal} kcal · B ${ov.protein} · T ${ov.fat} · W ${ov.carbs}</b>
           <button type="button" class="btn ghost small" id="ov-reset">Wróć do wzoru</button></div>` : ""}`
      : `<p class="muted">Uzupełnij płeć, datę urodzenia, wzrost i wagę — cel wyliczy się sam.</p>`;
    const reset = $("#ov-reset");
    if (reset) reset.onclick = async () => {
      await sb.from("profiles").update({ target_override: null }).eq("id", state.user.id);
      await loadProfile(); toast("Cel liczony znowu ze wzoru"); renderSettings();
    };
  };
  f.oninput = preview;
  preview();

  f.onsubmit = async (e) => {
    e.preventDefault();
    const btn = $("#sf > .btn.primary");
    const row = read();
    const { error } = await sb.from("profiles").upsert(row);
    if (error) return toast(error.message, "err");
    const w = Number(String(f.weight.value).replace(",", "."));
    if (w && w !== state.weight) {
      const { error: we } = await sb.from("weights").upsert({ user_id: state.user.id, day: localDay(), weight_kg: w }, { onConflict: "user_id,day" });
      if (we) return toast(we.message, "err");
    }
    await loadProfile();
    if (!targets(state.profile, state.weight)) { toast("Zapisano", "ok"); return; }
    // AI analizuje dane (trend wagi, jedzenie, treningi) i proponuje cel — jedno zapytanie
    btn.disabled = true; btn.textContent = "Zapisano ✓ — AI analizuje cel…";
    try {
      openTargetProposal(await callAI({ action: "targets", day: localDay() }));
    } catch (err) {
      toast(`Zapisano. Analiza AI nie wyszła: ${err.message}`, "warn");
    } finally {
      btn.disabled = false; btn.textContent = "Zapisz";
    }
  };
  $("#logout").onclick = () => sb.auth.signOut();

  const keySave = $("#key-save"), keyDel = $("#key-del");
  if (keySave) keySave.onclick = async () => {
    const key = $("#key-in").value.trim();
    if (!/^AIza[\w-]{20,}$/.test(key)) return toast("To nie wygląda na klucz Gemini (zaczyna się od AIza…)", "err");
    const { error } = await sb.from("user_secrets").upsert({ user_id: state.user.id, gemini_key: key, updated_at: new Date().toISOString() });
    if (error) return toast(error.message, "err");
    toast("Klucz zapisany — AI używa teraz twojej puli", "ok"); renderSettings();
  };
  if (keyDel) keyDel.onclick = async () => {
    if (!confirm("Usunąć własny klucz? AI wróci do wspólnej puli.")) return;
    await sb.from("user_secrets").delete().eq("user_id", state.user.id);
    toast("Klucz usunięty"); renderSettings();
  };
}

function openTargetProposal(r) {
  const f = r.formula;
  const row = (label, a, b, unit) => `<div class="row wrow"><span class="grow">${label}</span>
    <span class="muted">${a} ${unit}</span><span class="arrow">→</span><b>${b} ${unit}</b></div>`;
  const sheet = openSheet(`
    <div class="sheet-head"><h3>✨ Propozycja celu od AI</h3><button class="icon-btn" data-close aria-label="Zamknij">✕</button></div>
    <div class="card">
      <div class="row muted small"><span class="grow"></span><span>wzór</span><span class="arrow"></span><span>AI</span></div>
      ${row("Kalorie", f.kcal, r.kcal, "kcal")}${row("Białko", f.protein, r.protein, "g")}
      ${row("Tłuszcze", f.fat, r.fat, "g")}${row("Węglowodany", f.carbs, r.carbs, "g")}
    </div>
    <div class="note">${md(r.reasoning || "")}</div>
    <button class="btn primary wide" id="tp-use">✓ Używaj celu od AI</button>
    <button class="btn ghost wide" id="tp-formula">Zostaw wzór</button>`);
  const save = async (override) => {
    const { error } = await sb.from("profiles").update({ target_override: override }).eq("id", state.user.id);
    if (error) return toast(error.message, "err");
    await loadProfile(); closeSheet();
    toast(override ? "Cel od AI ustawiony" : "Zostaje cel ze wzoru", "ok");
    location.hash = "#today";
  };
  $("#tp-use", sheet).onclick = () => save({ kcal: r.kcal, protein: r.protein, fat: r.fat, carbs: r.carbs,
    reasoning: r.reasoning, at: new Date().toISOString(), weight: state.weight });
  $("#tp-formula", sheet).onclick = () => save(null);
}

// ═════════ PWA ═════════
if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});
boot();
