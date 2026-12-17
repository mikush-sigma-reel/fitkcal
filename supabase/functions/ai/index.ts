// FitKcal — funkcja serwerowa AI (Supabase Edge Function, Deno).
// Klucz do AI jest tylko tutaj (sekrety Supabase), nigdy w aplikacji na telefonie.
//
// Każda akcja z aplikacji = DOKŁADNIE JEDNO zapytanie do modelu:
//   { action: "food", day, text?, image?: { data: base64, mime } }  → rozpoznanie jedzenia (JSON)
//   { action: "chat", day, message }                                  → odpowiedź trenera
//
// Sekrety (Dashboard → Edge Functions → Secrets):
//   AI_PROVIDER     "gemini" (domyślnie) albo "claude"
//   AI_MODEL        np. "gemini-3.5-flash-lite" albo "claude-haiku-5-5"
//   AI_FALLBACK_MODEL modele zapasowe po przecinku (domyślnie "gemini-3.1-flash-lite" — osobna darmowa pula 500/dzień)
//   GEMINI_API_KEY  klucz z Google AI Studio (gdy provider = gemini)
//   ANTHROPIC_API_KEY klucz z console.anthropic.com (gdy provider = claude)
//   AI_DAILY_LIMIT  maks. zapytań AI na osobę dziennie przy WSPÓLNYM kluczu (domyślnie 150)
//
// Każdy użytkownik może w Profilu wpisać własny darmowy klucz Gemini (tabela user_secrets).
// Wtedy jego zapytania idą z jego puli Google, a wspólny klucz jest tylko zapasem.

import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const PROVIDER = (Deno.env.get("AI_PROVIDER") ?? "gemini").toLowerCase();
const MODEL = Deno.env.get("AI_MODEL") ?? (PROVIDER === "claude" ? "claude-haiku-5-5" : "gemini-3.5-flash-lite");
// Lista zapasowych modeli po przecinku; Google regularnie wycofuje stare modele, więc lista jest próbowana po kolei
const FALLBACK_MODELS = (Deno.env.get("AI_FALLBACK_MODEL") ?? (PROVIDER === "claude" ? "" : "gemini-3.1-flash-lite"))
  .split(",").map((m) => m.trim()).filter(Boolean);
const DAILY_LIMIT = Number(Deno.env.get("AI_DAILY_LIMIT") ?? "150");
// Mocniejszy model na pierwsze zapytania dnia. Darmowo ma tylko ~20/dzień na projekt,
// więc każda osoba dostaje swoją porcję (domyślnie 10), a potem przechodzi na modele "lite".
const PREMIUM_MODEL = Deno.env.get("AI_PREMIUM_MODEL") ?? (PROVIDER === "claude" ? "" : "gemini-3.8-flash");
const PREMIUM_PER_USER = Number(Deno.env.get("AI_PREMIUM_PER_USER") ?? "10");
const CHAT_HISTORY = 12;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// ───────── Wyliczenia (ta sama logika co js/calc.js w aplikacji) ─────────
const ACTIVITY: Record<string, number> = {
  sedentary: 1.2, light: 1.375, moderate: 1.55, active: 1.725, very_active: 1.9,
};

function ageFrom(birth: string | null): number | null {
  if (!birth) return null;
  const b = new Date(birth), n = new Date();
  let a = n.getFullYear() - b.getFullYear();
  if (n.getMonth() < b.getMonth() || (n.getMonth() === b.getMonth() && n.getDate() < b.getDate())) a--;
  return a;
}

function targets(p: any, weight: number | null, useOverride = true) {
  const age = ageFrom(p?.birth_date);
  if (!p?.sex || !p?.height_cm || !age || !weight) return null;
  const bmr = 10 * weight + 6.25 * Number(p.height_cm) - 5 * age + (p.sex === "m" ? 5 : -161);
  const tdee = bmr * (ACTIVITY[p.activity_level] ?? 1.375);
  const delta = (Number(p.rate_kg_week ?? 0.5) * 7700) / 7;
  let kcal = tdee;
  if (p.goal === "cut") kcal = Math.max(tdee - delta, p.sex === "m" ? 1500 : 1200);
  if (p.goal === "bulk") kcal = tdee + delta;
  const protein = Number(p.protein_g_kg ?? 2) * weight;
  const fat = Number(p.fat_g_kg ?? 0.8) * weight;
  const carbs = Math.max(0, (kcal - protein * 4 - fat * 9) / 4);
  const r = Math.round;
  const o = p.target_override;
  if (useOverride && o?.kcal) {
    return { age, bmr: r(bmr), tdee: r(tdee), kcal: r(o.kcal), protein: r(o.protein), fat: r(o.fat), carbs: r(o.carbs), ai: true };
  }
  return { age, bmr: r(bmr), tdee: r(tdee), kcal: r(kcal), protein: r(protein), fat: r(fat), carbs: r(carbs) };
}

// ───────── Kontekst użytkownika do prompta ─────────
async function loadContext(db: any, day: string) {
  const daysAgo = (n: number) => {
    const d = new Date(day);
    d.setDate(d.getDate() - n);
    return d.toISOString().slice(0, 10);
  };
  const sinceStr = daysAgo(6);

  const [profile, weights, todayFood, recentFood, exercises, sets, meals] = await Promise.all([
    db.from("profiles").select("*").maybeSingle(),
    db.from("weights").select("day, weight_kg").order("day", { ascending: false }).limit(8),
    db.from("food_entries").select("name, grams, kcal, protein, fat, carbs, meal").eq("day", day),
    db.from("food_entries").select("day, name, kcal, protein").gte("day", daysAgo(13)).lte("day", day),
    db.from("exercises").select("id, name, muscles, location").order("name").limit(80),
    db.from("exercise_sets").select("exercise_id, day, reps, kg").gte("day", daysAgo(60))
      .order("created_at", { ascending: false }).limit(600),
    db.from("saved_meals").select("name, items").order("name").limit(40),
  ]);
  const weekFood = { data: (recentFood.data ?? []).filter((e: any) => e.day >= sinceStr) };

  const p = profile.data ?? {};
  const w = weights.data ?? [];
  const current = w[0] ? Number(w[0].weight_kg) : null;
  const t = targets(p, current);

  const eaten = (todayFood.data ?? []).reduce(
    (s: any, e: any) => ({
      kcal: s.kcal + Number(e.kcal), protein: s.protein + Number(e.protein),
      fat: s.fat + Number(e.fat), carbs: s.carbs + Number(e.carbs),
    }),
    { kcal: 0, protein: 0, fat: 0, carbs: 0 },
  );

  const perDay: Record<string, { kcal: number; protein: number }> = {};
  for (const e of weekFood.data ?? []) {
    perDay[e.day] ??= { kcal: 0, protein: 0 };
    perDay[e.day].kcal += Number(e.kcal);
    perDay[e.day].protein += Number(e.protein);
  }

  const goalPl: Record<string, string> = { cut: "redukcja", maintain: "utrzymanie", bulk: "masa" };
  const r = Math.round;

  // Gotowy stan makro, żeby trener nie zgadywał, czego brakuje, a czego jest za dużo
  const macroStatus = t
    ? ([["kalorie", "kcal", t.kcal, eaten.kcal], ["białko", "g", t.protein, eaten.protein],
        ["tłuszcze", "g", t.fat, eaten.fat], ["węglowodany", "g", t.carbs, eaten.carbs]] as const)
      .map(([n, u, goal, got]) => {
        const left = goal - got;
        return left >= 0 ? `${n}: zostało ${r(left)} ${u} (${r((got / goal) * 100)}% celu)`
          : `${n}: PRZEKROCZONE o ${r(-left)} ${u}`;
      }).join("; ")
    : "nieznany";

  // Najczęściej jedzone produkty z 14 dni — trener proponuje rzeczy w stylu użytkownika
  const freq: Record<string, number> = {};
  for (const e of recentFood.data ?? []) freq[e.name] = (freq[e.name] ?? 0) + 1;
  const topFoods = Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 20)
    .map(([n, c]) => `${n} (${c}×)`).join(", ");

  const savedMeals = (meals.data ?? []).map((m: any) => {
    const items = (m.items ?? []) as any[];
    const tot = items.reduce((s, i) => s + Number(i.kcal || 0), 0);
    return `- "${m.name}" (${r(tot)} kcal): ` +
      items.map((i) => `${i.name} ${r(i.grams || 0)}g ${r(i.kcal || 0)}kcal B${i.protein} T${i.fat} W${i.carbs}`).join("; ");
  }).join("\n");

  // Biblioteka ćwiczeń z ostatnią sesją i rekordem — trener układa plany z tego, co użytkownik ma
  const setsBy: Record<string, any[]> = {};
  for (const s of sets.data ?? []) (setsBy[s.exercise_id] ??= []).push(s);
  const library = (exercises.data ?? []).map((e: any) => {
    const list = setsBy[e.id] ?? [];
    const lastDay = list[0]?.day;
    const last = list.filter((s) => s.day === lastDay).reverse().map((s) => `${Number(s.kg)}kg×${s.reps}`).join(", ");
    const best = list.reduce((b: any, s: any) => (!b || Number(s.kg) > Number(b.kg) ? s : b), null);
    const sessions = new Set(list.map((s) => s.day)).size;
    return `- [[ex:${e.id}]] ${e.name}${e.muscles ? ` (${e.muscles})` : ""}` +
      (lastDay ? ` | ostatnio ${lastDay}: ${last} | rekord ${Number(best.kg)}kg×${best.reps} | sesji w 60 dni: ${sessions}` : " | jeszcze nie robione");
  }).join("\n");
  const trainingDays = [...new Set((sets.data ?? []).map((s: any) => s.day))].slice(0, 10).join(", ");

  const fp = p.food_prefs ?? {};
  const lines = [
    `Dzisiejsza data: ${day}`,
    `Imię: ${p.name ?? "?"}, płeć: ${p.sex === "m" ? "mężczyzna" : p.sex === "f" ? "kobieta" : "?"}, ` +
      `wiek: ${t?.age ?? ageFrom(p.birth_date) ?? "?"}, wzrost: ${p.height_cm ?? "?"} cm, waga: ${current ?? "?"} kg`,
    `Cel: ${goalPl[p.goal] ?? "?"} (${p.rate_kg_week ?? "?"} kg/tydz.), aktywność: ${p.activity_level ?? "?"}`,
    `Historia wagi (najnowsze pierwsze): ${w.map((x: any) => `${x.day}: ${x.weight_kg}`).join(", ") || "brak"}`,
    t
      ? `Dzienny cel${t.ai ? " (zatwierdzony z analizy AI)" : " (wzór Mifflin-St Jeor)"}: ${t.kcal} kcal, B ${t.protein} g, T ${t.fat} g, W ${t.carbs} g (BMR ${t.bmr}, TDEE ${t.tdee})`
      : "Dzienny cel: nieznany — profil niekompletny (poproś o uzupełnienie w Ustawieniach).",
    `Zjedzone dziś: ${r(eaten.kcal)} kcal, B ${r(eaten.protein)} g, T ${r(eaten.fat)} g, W ${r(eaten.carbs)} g`,
    `STAN MAKRO NA DZIŚ: ${macroStatus}`,
    `Dzisiejsze wpisy: ${(todayFood.data ?? []).map((e: any) => `${e.name} ${e.grams ?? "?"}g ${r(e.kcal)}kcal`).join("; ") || "brak"}`,
    `Ostatnie 7 dni (kcal/białko): ${Object.entries(perDay).sort().map(([d, v]) => `${d}: ${r(v.kcal)}/${r(v.protein)}g`).join(", ") || "brak"}`,
    `Najczęściej jedzone (14 dni): ${topFoods || "brak danych"}`,
    `Zapisane dania użytkownika ("Moje dania"):\n${savedMeals || "brak"}`,
    `Preferencje jedzeniowe: lubi: ${fp.likes || "?"}; nie je: ${fp.dislikes || "?"}; budżet: ${fp.budget || "?"}; ` +
      `gotowanie: ${fp.cooking || "?"}; uwagi: ${fp.notes || "-"}`,
    `Co trener ma pamiętać: ${p.coach_notes || "-"}`,
    `Preferencje treningowe: ${JSON.stringify(p.training ?? {})}`,
    `Ostatnie dni treningowe: ${trainingDays || "brak"}`,
    `Biblioteka ćwiczeń użytkownika ("Moje ćwiczenia"):\n${library || "pusta — użytkownik jeszcze nie dodał ćwiczeń"}`,
  ];
  return { text: lines.join("\n"), profile: p, weight: current, formula: targets(p, current, false) };
}

// ───────── Prompty ─────────
const FOOD_SYSTEM = `Jesteś dietetykiem sportowym i ekspertem od szacowania wartości odżywczych jedzenia ze zdjęć i opisów.
Zadanie: rozpoznaj wszystkie produkty/potrawy i oszacuj gramaturę, kcal oraz makro (białko, tłuszcz, węglowodany w gramach).

Zasady:
- Informacje podane przez użytkownika w tekście (waga, ilość, opakowanie, marka, sposób przygotowania) mają ZAWSZE pierwszeństwo przed oceną wzrokową. Przykład: "pół paczki frytek 750 g" = 375 g frytek.
- Jeśli na zdjęciu widać etykietę z wartościami odżywczymi, odczytaj je i przelicz na podaną porcję.
- Uwzględniaj ukryte kalorie (tłuszcz do smażenia, sosy, masło) zgodnie z opisem; gdy nie wiadomo — przyjmij typowe domowe przygotowanie i wspomnij o tym w "note".
- Dla produktów mrożonych/surowych przyjmuj wartości dla stanu podanego przez użytkownika (np. frytki z piekarnika vs smażone).
- Jeśli użytkownik odwołuje się do swojego zapisanego dania (np. "tosty jak zwykle", "moja owsianka", nazwa z listy "Moje dania"), weź DOKŁADNIE jego składniki i wartości z listy, a potem nanieś tylko zmiany, o których mówi (np. "ale z podwójnym serem" → podwój ser). Nie zgaduj od nowa.
- Liczby zaokrąglaj: kcal do 1, makro do 0.1, gramy do 1.
- "note": maks. 2 krótkie zdania po polsku — co założyłeś i ewentualnie jedna rada w kontekście celu użytkownika.

Odpowiedz WYŁĄCZNIE poprawnym JSON (bez markdown) w formacie:
{"items":[{"name":"string","grams":number,"kcal":number,"protein":number,"fat":number,"carbs":number}],"confidence":"low|medium|high","note":"string"}
Jeśli na zdjęciu nie ma jedzenia, zwróć {"items":[],"confidence":"low","note":"<wyjaśnienie>"}.`;

const EXERCISE_SYSTEM = `Jesteś doświadczonym trenerem personalnym na siłowni. Na podstawie zdjęcia maszyny/sprzętu i/lub opisu użytkownika rozpoznaj ćwiczenie, które się na tym wykonuje.

Zasady:
- Opis użytkownika ma pierwszeństwo (np. "tu się siada i pcha nogami" → wypychanie nóg na suwnicy).
- Jeśli maszyna pozwala na kilka ćwiczeń, wybierz najbardziej typowe, a w "note" wspomnij krótko o alternatywie.
- "name": krótka, potoczna polska nazwa używana na siłowniach (np. "Wyciskanie na maszynie siedząc", "Ściąganie drążka wyciągu górnego").
- "muscles": główne partie, np. "klatka, przedni bark, triceps".
- "tips": 2-3 krótkie wskazówki techniczne, każda od nowej linii zaczynającej się od "- ".
- "kg_step": typowy skok obciążenia na tym sprzęcie (maszyny ze stosem płyt zwykle 5, sztanga 2.5, hantle 2).

Odpowiedz WYŁĄCZNIE poprawnym JSON (bez markdown):
{"name":"string","muscles":"string","tips":"string","kg_step":number,"confidence":"low|medium|high","note":"string"}
Jeśli na zdjęciu nie ma sprzętu treningowego i opis nie pozwala rozpoznać ćwiczenia, zwróć name "" i wyjaśnienie w "note".`;

const TARGETS_SYSTEM = `Jesteś dietetykiem sportowym. Ustal dzienny cel kalorii i makroskładników dla użytkownika, którego celem jest REKOMPOZYCJA: redukcja tłuszczu przy budowie mięśni i progresji siłowej.

Jak myśleć:
- Punkt wyjścia to wynik wzoru Mifflin-St Jeor (podany niżej). Wzór to tylko szacunek — skoryguj go realnymi danymi.
- Najważniejsza korekta: porównaj FAKTYCZNY trend wagi (historia wagi) ze średnim spożyciem z ostatnich dni. Jeśli waga spada szybciej niż ~1% masy ciała na tydzień — podnieś kalorie (ryzyko utraty mięśni). Jeśli mimo deficytu waga stoi 2+ tygodnie — obniż lekko. Gdy danych jest mało (mniej niż ~10 dni lub 3 pomiarów), trzymaj się blisko wzoru i to powiedz.
- Uwzględnij liczbę treningów w tygodniu, aktywność, tempo z profilu i "Co trener ma pamiętać".
- Białko przy rekompozycji: ok. 1.8–2.4 g/kg masy ciała. Tłuszcz: min. ok. 0.7 g/kg. Reszta z węglowodanów (paliwo na trening).
- Deficyt umiarkowany (zwykle 300–500 kcal poniżej TDEE) — za duży deficyt hamuje progres siłowy.

Odpowiedz WYŁĄCZNIE poprawnym JSON (bez markdown):
{"kcal":number,"protein":number,"fat":number,"carbs":number,"reasoning":"3-5 krótkich zdań po polsku: co zmieniłeś względem wzoru i dlaczego, z konkretnymi liczbami"}`;

const COACH_SYSTEM = `Jesteś osobistym trenerem i dietetykiem sportowym użytkownika aplikacji FitKcal. Mówisz po polsku, na "ty", konkretnie i życzliwie, bez lania wody.
Znasz jego aktualne dane (poniżej, odświeżane przy każdej wiadomości) — korzystaj z nich, nie pytaj o rzeczy, które już tu są.

Cel użytkownika (pamiętaj zawsze): REKOMPOZYCJA — redukcja tkanki tłuszczowej przy jednoczesnej budowie mięśni i progresji siłowej. Dlatego: deficyt kaloryczny, wysokie białko, trening siłowy z progresją ciężarów. Uwzględniaj też "Co trener ma pamiętać".

Jedzenie:
- Zanim coś doradzisz, sprawdź "STAN MAKRO NA DZIŚ". Mów o tym makro, które realnie wymaga uwagi: jeśli białko jest już dobite — nie każ go dobijać; jeśli węglowodany lub tłuszcze są przekroczone — zaproponuj posiłek, który ich prawie nie ma. Podawaj konkretne liczby.
- Proponuj jedzenie podobne do tego, co użytkownik naprawdę je ("Zapisane dania", "Najczęściej jedzone") i lubi. Najlepiej modyfikacje jego zwykłych dań (np. inna ilość, zamiana jednego składnika). Nie wymyślaj wyszukanych, "fit" przepisów, których on nie je.
- Budżet jest mały, a dużo jedzenia ma z domu — proponuj tanie rzeczy z polskich marketów (Biedronka, Lidl), proste do zrobienia.
- Nowe, nieznane mu potrawy proponuj RZADKO (najwyżej jedną, jako opcję), chyba że sam poprosi o coś nowego.

Treningi:
- Plany dopasowane do liczby dni w tygodniu, czasu sesji, doświadczenia i kontuzji z preferencji. Progresja na podstawie "ostatnio" i "rekord" z biblioteki (np. +2,5 kg albo +1-2 powtórzenia, gdy poprzednio wszystkie serie weszły).
- Układaj plany WYŁĄCZNIE z "Biblioteki ćwiczeń", w sensownej kolejności (najpierw ciężkie wielostawowe, potem izolacje). Nowe ćwiczenie spoza biblioteki proponuj rzadko — najwyżej jedno, i tylko gdy pasuje do celu albo użytkownik prosi.
- KAFELKI: gdy wspominasz ćwiczenie z biblioteki, wstaw jego znacznik dokładnie tak jak na liście, np. [[ex:12]] — aplikacja pokaże w tym miejscu kafelek ze zdjęciem maszyny i jej nazwą (nie powtarzaj nazwy obok znacznika). Dla ćwiczenia spoza biblioteki użyj [[new:Polska nazwa ćwiczenia]] — aplikacja pokaże link do tutorialu wideo.
- Format pozycji planu: "- [[ex:12]] 3×8-10, przerwa 2 min — krótka wskazówka".
- Gdy podajesz KOMPLETNY plan treningu (na dziś albo na dany dzień tygodnia), na samym końcu odpowiedzi dodaj blok do zapisania, w tym formacie (osobny blok na każdy dzień, bez komentarzy w środku):
\`\`\`plan
{"name":"Nazwa, np. Pon — Push","items":[{"ex":12,"sets":3,"reps":"8-10","rest":"2 min","note":"krótko"},{"new":"Nazwa nowego ćwiczenia","sets":3,"reps":"12-15","rest":"60 s","note":""}]}
\`\`\`
- Gdy biblioteka jest pusta, powiedz, że najpierw trzeba dodać ćwiczenia w zakładce Treningi (zdjęcie maszyny → AI rozpozna), i możesz dać ogólne wskazówki.
- Gdy profil jest niekompletny, poproś o uzupełnienie Profilu.

Bezpieczeństwo: nie schodź poniżej rozsądnego minimum kalorycznego, nie promuj skrajnych diet ani odwodnienia. Przy bólu, urazie, chorobach lub lekach odsyłaj do lekarza/fizjoterapeuty. Nie stawiaj diagnoz.
Formatowanie: krótkie akapity, listy z "- ", pogrubienia **tak**. Zwykle do 200 słów, chyba że użytkownik prosi o pełny plan.`;

// ───────── Wywołania modeli (jedno zapytanie + ponowienie tylko przy limicie/przeciążeniu) ─────────
type Part = { text: string } | { image: { data: string; mime: string } };
type Turn = { role: "user" | "assistant"; parts: Part[] };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Myślenie modelu ograniczamy do minimum — przy liczeniu kalorii i czacie szybkość jest ważniejsza
function geminiConfig(model: string, wantJson: boolean) {
  const cfg: Record<string, unknown> = wantJson ? { responseMimeType: "application/json" } : {};
  if (model.startsWith("gemini-3")) {
    cfg.thinkingConfig = { thinkingLevel: "low" }; // Gemini 3: Google zaleca domyślną temperaturę
  } else {
    cfg.temperature = wantJson ? 0.2 : 0.7;
    if (model.includes("flash")) cfg.thinkingConfig = { thinkingBudget: 0 };
  }
  return cfg;
}

async function withRetry(call: () => Promise<Response>, maxRetries = 2): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await call();
    if (![429, 500, 503, 529].includes(res.status) || attempt >= maxRetries) return res;
    // Gemini podaje sugerowany czas w RetryInfo, Claude w nagłówku retry-after
    let wait = 2000 * (attempt + 1);
    const ra = Number(res.headers.get("retry-after"));
    if (ra) wait = ra * 1000;
    try {
      const body = await res.clone().json();
      const info = body?.error?.details?.find((d: any) => d.retryDelay);
      if (info) wait = parseFloat(info.retryDelay) * 1000;
    } catch { /* ignore */ }
    if (wait > 10000) return res; // nie trzymamy telefonu dłużej — zgłaszamy limit
    await sleep(wait);
  }
}

type Key = { key: string; own: boolean };

async function callModel(system: string, turns: Turn[], wantJson: boolean, keys: Key[], premium = false): Promise<string> {
  if (PROVIDER === "claude") {
    const key = Deno.env.get("ANTHROPIC_API_KEY");
    if (!key) throw new HttpError(500, "Brak sekretu ANTHROPIC_API_KEY");
    const res = await withRetry(() =>
      fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({
          model: MODEL,
          max_tokens: 1500,
          system,
          messages: turns.map((t) => ({
            role: t.role,
            content: t.parts.map((p) =>
              "text" in p
                ? { type: "text", text: p.text }
                : { type: "image", source: { type: "base64", media_type: p.image.mime, data: p.image.data } }
            ),
          })),
        }),
      })
    );
    if (!res.ok) throw await modelError(res);
    const out = await res.json();
    return (out.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
  }

  if (!keys.length) throw new HttpError(500, "Brak klucza AI — wpisz własny klucz w Profilu albo ustaw sekret GEMINI_API_KEY.");
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: turns.map((t) => ({
      role: t.role === "assistant" ? "model" : "user",
      parts: t.parts.map((p) =>
        "text" in p ? { text: p.text } : { inline_data: { mime_type: p.image.mime, data: p.image.data } }
      ),
    })),
  };
  // Kolejność: własny klucz → wspólny klucz; w każdym kluczu kolejne modele.
  // Kolejny model przejmuje zapytanie, gdy poprzedni jest przeciążony (5xx), wycofany (404)
  // albo skończył mu się limit (429 — każdy model ma w Google osobną darmową pulę).
  const models = [...new Set([...(premium && PREMIUM_MODEL ? [PREMIUM_MODEL] : []), MODEL, ...FALLBACK_MODELS])];
  let res: Response | null = null;
  keyLoop: for (const { key, own } of keys) {
    for (const model of models) {
      const send = (cfg: Record<string, unknown>) =>
        withRetry(() =>
          fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
            method: "POST",
            headers: { "x-goog-api-key": key, "content-type": "application/json" },
            body: JSON.stringify({ ...body, generationConfig: cfg }),
          }), model === PREMIUM_MODEL ? 0 : 1 // mocny model: bez czekania, od razu spadamy na lite
        );
      const cfg = geminiConfig(model, wantJson);
      res = await send(cfg);
      // Nie każdy model obsługuje ustawienia "myślenia" — wtedy ponawiamy bez nich
      if (res.status === 400 && cfg.thinkingConfig && /thinking/i.test(await res.clone().text())) {
        delete cfg.thinkingConfig;
        res = await send(cfg);
      }
      if (res.ok) break keyLoop;
      // Zły / zablokowany własny klucz — od razu przechodzimy na wspólny
      if (own && [400, 401, 403].includes(res.status) && /api[_ ]?key|permission|denied/i.test(await res.clone().text())) {
        console.error("Własny klucz odrzucony, używam wspólnego");
        continue keyLoop;
      }
      // Mocny model może zawieść z dowolnego powodu — wtedy po prostu bierzemy kolejny
      if (model !== PREMIUM_MODEL && ![404, 429, 500, 503, 504].includes(res.status)) break keyLoop;
      console.error(`Model ${model} (${own ? "własny" : "wspólny"} klucz) niedostępny (${res.status}), próbuję dalej`);
    }
  }
  if (!res!.ok) throw await modelError(res!);
  const out = await res!.json();
  const text = out.candidates?.[0]?.content?.parts?.map((p: any) => p.text ?? "").join("") ?? "";
  if (!text) throw new HttpError(502, "Model nie zwrócił odpowiedzi (możliwa blokada treści).");
  return text;
}

async function modelError(res: Response) {
  const body = await res.text();
  console.error("AI error", res.status, body.slice(0, 500));
  if (res.status === 429) {
    // Google resetuje dzienną darmową pulę o północy czasu pacyficznego = ok. 9:00 w Polsce
    if (/PerDay/i.test(body)) return new HttpError(429, "Dzienny darmowy limit AI od Google się skończył — wróci jutro ok. 9:00. Własny klucz w Profilu daje osobną pulę.");
    return new HttpError(429, "Za dużo zapytań naraz — odczekaj minutę i spróbuj ponownie.");
  }
  if ([500, 503, 504].includes(res.status)) return new HttpError(503, `AI jest teraz przeciążone (${res.status}) — spróbuj za chwilę.`);
  let detail = "";
  try { detail = JSON.parse(body)?.error?.message ?? ""; } catch { /* ignore */ }
  return new HttpError(502, `Błąd AI (${res.status})${detail ? `: ${detail.slice(0, 160)}` : "."}`);
}

function parseJson(text: string) {
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new HttpError(502, "AI zwróciło niepoprawny format.");
  return JSON.parse(text.slice(start, end + 1));
}

const num = (v: unknown, d = 1) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 10 ** d) / 10 ** d : 0;
};

// ───────── Handler ─────────
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const auth = req.headers.get("Authorization");
    if (!auth) throw new HttpError(401, "Brak logowania");

    const url = Deno.env.get("SUPABASE_URL")!;
    const db = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: auth } } });
    const { data: { user } } = await db.auth.getUser(auth.replace("Bearer ", ""));
    if (!user) throw new HttpError(401, "Sesja wygasła — zaloguj się ponownie");

    const body = await req.json();
    const day = /^\d{4}-\d{2}-\d{2}$/.test(body.day ?? "") ? body.day : new Date().toISOString().slice(0, 10);

    const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    // Własny klucz użytkownika (opcjonalny) — tabela może jeszcze nie istnieć, wtedy po prostu go brak
    const { data: secret } = await admin.from("user_secrets").select("gemini_key").eq("user_id", user.id).maybeSingle();
    const ownKey = String(secret?.gemini_key ?? "").trim();
    const sharedKey = Deno.env.get("GEMINI_API_KEY") ?? "";
    const keys: Key[] = [];
    if (ownKey) keys.push({ key: ownKey, own: true });
    if (sharedKey && sharedKey !== ownKey) keys.push({ key: sharedKey, own: false });


    const { data: used, error: usageErr } = await admin.rpc("bump_ai_usage", { p_user: user.id });
    if (usageErr) throw new HttpError(500, "Licznik AI: " + usageErr.message);
    // Limit chroni WSPÓLNĄ pulę, żeby jedna osoba nie zjadła jej drugiej; z własnym kluczem go nie ma
    const limit = ownKey ? null : DAILY_LIMIT;
    const premium = used <= PREMIUM_PER_USER;
    const ask = (system: string, turns: Turn[], wantJson: boolean) => callModel(system, turns, wantJson, keys, premium);
    if (limit && used > limit) {
      throw new HttpError(429, `Twój dzienny limit na wspólnym kluczu (${limit}) wykorzystany. Dodaj własny darmowy klucz w Profilu — wtedy limitu nie ma.`);
    }

    const ctx = await loadContext(db, day);
    const context = ctx.text;

    if (body.action === "targets") {
      const f = ctx.formula;
      if (!f || !ctx.weight) throw new HttpError(400, "Uzupełnij płeć, datę urodzenia, wzrost i wagę.");
      const prompt = `Wynik wzoru (punkt wyjścia): ${f.kcal} kcal, B ${f.protein} g, T ${f.fat} g, W ${f.carbs} g (BMR ${f.bmr}, TDEE ${f.tdee}).
Przeanalizuj dane i podaj docelowy dzienny cel.`;
      const out = parseJson(await ask(`${TARGETS_SYSTEM}\n\n--- Dane użytkownika ---\n${context}`,
        [{ role: "user", parts: [{ text: prompt }] }], true));
      // Twarde granice bezpieczeństwa — model nie może zaproponować nic skrajnego
      const w = ctx.weight, minKcal = ctx.profile.sex === "f" ? 1200 : 1500;
      const clamp = (v: unknown, lo: number, hi: number) => Math.round(Math.min(hi, Math.max(lo, Number(v) || 0)));
      const kcal = clamp(out.kcal, minKcal, f.tdee + 600);
      const protein = clamp(out.protein, 1.4 * w, 2.6 * w);
      const fat = clamp(out.fat, 0.6 * w, 1.3 * w);
      const carbs = Math.max(0, Math.round((kcal - protein * 4 - fat * 9) / 4));
      return json({
        kcal, protein, fat, carbs, formula: f,
        reasoning: String(out.reasoning ?? "").slice(0, 1500),
        used, limit,
      });
    }

    if (body.action === "food") {
      const text = String(body.text ?? "").slice(0, 2000).trim();
      if (!text && !body.image?.data) throw new HttpError(400, "Dodaj zdjęcie albo opis.");
      const parts: Part[] = [];
      if (body.image?.data) {
        if (body.image.data.length > 6_000_000) throw new HttpError(413, "Zdjęcie za duże.");
        parts.push({ image: { data: body.image.data, mime: body.image.mime ?? "image/jpeg" } });
      }
      parts.push({ text: `Opis od użytkownika: ${text || "(brak — oceń tylko ze zdjęcia)"}` });

      const raw = await ask(`${FOOD_SYSTEM}\n\n--- Dane użytkownika ---\n${context}`, [{ role: "user", parts }], true);
      const out = parseJson(raw);
      const items = (Array.isArray(out.items) ? out.items : []).slice(0, 20).map((i: any) => ({
        name: String(i.name ?? "Produkt").slice(0, 120),
        grams: num(i.grams, 0), kcal: num(i.kcal, 0),
        protein: num(i.protein), fat: num(i.fat), carbs: num(i.carbs),
      }));
      return json({ items, confidence: out.confidence ?? "medium", note: String(out.note ?? ""), used, limit });
    }

    if (body.action === "exercise") {
      const text = String(body.text ?? "").slice(0, 1000).trim();
      if (!text && !body.image?.data) throw new HttpError(400, "Dodaj zdjęcie maszyny albo opis.");
      const parts: Part[] = [];
      if (body.image?.data) {
        if (body.image.data.length > 6_000_000) throw new HttpError(413, "Zdjęcie za duże.");
        parts.push({ image: { data: body.image.data, mime: body.image.mime ?? "image/jpeg" } });
      }
      parts.push({ text: `Opis od użytkownika: ${text || "(brak — oceń tylko ze zdjęcia)"}` });
      // kontekst profilu nie jest tu potrzebny — krótszy prompt = szybciej i taniej
      const out = parseJson(await ask(EXERCISE_SYSTEM, [{ role: "user", parts }], true));
      return json({
        name: String(out.name ?? "").slice(0, 120),
        muscles: String(out.muscles ?? "").slice(0, 200),
        tips: String(out.tips ?? "").slice(0, 800),
        kg_step: [1, 1.25, 2, 2.5, 5, 10].includes(Number(out.kg_step)) ? Number(out.kg_step) : 2.5,
        confidence: out.confidence ?? "medium",
        note: String(out.note ?? ""),
        used, limit,
      });
    }

    if (body.action === "chat") {
      const message = String(body.message ?? "").slice(0, 4000).trim();
      if (!message) throw new HttpError(400, "Pusta wiadomość.");

      const { data: hist } = await db.from("chat_messages").select("role, content")
        .order("created_at", { ascending: false }).limit(CHAT_HISTORY);
      // Historia musi zaczynać się od "user" i naprzemiennie zmieniać role
      const turns: Turn[] = [];
      for (const m of (hist ?? []).reverse()) {
        if (!turns.length && m.role !== "user") continue;
        const last = turns[turns.length - 1];
        if (last?.role === m.role) (last.parts[0] as { text: string }).text += "\n\n" + m.content;
        else turns.push({ role: m.role, parts: [{ text: m.content }] });
      }
      if (turns[turns.length - 1]?.role === "user") turns.pop();
      turns.push({ role: "user", parts: [{ text: message }] });

      const reply = (await ask(`${COACH_SYSTEM}\n\n--- Dane użytkownika ---\n${context}`, turns, false)).trim();
      await db.from("chat_messages").insert([
        { role: "user", content: message },
        { role: "assistant", content: reply },
      ]);
      return json({ reply, used, limit });
    }

    throw new HttpError(400, "Nieznana akcja");
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (!(e instanceof HttpError)) console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, status);
  }
});
