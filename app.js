/* ============================================================================
   GS Operational System — front-end application
   Feature 1: Payment Requests (create, track status, admin approval)
   ============================================================================ */

(function () {
  "use strict";

  const cfg = window.GS_CONFIG || {};
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  // ---- Guard: config not filled in yet -------------------------------------
  const configOk =
    cfg.SUPABASE_URL &&
    cfg.SUPABASE_ANON_KEY &&
    !cfg.SUPABASE_URL.includes("PASTE_") &&
    !cfg.SUPABASE_ANON_KEY.includes("PASTE_");

  if (!configOk) {
    document.body.innerHTML =
      '<div class="card config-warn"><h2>⚙️ Almost there</h2>' +
      "<p>Open <code>config.js</code> and paste your Supabase <code>Project URL</code> " +
      "and <code>anon public</code> key (Supabase Dashboard → Project Settings → API), " +
      "then reload this page.</p></div>";
    return;
  }

  // ---- Read an auth redirect before the client consumes it ----------------
  // A password-reset email link lands here with "type=recovery" in the URL.
  // The Supabase client takes the tokens and clears the address bar as it
  // starts, so note what kind of visit this is first: a reset link must lead
  // to "choose a new password", never straight into the app.
  const authParams = new URLSearchParams(
    (location.hash || "").replace(/^#/, "") + "&" + (location.search || "").replace(/^\?/, "")
  );
  const RECOVERY_FLAG = "gs-recovering";
  const arrivedForRecovery = authParams.get("type") === "recovery";
  const authLinkError = authParams.get("error_description") || authParams.get("error_code") || "";
  try { if (arrivedForRecovery) sessionStorage.setItem(RECOVERY_FLAG, "1"); } catch (_e) { /* private mode */ }
  const recoveryPending = () => {
    try { return arrivedForRecovery || sessionStorage.getItem(RECOVERY_FLAG) === "1"; } catch (_e) { return arrivedForRecovery; }
  };
  const endRecovery = () => { try { sessionStorage.removeItem(RECOVERY_FLAG); } catch (_e) { /* ignore */ } };

  const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);

  // ---- App state -----------------------------------------------------------
  const state = {
    user: null,        // supabase auth user
    profile: null,     // { id, full_name, role, ... }
    // signed in by a reset link, new password not chosen yet (survives a reload)
    recovering: recoveryPending(),
    adminFilter: "pending",
    adminSort: {},            // per module: { key, dir }
    adminSearch: "",
    adminWho: "",             // requester id
    adminFrom: "",
    adminTo: "",
    adminPaidFrom: "",        // pay-date range
    adminPaidTo: "",
    adminModule: "payment", // "payment" | "trip" | "petty"
    users: null,            // cached user_directory rows
    recvFilter: "assigned", // "assigned" | "mine" | "all"
    recvSearch: "",
    movFilter: "assigned",
    trackModule: "receiving", // admin tracking: "receiving" | "movement"
    trackFilter: "all",
    trackSearch: "",
    purchAll: null,           // cached purchasing book rows
    batchRows: null,          // batch upload: one row per file
    batchDefault: "supplier",
    purchSearch: "",
    purchFilter: "all",
    purchSort: { key: "date", dir: "desc" },
    coderFrom: "",
    expAll: null,             // cached expense tracker rows { items, nameMap }
    expSearch: "", expType: "", expState: "all", expWho: "", expFrom: "", expTo: "",
    expPaidFrom: "", expPaidTo: "",   // pay-date range
    expSort: { key: "date", dir: "desc" },
    master: null,             // product master { items, loadedAt } for the Name Finder
    namesInput: "",
    namesResults: null,
    namesOnlyNew: false,
    coderTo: "",
    coderPaidOnly: false,
    purchSupplier: "",
    purchCurrency: "",
    purchFrom: "",
    purchTo: "",
    purchPaidFrom: "",        // pay-date range
    purchPaidTo: "",
  };

  const LOCATIONS = ["Manhattan", "Sedayu", "Premiere"];

  // ---- feature access -------------------------------------------------------
  const FEATURES = [
    ["payment", "💳 Payment requests"],
    ["trip", "🚗 Trip reimbursement"],
    ["petty", "🧾 Petty cash"],
    ["siteops", "📥 Site operations"],
    ["approval", "🛡️ Admin approvals"],
    ["disburse", "💸 Disburse"],
    ["tracking", "📦 Site ops tracking"],
    ["purchasing", "📚 Purchasing book"],
    ["coder", "🧮 Petty cash coder"],
    ["expenses", "📒 Expense tracker"],
    ["names", "🔎 Name finder"],
  ];
  const EMPLOYEE_DEFAULT = ["payment", "trip", "petty", "siteops"];
  const ADMIN_FEATURES = ["approval", "disburse", "tracking", "purchasing", "coder", "expenses", "names"];

  // mirrors public.has_perm() in the database
  function permsOf(profile) {
    if (!profile) return [];
    if (Array.isArray(profile.permissions)) return profile.permissions;
    return profile.role === "admin" ? FEATURES.map((f) => f[0]) : EMPLOYEE_DEFAULT;
  }
  const can = (feature) => permsOf(state.profile).includes(feature);
  const canAny = (list) => list.some((f) => can(f));

  // Apply cosmetic config
  if (cfg.APP_NAME) {
    $("#brand-title").textContent = cfg.APP_NAME;
    $("#side-title").textContent = cfg.COMPANY_NAME || cfg.APP_NAME;
    document.title = cfg.APP_NAME;
  }

  // ---- Helpers -------------------------------------------------------------
  const el = (html) => {
    const t = document.createElement("template");
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
  };
  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
    );
  const money = (amount, currency) => {
    const n = Number(amount || 0);
    try {
      return new Intl.NumberFormat("en-US", {
        style: "currency", currency: currency || "IDR", minimumFractionDigits: 0,
      }).format(n);
    } catch {
      return (currency || "") + " " + n.toLocaleString();
    }
  };
  const fmtDate = (d) =>
    d ? new Date(d).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "—";
  const fmtDateTime = (d) =>
    d ? new Date(d).toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";

  // The day an item was paid, as YYYY-MM-DD, read in local time — the same day
  // fmtDate(paid_at) shows in the tables. "" when it has not been paid.
  function paidDayOf(r) {
    if (!r || !r.paid_at) return "";
    const d = new Date(r.paid_at);
    if (isNaN(d)) return "";
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  // True when a pay day falls inside a Paid from / to range. An item that has
  // not been paid never matches a pay-date range.
  function inPaidRange(day, from, to) {
    if (!from && !to) return true;
    if (!day) return false;
    return !(from && day < from) && !(to && day > to);
  }

  // The "period" line of a printed report: the item-date range, the pay-date
  // range, or both. With only the item-date range it reads as it always did.
  function reportPeriod(from, to, paidFrom, paidTo, ownLabel) {
    const span = (a, b) => `${a ? fmtDate(a) : "start"} – ${b ? fmtDate(b) : "today"}`;
    const own = from || to, paid = paidFrom || paidTo;
    if (!paid) return own ? span(from, to) : "all dates";
    return (own ? `${ownLabel} ${span(from, to)} · ` : "") + `Paid ${span(paidFrom, paidTo)}`;
  }

  // Turn database errors into something the person can act on.
  // A row-level-security rejection means "you lack the feature", not a bug.
  function friendlyError(err) {
    const m = String(err?.message || err || "");
    if (/row-level security|violates row-level/i.test(m)) {
      return "You don't have access to this feature yet. Ask an administrator to enable it for you in Users & Access.";
    }
    if (/column .* does not exist|could not find the table|schema cache|relation .* does not exist/i.test(m)) {
      return "This feature needs a database update that hasn't been run yet in Supabase. " + m;
    }
    if (/JWT|not authenticated|invalid token/i.test(m)) {
      return "Your session expired — please log out and back in.";
    }
    // a truncated or malformed reply from the document reader
    if (/JSON|Unexpected token|Expected .,.|position \d+/i.test(m)) {
      return "The document couldn't be read completely — nothing was imported. " +
             "It may be too long; try splitting the PDF, or enter the lines manually.";
    }
    return m || "Something went wrong.";
  }

  let toastTimer;
  function toast(msg, kind = "ok") {
    const t = $("#toast");
    t.textContent = msg;
    t.className = "toast " + kind;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add("hidden"), 3200);
  }

  function openModal(html) {
    $("#modal-card").innerHTML = "";
    $("#modal-card").append(typeof html === "string" ? el(html) : html);
    $("#modal").classList.remove("hidden");
  }
  function closeModal() {
    $("#modal").classList.add("hidden");
    $("#modal-card").innerHTML = "";
  }
  $("#modal").addEventListener("click", (e) => {
    if (e.target.hasAttribute("data-close")) closeModal();
  });

  // ==========================================================================
  //  AUTH
  // ==========================================================================
  function setAuthMsg(text, kind = "") {
    const m = $("#auth-msg");
    m.textContent = text || "";
    m.className = "msg " + kind;
  }

  // which panel the auth card shows: login | register | forgot | reset
  function showAuthPanel(name) {
    const tabbed = name === "login" || name === "register";
    $(".tabs").classList.toggle("hidden", !tabbed);
    $$(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
    $("#login-form").classList.toggle("hidden", name !== "login");
    $("#register-form").classList.toggle("hidden", name !== "register");
    $("#forgot-form").classList.toggle("hidden", name !== "forgot");
    $("#reset-form").classList.toggle("hidden", name !== "reset");
    setAuthMsg("");
  }

  $$(".tab").forEach((tab) => tab.addEventListener("click", () => showAuthPanel(tab.dataset.tab)));

  // ---- forgotten password ----------------------------------------------------
  $("#forgot-link").addEventListener("click", () => {
    const typed = $("#login-form").email.value.trim();
    showAuthPanel("forgot");
    if (typed) $("#forgot-form").email.value = typed;
    $("#forgot-form").email.focus();
  });
  $$(".back-to-login").forEach((b) => b.addEventListener("click", () => showAuthPanel("login")));

  // The link in the email brings people back to this same page. Supabase only
  // honours it if the address is listed under Authentication → URL Configuration.
  const appUrl = () => location.origin + location.pathname;

  async function sendResetLink(email) {
    const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: appUrl() });
    if (!error) return null;
    if (/rate limit|too many|security purposes/i.test(error.message)) {
      return "Too many reset emails have been sent recently. Wait a few minutes and try again.";
    }
    return error.message;
  }

  $("#forgot-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target;
    const btn = f.querySelector("button[type=submit]");
    const email = f.email.value.trim();
    btn.disabled = true;
    setAuthMsg("Sending…");
    const problem = await sendResetLink(email);
    btn.disabled = false;
    if (problem) { setAuthMsg(problem, "error"); return; }
    // the same answer whether or not the address has an account, so this form
    // can't be used to find out who has one
    setAuthMsg(
      `If ${email} has an account, a reset link is on its way. Check the inbox and spam folder — the link works once and expires after an hour.`,
      "ok"
    );
  });

  $("#reset-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target;
    const btn = f.querySelector("button[type=submit]");
    if (f.password.value.length < 6) { setAuthMsg("Use at least 6 characters.", "error"); return; }
    if (f.password.value !== f.confirm.value) { setAuthMsg("The two passwords don't match.", "error"); return; }
    btn.disabled = true;
    setAuthMsg("Saving…");
    const { error } = await sb.auth.updateUser({ password: f.password.value });
    btn.disabled = false;
    if (error) {
      if (/session|jwt|expired|not authenticated/i.test(error.message)) {
        state.recovering = false;
        endRecovery();
        showAuthPanel("forgot");
        setAuthMsg("This reset link has expired — request a new one below.", "error");
      } else if (/different from the old/i.test(error.message)) {
        setAuthMsg("That is your current password — choose a different one.", "error");
      } else {
        setAuthMsg(error.message, "error");
      }
      return;
    }
    state.recovering = false;
    endRecovery();
    f.reset();
    history.replaceState(null, "", location.pathname + "#dashboard");
    const { data } = await sb.auth.getSession();
    await handleSession(data.session);
    toast("Password changed — you're logged in ✔");
  });

  $("#reset-cancel").addEventListener("click", async () => {
    state.recovering = false;
    endRecovery();
    await sb.auth.signOut();
    showAuthPanel("login");
  });

  $("#login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("#login-form button[type=submit]");
    const f = e.target;
    btn.disabled = true;
    setAuthMsg("Logging in…");
    const { error } = await sb.auth.signInWithPassword({
      email: f.email.value.trim(),
      password: f.password.value,
    });
    btn.disabled = false;
    if (error) setAuthMsg(error.message, "error");
    else setAuthMsg("");
  });

  $("#register-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("#register-form button[type=submit]");
    const f = e.target;
    btn.disabled = true;
    setAuthMsg("Creating account…");
    const { data, error } = await sb.auth.signUp({
      email: f.email.value.trim(),
      password: f.password.value,
      options: { data: { full_name: f.full_name.value.trim() } },
    });
    btn.disabled = false;
    if (error) {
      setAuthMsg(error.message, "error");
    } else if (data.session) {
      setAuthMsg(""); // auto logged in
    } else {
      setAuthMsg("Account created. Please check your email to confirm, then log in.", "ok");
    }
  });

  $("#logout-btn").addEventListener("click", async () => {
    await sb.auth.signOut();
  });

  // React to auth changes
  sb.auth.onAuthStateChange((event, session) => {
    if (event === "PASSWORD_RECOVERY") {
      state.recovering = true;
      try { sessionStorage.setItem(RECOVERY_FLAG, "1"); } catch (_e) { /* private mode */ }
    }
    // Supabase re-issues the session whenever the tab regains focus (and every
    // hour). That is the same person still signed in, not a login — rebuilding
    // the screen for it wiped whatever was being typed every time someone
    // switched apps. Keep the fresh token; only act on a real change of user.
    const sameUser = session && state.user && session.user && session.user.id === state.user.id;
    if (sameUser && !state.recovering) { state.user = session.user; return; }
    handleSession(session);
  });

  async function handleSession(session) {
    // Signed in by a reset link. The link proves the person owns the inbox, but
    // they still don't know a password — hold them on "choose a new password"
    // until one is saved, rather than dropping them into the app.
    if (state.recovering) {
      if (session && session.user) {
        state.user = session.user;
        showAuth();
        showAuthPanel("reset");
        $("#reset-for").textContent = `For ${session.user.email}. You'll be logged in once it's saved.`;
      } else {
        // the link was invalid, expired or already used — nothing signed in
        state.recovering = false;
        endRecovery();
        state.user = null;
        showAuth();
        showAuthPanel("forgot");
        setAuthMsg("That reset link has expired or was already used — request a new one below.", "error");
      }
      return;
    }
    if (session && session.user) {
      state.user = session.user;
      await loadProfile();
      showApp();
    } else {
      state.user = null;
      state.profile = null;
      showAuth();
    }
  }

  async function loadProfile() {
    // Try to read the profile; the trigger creates it on signup.
    let { data, error } = await sb
      .from("profiles")
      .select("*")
      .eq("id", state.user.id)
      .maybeSingle();

    if (!data && !error) {
      // Fallback: create it if the trigger hasn't (rare)
      await sb.from("profiles").insert({
        id: state.user.id,
        email: state.user.email,
        full_name: state.user.user_metadata?.full_name || "",
      });
      ({ data } = await sb.from("profiles").select("*").eq("id", state.user.id).maybeSingle());
    }
    state.profile = data || {
      id: state.user.id,
      email: state.user.email,
      full_name: state.user.user_metadata?.full_name || state.user.email,
      role: "employee",
    };
  }

  // ==========================================================================
  //  SHELL / ROUTING
  // ==========================================================================
  function showAuth() {
    $("#app-shell").classList.add("hidden");
    $("#auth-screen").classList.remove("hidden");
  }

  function showApp() {
    $("#auth-screen").classList.add("hidden");
    $("#app-shell").classList.remove("hidden");

    const p = state.profile;
    const name = p.full_name || p.email;
    $("#user-name").textContent = name;
    $("#user-role").textContent = p.role;
    $("#user-avatar").textContent = (name || "?").trim().charAt(0);

    const isAdmin = p.role === "admin";
    $$(".admin-only").forEach((n) => n.classList.toggle("hidden", !isAdmin));

    // hide anything this user has no feature access to
    $$("[data-feat]").forEach((n) => {
      const f = n.dataset.feat;
      const allowed = f === "_anyadmin" ? canAny(ADMIN_FEATURES) || isAdmin : can(f);
      n.classList.toggle("hidden", !allowed);
    });

    route();
  }

  $$('[data-view]').forEach((node) => {
    node.addEventListener("click", (e) => {
      const view = node.dataset.view;
      if (node.tagName === "BUTTON") {
        e.preventDefault();
        location.hash = "#" + view;
      }
    });
  });
  window.addEventListener("hashchange", route);

  // mobile drawer
  const closeNav = () => $("#app-shell").classList.remove("nav-open");
  $("#menu-btn").addEventListener("click", () => $("#app-shell").classList.toggle("nav-open"));
  $("#nav-backdrop").addEventListener("click", closeNav);
  $$(".nav-item").forEach((n) => n.addEventListener("click", closeNav));
  window.addEventListener("hashchange", closeNav);

  // delegated navigation for dynamically-rendered buttons (data-nav="#view")
  document.addEventListener("click", (e) => {
    const nav = e.target.closest("[data-nav]");
    if (nav) {
      e.preventDefault();
      location.hash = nav.dataset.nav;
    }
  });

  function route() {
    if (!state.profile) return;
    let view = (location.hash || "#dashboard").slice(1);
    const allViews = ["dashboard", "new", "trips", "newtrip", "petty", "newpetty",
      "receiving", "newreceiving", "movements", "newmovement", "admin", "disburse",
      "tracking", "purchasing", "coder", "expenses", "names", "users", "settings", "noaccess"];
    if (!allViews.includes(view)) view = "dashboard";

    // feature gating: send people to something they can actually open
    const VIEW_FEATURE = {
      dashboard: "payment", new: "payment",
      trips: "trip", newtrip: "trip",
      petty: "petty", newpetty: "petty",
      receiving: "siteops", newreceiving: "siteops", movements: "siteops", newmovement: "siteops",
      admin: "approval", disburse: "disburse", tracking: "tracking", purchasing: "purchasing", coder: "coder", expenses: "expenses", names: "names",
    };
    if (view === "users" && state.profile.role !== "admin") view = "settings";

    // brand-new account with nothing granted yet
    const noAccess = permsOf(state.profile).length === 0 && state.profile.role !== "admin";
    if (noAccess && view !== "settings") view = "noaccess";

    const needed = VIEW_FEATURE[view];
    if (needed && !can(needed)) {
      const firstAllowed = Object.keys(VIEW_FEATURE).find((v) => can(VIEW_FEATURE[v]));
      view = firstAllowed || (noAccess ? "noaccess" : "settings");
    }

    $$(".nav-item").forEach((n) => n.classList.toggle("active", n.dataset.view === view));

    const titles = {
      dashboard: "My Requests",
      new: "New Payment Request",
      trips: "My Trip Claims",
      newtrip: "New Trip Reimbursement Claim",
      petty: "My Petty Cash",
      newpetty: "New Petty Cash Reimbursement",
      receiving: "Item Receiving",
      newreceiving: "New Receiving",
      movements: "Store Movement",
      newmovement: "New Store Movement",
      admin: "Admin Approvals",
      disburse: "Disburse",
      tracking: "Site Ops Tracking",
      purchasing: "Purchasing Book",
      coder: "Petty Cash Coder",
      expenses: "Expense Tracker",
      names: "Name Finder",
      users: "Users & Access",
      settings: "My Settings",
      noaccess: "Welcome",
    };
    $("#view-title").textContent = titles[view];

    // context-aware top-bar "new" button
    const topNew = $("#topbar-new");
    const topNewFor = {
      dashboard: ["➕ New Request", "new"],
      trips: ["➕ New Trip Claim", "newtrip"],
      petty: ["➕ New Petty Cash", "newpetty"],
      receiving: ["➕ New Receiving", "newreceiving"],
      movements: ["➕ New Movement", "newmovement"],
    };
    if (topNewFor[view]) {
      topNew.classList.remove("hidden");
      topNew.textContent = topNewFor[view][0];
      topNew.dataset.view = topNewFor[view][1];
    } else {
      topNew.classList.add("hidden");
    }

    if (view === "dashboard") renderDashboard();
    else if (view === "new") renderNewRequest();
    else if (view === "trips") renderTrips();
    else if (view === "newtrip") renderNewTrip();
    else if (view === "petty") renderPetty();
    else if (view === "newpetty") renderNewPetty();
    else if (view === "receiving") renderReceiving();
    else if (view === "newreceiving") renderNewReceiving();
    else if (view === "movements") renderMovements();
    else if (view === "newmovement") renderNewMovement();
    else if (view === "admin") renderAdmin();
    else if (view === "disburse") renderDisburse();
    else if (view === "tracking") renderTracking();
    else if (view === "purchasing") renderPurchasing();
    else if (view === "coder") renderCoder();
    else if (view === "expenses") renderExpenses();
    else if (view === "names") renderNames();
    else if (view === "users") renderUsers();
    else if (view === "settings") renderSettings();
    else if (view === "noaccess") renderNoAccess();
  }

  // ==========================================================================
  //  VIEW: DASHBOARD (my requests)
  // ==========================================================================
  async function renderDashboard() {
    const root = $("#view-root");
    root.innerHTML = '<div class="loading">Loading your requests…</div>';

    const { data, error } = await sb
      .from("payment_requests")
      .select("*")
      .eq("requester_id", state.user.id)
      .order("created_at", { ascending: false });

    if (error) { root.innerHTML = errorBox(error.message); return; }

    if (!data.length) {
      root.innerHTML =
        '<div class="card panel empty"><div class="big">🧾</div>' +
        "<h3>No payment requests yet</h3>" +
        '<p class="sub">Create your first request to get started.</p>' +
        '<button class="btn btn-primary" data-nav="#new">➕ New Payment Request</button></div>';
      return;
    }

    root.innerHTML = statusSections(data, requestsTable);
    wireRowClicks(root, data, false);
  }

  // ==========================================================================
  //  VIEW: NEW REQUEST — split into Supplier payment / Expenses payment
  // ==========================================================================
  // ==========================================================================
  //  DUPLICATE CHECK — is this invoice already in the system?
  //  The database is asked, not the list this person can see: the copy that
  //  matters is usually one a colleague entered. An invoice is the same when
  //  its number matches, ignoring case, spaces and punctuation. With no number
  //  on either side to compare, the same payee and amount entered in the last
  //  30 days is flagged instead.
  // ==========================================================================
  const DUP_FIELDS = "id,ref_number,payee_name,title,amount,currency,invoice_date,status,paid_at,created_at,requester_id";
  const normRef = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const likeExact = (s) => String(s).replace(/[\\%_]/g, "\\$&"); // ilike with no wildcards

  // "PT. Alpha Golf" and "Alpha Golf" are one supplier: compare the names
  // without the company words, and let one contain the other.
  const COMPANY_WORDS = new Set(["pt", "cv", "ud", "tbk", "ltd", "llc", "inc", "co", "corp", "pte", "company", "limited"]);
  function sameSupplier(a, b) {
    const core = (s) =>
      String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ").filter((w) => w && !COMPANY_WORDS.has(w)).join("");
    const x = core(a), y = core(b);
    if (!x || !y) return false;
    return x === y || (Math.min(x.length, y.length) >= 4 && (x.includes(y) || y.includes(x)));
  }

  // checks: [{ ref_number, payee_name, amount, currency }] → one list of matches
  // per check. Never throws: a check that cannot run must not stop a submission.
  async function findDuplicates(checks) {
    const out = checks.map(() => []);
    if (!checks.length) return out;
    try {
      const { data, error } = await sb.rpc("find_duplicate_requests", { p_checks: checks });
      if (!error) {
        (data || []).forEach((m) => { if (out[m.idx]) out[m.idx].push(m); });
        return out;
      }
      // The database function is not installed yet: look through what this
      // person may read — their own requests, or everything for a reviewer.
      const since = new Date(Date.now() - 30 * 864e5).toISOString();
      await Promise.all(checks.map(async (c, i) => {
        const ref = String(c.ref_number || "").trim(), payee = String(c.payee_name || "").trim();
        let q;
        if (ref) q = sb.from("payment_requests").select(DUP_FIELDS).ilike("ref_number", likeExact(ref));
        else if (payee && Number(c.amount) > 0)
          q = sb.from("payment_requests").select(DUP_FIELDS).ilike("payee_name", likeExact(payee))
            .eq("amount", Number(c.amount)).eq("currency", c.currency || "IDR").gte("created_at", since);
        if (!q) return;
        const { data: rows } = await q.limit(20);
        (rows || []).forEach((r) => out[i].push({
          ...r, idx: i, by_ref: !!ref, is_paid: !!r.paid_at, is_mine: r.requester_id === state.user.id, requester_name: "",
        }));
      }));
    } catch (_e) { /* offline, or no access — carry on without the check */ }
    return out;
  }

  // enough filled in for a check to mean anything
  const dupCheckable = (c) => !!normRef(c.ref_number) || (!!String(c.payee_name || "").trim() && Number(c.amount) > 0);

  const dupStatus = (m) =>
    m.is_paid ? "Paid"
    : m.status === "approved" ? "Approved, not yet paid"
    : m.status === "pending" ? "Waiting for approval"
    : m.status === "rejected" ? "Rejected"
    : m.status === "cancelled" ? "Cancelled" : m.status || "";
  // same: same number and supplier · number: same number, another supplier ·
  // amount: nothing to compare numbers on, same payee and amount recently
  const dupKind = (cand, m) => (!m.by_ref ? "amount" : sameSupplier(cand.payee_name, m.payee_name) ? "same" : "number");
  const DUP_LEAD = {
    same: "This invoice number is already in the system for this supplier",
    number: "This invoice number is already in the system under another supplier",
    amount: "A request to the same payee for the same amount was entered in the last 30 days",
  };
  const DUP_SHORT = { same: "Already entered", number: "Same number, other supplier", amount: "Same payee and amount" };
  const dupWho = (m) => "entered " + fmtDate(m.created_at) + (m.is_mine ? " by you" : m.requester_name ? " by " + m.requester_name : "");
  function dupLine(m) {
    const bits = [
      m.ref_number ? "No. " + m.ref_number : null,
      m.payee_name,
      money(m.amount, m.currency || "IDR"),
      m.invoice_date ? "invoice dated " + fmtDate(m.invoice_date) : null,
      dupWho(m),
    ].filter(Boolean);
    return `${esc(bits.join(" · "))} · <b>${esc(dupStatus(m))}</b>`;
  }
  // the matches for one request, grouped by kind, the surest first
  function dupHtml(cand, matches) {
    return ["same", "number", "amount"]
      .map((k) => {
        const ms = matches.filter((m) => dupKind(cand, m) === k);
        return ms.length
          ? `<div class="dup-kind">⚠️ ${DUP_LEAD[k]}:</div><ul class="dup-list">${ms.map((m) => `<li>${dupLine(m)}</li>`).join("")}</ul>`
          : "";
      })
      .join("");
  }

  // Keeps a form's "already in the system" notice in step with what is typed.
  // Returns the check, to call after the fields are filled from a document.
  function wireDupNotice(box, inputs, read) {
    let seq = 0;
    const run = async () => {
      const cand = read();
      const mine = ++seq;
      const matches = dupCheckable(cand) ? (await findDuplicates([cand]))[0] : [];
      if (mine !== seq || !box.isConnected) return; // something newer was typed, or the form is gone
      box.classList.toggle("hidden", !matches.length);
      box.innerHTML = matches.length
        ? dupHtml(cand, matches) + '<div class="hint">You can still submit it — you will be asked to confirm.</div>'
        : "";
    };
    inputs.forEach((i) => i && i.addEventListener("change", run));
    return run;
  }

  // The question put before anything that looks like a duplicate is saved.
  // entries: [{ label, cand, matches, twin }] → "all" | "skip" | "cancel".
  // opts.total and opts.clean are set by the batch form, which can also submit
  // just the rows that raised nothing.
  function askDuplicates(entries, opts = {}) {
    return new Promise((resolve) => {
      const many = opts.total > 1;
      const card = el(`
        <div>
          <div style="display:flex;justify-content:space-between;align-items:start;gap:12px">
            <div>
              <h3 style="margin:0 0 4px">⚠️ ${many ? "Some of these may already be in the system" : "This may already be in the system"}</h3>
              <span class="hint">Check before submitting — an invoice entered twice can be approved and paid twice.</span>
            </div>
            <button class="btn btn-ghost btn-sm" data-close>✕</button>
          </div>
          ${entries
            .map(
              (e) => `<div class="dup-box" style="margin-top:12px">
                ${e.label ? `<div class="dup-entry-h">${esc(e.label)}</div>` : ""}
                ${dupHtml(e.cand, e.matches)}
                ${e.twin ? `<div class="dup-kind">⚠️ Same invoice number as another file in this batch: ${esc(e.twin)}</div>` : ""}
              </div>`
            )
            .join("")}
          <div class="modal-actions" style="flex-wrap:wrap">
            <button class="btn btn-primary" data-close>Go back</button>
            ${many && opts.clean > 0 ? `<button class="btn btn-ghost" id="dup-skip">Submit only the ${opts.clean} without a warning</button>` : ""}
            <button class="btn btn-ghost" id="dup-all">${many ? `Submit all ${opts.total} anyway` : "Submit anyway"}</button>
          </div>
        </div>`);
      let done = false;
      const modal = $("#modal");
      const finish = (answer) => {
        if (done) return;
        done = true;
        modal.removeEventListener("click", onClose);
        closeModal();
        resolve(answer);
      };
      const onClose = (e) => { if (e.target.hasAttribute("data-close")) finish("cancel"); };
      openModal(card);
      modal.addEventListener("click", onClose);
      card.querySelector("#dup-all").addEventListener("click", () => finish("all"));
      card.querySelector("#dup-skip")?.addEventListener("click", () => finish("skip"));
    });
  }

  // One request about to be saved: true to go ahead.
  async function passDupCheck(cand) {
    if (!dupCheckable(cand)) return true;
    const [matches] = await findDuplicates([cand]);
    if (!matches.length) return true;
    return (await askDuplicates([{ cand, matches }])) === "all";
  }

  function renderNewRequest() {
    const root = $("#view-root");
    const t = state.payType || "expense";
    root.innerHTML = `
      <div class="seg">
        <button data-pt="supplier" class="${t === "supplier" ? "active" : ""}">🏭 Supplier payment</button>
        <button data-pt="expense" class="${t === "expense" ? "active" : ""}">🧾 Expenses payment</button>
        <button data-pt="batch" class="${t === "batch" ? "active" : ""}">📚 Batch upload</button>
      </div>
      <div id="pay-form-slot"></div>`;
    $$(".seg button", root).forEach((b) =>
      b.addEventListener("click", () => { state.payType = b.dataset.pt; renderNewRequest(); })
    );
    if (t === "supplier") renderSupplierForm($("#pay-form-slot"));
    else if (t === "batch") renderBatchForm($("#pay-form-slot"));
    else renderExpenseForm($("#pay-form-slot"));
  }

  // ==========================================================================
  //  BATCH UPLOAD — many invoices or receipts at once: every file is read by
  //  the document reader, shown as one row to check, and saved as its own
  //  payment request. The rows follow the same rules as the two single forms.
  // ==========================================================================
  function renderBatchForm(root) {
    if (!state.batchRows) state.batchRows = [];
    const rows = state.batchRows;
    const ready = rows.filter((r) => r.status === "ready" || (r.status === "error" && r.f.payee_name && Number(r.f.amount) > 0));
    const saved = rows.filter((r) => r.status === "saved").length;
    const reading = rows.some((r) => r.status === "reading");
    const badge = (r) =>
      r.status === "saved" ? '<span class="badge approved">saved</span>'
      : r.status === "reading" ? '<span class="badge pending">reading…</span>'
      : r.status === "queued" ? '<span class="badge">queued</span>'
      : r.status === "error" ? `<span class="badge rejected" title="${esc(r.error || "")}">error</span>`
      : r.mismatch ? '<span class="badge pending" title="The lines do not add up to the printed total">⚠ check</span>'
      : '<span class="badge approved">ready</span>';
    const inp = (r, name, type = "text", extra = "") =>
      `<input class="bt-f" data-id="${r.id}" data-f="${name}" type="${type}" value="${esc(r.f[name] == null ? "" : r.f[name])}" ${extra} ${r.status === "saved" ? "disabled" : ""} />`;

    root.innerHTML = `
      <div class="card panel">
        <h3>Batch upload</h3>
        <p class="sub">Drop every invoice and receipt for this run. Each file is read and becomes one payment request — check the rows, fix anything the reader got wrong, then submit them all.</p>
        <div class="toolbar" style="margin-bottom:8px">
          <label class="daterange" style="gap:8px">New files are
            <select id="bt-default-type"><option value="supplier"${state.batchDefault !== "expense" ? " selected" : ""}>supplier invoices</option><option value="expense"${state.batchDefault === "expense" ? " selected" : ""}>expense receipts</option></select>
          </label>
        </div>
        <label class="file-drop" id="bt-drop">
          <input type="file" id="bt-files" multiple accept=".pdf,.png,.jpg,.jpeg,.webp,.gif" />
          <span>📎 Tap to add files — PDF or photos, as many as you like</span>
        </label>
        ${
          rows.length
            ? `<div class="toolbar" style="margin:14px 0 8px">
                <span class="sub" style="margin:0"><b>${rows.length}</b> file${rows.length === 1 ? "" : "s"} · ${ready.length} ready${saved ? ` · ${saved} saved` : ""}</span>
                <span class="spacer"></span>
                <button class="btn btn-ghost btn-sm" id="bt-read" ${reading ? "disabled" : ""}>✨ Read ${rows.filter((r) => r.status === "queued" || r.status === "error").length ? "unread" : "all again"}</button>
                <button class="btn btn-primary btn-sm" id="bt-submit" ${ready.length && !reading ? "" : "disabled"}>Submit ${ready.length} request${ready.length === 1 ? "" : "s"}</button>
              </div>
              <div class="table-wrap"><table class="batch-table">
                <thead><tr><th>File</th><th>Type</th><th>Payee / supplier</th><th>Invoice no</th><th>Date</th><th>Amount</th><th>Lines</th><th>Status</th><th></th></tr></thead>
                <tbody>${rows.map((r) => `
                  <tr data-id="${r.id}" class="${r.status === "saved" ? "bt-saved" : (r.dups && r.dups.length) || r.twin ? "bt-flag" : ""}">
                    <td><div style="font-weight:600;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(r.file.name)}">${esc(r.file.name)}</div>
                        ${inp(r, "title", "text", 'placeholder="Purpose / title" style="margin-top:4px;min-width:180px"')}</td>
                    <td><select class="bt-f" data-id="${r.id}" data-f="type" ${r.status === "saved" ? "disabled" : ""}>
                          <option value="supplier"${r.f.type === "supplier" ? " selected" : ""}>Supplier</option>
                          <option value="expense"${r.f.type === "expense" ? " selected" : ""}>Expense</option></select></td>
                    <td>${inp(r, "payee_name", "text", 'style="min-width:160px"')}</td>
                    <td>${inp(r, "ref_number", "text", 'style="min-width:110px"')}</td>
                    <td>${inp(r, "invoice_date", "date")}</td>
                    <td style="white-space:nowrap">
                      <select class="bt-f" data-id="${r.id}" data-f="currency" style="width:auto" ${r.status === "saved" ? "disabled" : ""}>${SP_CURRENCIES.map((c) => `<option${c === (r.f.currency || "IDR") ? " selected" : ""}>${c}</option>`).join("")}</select>
                      ${inp(r, "amount", "number", 'step="0.01" min="0" style="width:130px"')}
                      ${r.docTotal && r.mismatch ? `<div class="paytiny" style="color:var(--amber)">invoice says ${esc(money(r.docTotal, r.f.currency || "IDR"))}</div>` : ""}
                      ${r.idr_estimate && (r.f.currency || "IDR") !== "IDR" ? `<div class="paytiny">≈ ${esc(money(r.idr_estimate, "IDR"))} est.</div>` : ""}
                    </td>
                    <td class="paytiny">${r.f.type === "supplier" ? `${(r.items || []).length} item${(r.items || []).length === 1 ? "" : "s"}${(r.charges || []).length ? ` + ${r.charges.length} biaya` : ""}` : "—"}</td>
                    <td>${badge(r)}${r.status === "error" && r.error ? `<div class="paytiny" style="color:var(--red);max-width:160px">${esc(r.error)}</div>` : ""}${r.repaired ? `<div class="paytiny" style="color:var(--amber);max-width:160px">prices corrected to the printed totals — check</div>` : ""}<div class="bt-dup">${batchDupHtml(r)}</div></td>
                    <td>${r.status === "saved" ? "" : `<button class="btn btn-ghost btn-sm bt-del" data-id="${r.id}" title="Remove">✕</button>`}</td>
                  </tr>`).join("")}</tbody>
              </table></div>
              <p id="bt-msg" class="msg"></p>`
            : ""
        }
      </div>`;

    $("#bt-default-type").addEventListener("change", (e) => (state.batchDefault = e.target.value));
    $("#bt-files").addEventListener("change", (e) => {
      const type = state.batchDefault === "expense" ? "expense" : "supplier";
      [...e.target.files].forEach((file) => {
        if (file.size > 10 * 1024 * 1024) { toast(`${file.name} is over 10 MB — skipped`, "error"); return; }
        rows.push({ id: Math.random().toString(36).slice(2), file, status: "queued", f: { type, currency: "IDR", title: "", payee_name: "" }, items: [], charges: [] });
      });
      renderBatchForm(root);
      readBatch(root);
    });
    $$(".bt-f", root).forEach((el2) =>
      el2.addEventListener("change", () => {
        const r = rows.find((x) => x.id === el2.dataset.id); if (!r) return;
        r.f[el2.dataset.f] = el2.value;
        if (el2.dataset.f === "amount" && r.docTotal) r.mismatch = Math.abs(Number(el2.value) - r.docTotal) > Math.max(1, r.docTotal * 0.005);
        if (el2.dataset.f === "type" || el2.dataset.f === "amount") renderBatchForm(root);
        if (["ref_number", "payee_name", "amount", "currency"].includes(el2.dataset.f)) checkBatchDups();
      })
    );
    $$(".bt-del", root).forEach((b) => b.addEventListener("click", () => { state.batchRows = rows.filter((x) => x.id !== b.dataset.id); renderBatchForm(root); }));
    $("#bt-read")?.addEventListener("click", () => {
      rows.forEach((r) => { if (r.status !== "saved" && r.status !== "reading") r.status = "queued"; });
      renderBatchForm(root); readBatch(root);
    });
    $("#bt-submit")?.addEventListener("click", () => submitBatch(root));
  }

  // ---- batch rows that look like invoices already entered ----
  const batchCand = (r) => ({
    ref_number: r.f.ref_number || "", payee_name: r.f.payee_name || "",
    amount: Number(r.f.amount) || 0, currency: r.f.currency || "IDR",
  });
  // the status-cell note: the surest match, and how many more there are
  function batchDupHtml(r) {
    const ms = r.dups || [];
    if (!ms.length && !r.twin) return "";
    const cand = batchCand(r);
    const order = ["same", "number", "amount"];
    const top = ms.slice().sort((a, b) => order.indexOf(dupKind(cand, a)) - order.indexOf(dupKind(cand, b)))[0];
    const lines = [];
    if (top) lines.push(`${DUP_SHORT[dupKind(cand, top)]} — ${dupWho(top)} · ${dupStatus(top)}${ms.length > 1 ? ` (+${ms.length - 1} more)` : ""}`);
    if (r.twin) lines.push(`Same invoice number as ${r.twin} in this batch`);
    return `<div class="paytiny dup-note">⚠ ${esc(lines.join(" · "))}</div>`;
  }
  // Check the given rows (default: every row that has been read and not yet
  // saved) and write the result into their status cells in place — never by
  // re-rendering the table, which would wipe a field somebody is typing in.
  async function checkBatchDups(rows) {
    rows = rows || (state.batchRows || []).filter((r) => r.status === "ready" || r.status === "error");
    const found = await findDuplicates(rows.map(batchCand));
    const first = {};
    rows.forEach((r, i) => {
      r.dups = dupCheckable(batchCand(r)) ? found[i] : [];
      // the same invoice dropped in twice: the first copy stands, the repeats are flagged
      const k = normRef(r.f.ref_number);
      r.twin = k && first[k] ? first[k].file.name : null;
      if (k && !first[k]) first[k] = r;
      const cell = document.querySelector(`tr[data-id="${r.id}"] .bt-dup`);
      if (cell) {
        cell.innerHTML = batchDupHtml(r);
        cell.closest("tr").classList.toggle("bt-flag", r.status !== "saved" && (r.dups.length > 0 || !!r.twin));
      }
    });
    return rows.filter((r) => r.dups.length || r.twin);
  }

  // what the single forms do with a read document, applied to one row
  function fillBatchRow(r, p) {
    const cur = String(p.currency || "IDR").toUpperCase();
    const items = (Array.isArray(p.items) ? p.items : []).filter((it) => it && it.item_name).map((it) => ({
      item_name: it.item_name, qty: it.qty != null && it.qty > 0 ? Number(it.qty) : 1,
      unit_price: Number(it.unit_price) || 0, ...(it.item_code ? { item_code: it.item_code } : {}),
    }));
    const charges = (Array.isArray(p.charges) ? p.charges : []).filter((c) => c && c.name).map((c) => ({ name: c.name, amount: Number(c.amount) || 0 }));
    const lines = items.reduce((s, it) => s + it.qty * it.unit_price, 0) + charges.reduce((s, c) => s + c.amount, 0);
    const docTotal = Number(p.total) || 0;
    r.items = items; r.charges = charges;
    r.f.currency = cur;
    r.f.payee_name = p.supplier || r.f.payee_name || "";
    r.f.ref_number = p.ref_number || "";
    r.f.invoice_date = p.invoice_date || "";
    r.f.transaction_date = p.due_date || p.invoice_date || "";
    r.f.bank_name = p.bank_name || ""; r.f.bank_account_number = p.bank_account_number || ""; r.f.bank_account_name = p.bank_account_name || "";
    r.f.buyer = p.buyer || ""; r.f.payment_terms = p.payment_terms || "";
    r.gross = Number(p.gross_subtotal) || null; r.discount = Number(p.discount_total) || null;
    r.fx_rate = p.fx_rate || null; r.idr_estimate = p.idr_total || null;
    r.repaired = !!p.repaired;
    if (r.f.type === "supplier" && items.length) {
      r.f.amount = Math.round(lines * 100) / 100;
      r.f.title = r.f.title || (p.supplier ? `Supplier payment — ${p.supplier}` : "Supplier payment");
      r.docTotal = docTotal; r.mismatch = docTotal > 0 && Math.abs(docTotal - lines) > Math.max(1, docTotal * 0.005);
    } else {
      r.f.type = r.f.type === "supplier" && !items.length ? "expense" : r.f.type;
      r.f.amount = docTotal || Math.round(lines * 100) / 100 || "";
      r.f.title = r.f.title || (p.supplier ? (p.ref_number ? `${p.supplier} — ${p.ref_number}` : String(p.supplier)) : "");
      const bits = [];
      if (p.ref_number) bits.push("Invoice " + p.ref_number);
      items.forEach((it) => bits.push(`${it.item_name}${it.qty > 1 ? " ×" + it.qty : ""}`));
      charges.forEach((c) => bits.push(`${c.name}: ${money(c.amount, cur)}`));
      r.f.description = bits.join("\n");
      r.docTotal = 0; r.mismatch = false;
    }
  }

  // two files at a time: the reader is slow per document, and more than two
  // in flight just queues at the function
  async function readBatch(root) {
    const rows = state.batchRows || [];
    const queue = rows.filter((r) => r.status === "queued");
    if (!queue.length) return;
    const worker = async () => {
      let r;
      while ((r = queue.shift())) {
        r.status = "reading"; r.error = ""; renderBatchForm(root);
        try { fillBatchRow(r, await readDocument(r.file, "invoice")); r.status = "ready"; }
        catch (err) { r.status = "error"; r.error = friendlyError(err); }
        renderBatchForm(root);
      }
    };
    await Promise.all([worker(), worker()]);
    await checkBatchDups();
    const n = rows.filter((x) => x.status === "ready").length;
    toast(`${n} of ${rows.length} file${rows.length === 1 ? "" : "s"} read — check the rows, then submit`);
  }

  async function submitBatch(root) {
    const rows = state.batchRows || [];
    let todo = rows.filter((r) => r.status !== "saved" && r.status !== "reading" && r.f.payee_name && Number(r.f.amount) > 0);
    if (!todo.length) { toast("Nothing ready to submit — each row needs a payee and an amount", "error"); return; }
    const flagged = todo.filter((r) => r.mismatch).length;
    if (flagged && !confirm(`${flagged} row${flagged === 1 ? "" : "s"} do${flagged === 1 ? "es" : ""} not add up to the printed invoice total.\n\nSubmit anyway? (Cancel to fix them first.)`)) return;
    let held = 0; // rows left on the page because they look like invoices already entered
    const msg = $("#bt-msg"); if (msg) { msg.className = "msg"; msg.textContent = "Checking for invoices already entered…"; }
    // anything that looks like an invoice already in the system is put to the
    // person first; that answer also stands in for the plain "Submit N?" below
    const dupRows = await checkBatchDups(todo);
    if (dupRows.length) {
      const answer = await askDuplicates(
        dupRows.map((r) => ({ label: r.file.name, cand: batchCand(r), matches: r.dups, twin: r.twin })),
        { total: todo.length, clean: todo.length - dupRows.length }
      );
      if (answer === "cancel") { if (msg) msg.textContent = ""; return; }
      if (answer === "skip") { todo = todo.filter((r) => !dupRows.includes(r)); held = dupRows.length; }
    } else if (!confirm(`Submit ${todo.length} payment request${todo.length === 1 ? "" : "s"}?`)) { if (msg) msg.textContent = ""; return; }
    if (msg) { msg.className = "msg"; msg.textContent = "Submitting…"; }
    let ok = 0, failed = 0;
    for (const r of todo) {
      try {
        const cur = r.f.currency || "IDR";
        const amount = Number(r.f.amount);
        // a foreign request never saves without a rupiah estimate
        let fx = r.fx_rate, est = r.idr_estimate;
        if (cur !== "IDR" && !est) { const rate = await fetchIdrRate(cur); if (rate) { fx = rate; est = Math.round(amount * rate); } }
        const safe = r.file.name.replace(/[^\w.\-]+/g, "_").slice(-60);
        const invoicePath = `${state.user.id}/${Date.now()}-${safe}`;
        const up = await sb.storage.from("invoices").upload(invoicePath, r.file, { cacheControl: "3600", upsert: false });
        if (up.error) throw up.error;
        const isSup = r.f.type === "supplier";
        const payload = {
          requester_id: state.user.id,
          request_type: isSup ? "supplier" : "expense",
          title: (r.f.title || "").trim() || (isSup ? `Supplier payment — ${r.f.payee_name}` : r.f.payee_name),
          payee_name: r.f.payee_name.trim(),
          ref_number: (r.f.ref_number || "").trim() || null,
          amount, currency: cur,
          fx_rate: cur === "IDR" ? null : fx || null,
          idr_estimate: cur === "IDR" ? null : est || null,
          items: isSup && r.items.length ? withLandedCost(r.items, r.charges) : null,
          charges: isSup && r.charges.length ? r.charges : null,
          invoice_date: r.f.invoice_date || null,
          buyer: isSup ? (r.f.buyer || null) : null,
          payment_terms: isSup ? (r.f.payment_terms || null) : null,
          gross_subtotal: isSup ? r.gross : null,
          discount_total: isSup ? r.discount : null,
          transaction_date: r.f.transaction_date || r.f.invoice_date || null,
          bank_name: r.f.bank_name || null,
          bank_account_name: r.f.bank_account_name || null,
          bank_account_number: r.f.bank_account_number || null,
          description: (r.f.description || "").trim() || null,
          invoice_path: invoicePath,
        };
        const { error } = await sb.from("payment_requests").insert(payload);
        if (error) throw error;
        r.status = "saved"; ok++;
      } catch (err) {
        r.status = "error"; r.error = friendlyError(err); failed++;
      }
      renderBatchForm(root);
    }
    state.purchAll = null; state.expAll = null;
    const m2 = $("#bt-msg");
    if (m2) { m2.className = failed ? "msg error" : "msg ok"; m2.textContent = `${ok} request${ok === 1 ? "" : "s"} submitted${failed ? `, ${failed} failed — see the rows` : ""} ✔`; }
    toast(`${ok} payment request${ok === 1 ? "" : "s"} submitted${failed ? ` · ${failed} failed` : ""}`, failed ? "error" : "ok");
    if (held && !failed) {
      // the submitted rows are done with; the held ones stay to be removed or sent
      state.batchRows = rows.filter((r) => r.status !== "saved");
      renderBatchForm(root);
      const m3 = $("#bt-msg");
      if (m3) { m3.className = "msg ok"; m3.textContent = `${ok} request${ok === 1 ? "" : "s"} submitted ✔ — ${held} left here with a warning. Remove ${held === 1 ? "it" : "them"} with ✕, or submit again to send ${held === 1 ? "it" : "them"} anyway.`; }
    } else if (!failed) { state.batchRows = []; setTimeout(() => (location.hash = "#dashboard"), 900); }
  }

  // Send a file to the parse function and return the extracted data.
  // mode: undefined (receiving PO) | "invoice" | "payment_proof"
  async function readDocument(file, mode) {
    if (file.size > 8 * 1024 * 1024) throw new Error("File is too large to read automatically (max 8 MB).");
    const b64 = await new Promise((res, rej) => {
      const rd = new FileReader();
      rd.onload = () => res(String(rd.result).split(",")[1]);
      rd.onerror = rej;
      rd.readAsDataURL(file);
    });
    const mediaType = file.type || (file.name.toLowerCase().endsWith(".pdf") ? "application/pdf" : "image/jpeg");
    const { data, error } = await sb.functions.invoke("swift-action", {
      body: { data: b64, media_type: mediaType, ...(mode ? { mode } : {}) },
    });
    if (error) {
      let detail = "";
      try { detail = (await error.context?.json())?.error || ""; } catch { /* ignore */ }
      throw new Error(detail || "Document reading is unavailable — is the parse function deployed and up to date?");
    }
    if (data?.error) throw new Error(data.error);
    return data;
  }

  function renderExpenseForm(root) {
    root.innerHTML = `
      <form id="pr-form" class="card panel" style="max-width:820px">
        <h3>New Expenses Payment</h3>
        <p class="sub">Fill in the payment details and attach the invoice or bill.</p>
        <div class="form-grid">
          <label class="full">Purpose / Title
            <input name="title" required placeholder="e.g. Course equipment purchase — June" />
          </label>
          <label>Payee / Vendor name
            <input name="payee_name" required placeholder="Who receives the money" />
          </label>
          <label>Invoice / receipt number <span class="hint">(optional)</span>
            <input name="ref_number" placeholder="e.g. INV-2026-0815" />
          </label>
          <div class="full dup-box hidden" id="pr-dup"></div>
          <label>Amount
            <input name="amount" type="number" step="0.01" min="0" required placeholder="0" />
          </label>
          <label>Currency
            <select name="currency">
              <option value="IDR" selected>IDR — Indonesian Rupiah</option>
              <option value="USD">USD — US Dollar</option>
              <option value="SGD">SGD — Singapore Dollar</option>
              <option value="EUR">EUR — Euro</option>
            </select>
          </label>
          <label>Transaction / transfer date
            <input name="transaction_date" type="date" />
          </label>
          <label>Bank name
            <input name="bank_name" placeholder="e.g. BCA" />
          </label>
          <label>Bank account name
            <input name="bank_account_name" placeholder="Account holder name" />
          </label>
          <label>Bank account number
            <input name="bank_account_number" placeholder="Account number to transfer to" />
          </label>
          <label class="full">Notes / details
            <textarea name="description" placeholder="Any extra detail the approver should know"></textarea>
          </label>
          <div class="full">
            <label>Invoice / bill attachments</label>
            <label class="file-drop" id="file-drop">
              <input type="file" name="invoice" multiple accept=".pdf,.png,.jpg,.jpeg,.webp,.gif" />
              <span id="file-label">📎 Click to attach PDFs or images (max 10&nbsp;MB each)</span>
            </label>
            <div class="file-list" id="file-list"></div>
            <button type="button" class="btn btn-ghost btn-sm hidden" id="pr-parse" style="margin-top:8px">✨ Read details from invoice</button>
          </div>
        </div>
        <div class="modal-actions">
          <button type="submit" class="btn btn-primary">Submit request</button>
          <button type="button" class="btn btn-ghost" data-nav="#dashboard">Cancel</button>
        </div>
        <p id="pr-msg" class="msg"></p>
      </form>`;

    const fileInput = $('#pr-form input[name=invoice]');
    wireMultiFile(fileInput, $("#file-label"), $("#file-list"), "📎 Click to attach PDFs or images (max 10&nbsp;MB each)", {
      onChange: (files) => {
        $("#pr-parse").classList.toggle("hidden", !files.length);
        $("#pr-parse").textContent = files.length > 1 ? "✨ Read details from the first file" : "✨ Read details from invoice";
      },
    });

    $("#pr-parse").addEventListener("click", () => parseExpenseInvoice(pickedFiles(fileInput)[0]));
    $("#pr-form").addEventListener("submit", submitRequest);

    const form = $("#pr-form");
    form._dupCheck = wireDupNotice($("#pr-dup"), [form.ref_number, form.payee_name, form.amount, form.currency], () => expenseCand(form));
  }

  // what the duplicate check compares for the expense form
  const expenseCand = (form) => ({
    ref_number: form.ref_number.value.trim(), payee_name: form.payee_name.value.trim(),
    amount: Number(form.amount.value) || 0, currency: form.currency.value,
  });

  // Fill the expense form from an attached invoice / bill.
  async function parseExpenseInvoice(file) {
    if (!file) return;
    const form = $("#pr-form");
    const msg = $("#pr-msg");
    const btn = $("#pr-parse");
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = "✨ Reading invoice…";
    msg.className = "msg";
    msg.textContent = "";

    try {
      const p = await readDocument(file, "invoice");
      const setIfEmpty = (field, value) => {
        if (value == null || value === "") return false;
        const input = form[field];
        if (!input || input.value.trim()) return false;
        input.value = value;
        return true;
      };

      const filled = [];
      if (setIfEmpty("payee_name", p.supplier)) filled.push("payee");
      if (setIfEmpty("ref_number", p.ref_number)) filled.push("invoice no.");

      const cur = String(p.currency || "IDR").toUpperCase();
      if (![...form.currency.options].some((o) => o.value === cur)) form.currency.append(el(`<option>${esc(cur)}</option>`));
      form.currency.value = cur;

      const total = Number(p.total) || 0;
      if (total > 0 && !form.amount.value) { form.amount.value = total; filled.push("amount"); }
      if (setIfEmpty("transaction_date", p.due_date || p.invoice_date)) filled.push("date");
      if (setIfEmpty("bank_name", p.bank_name)) filled.push("bank");
      if (setIfEmpty("bank_account_number", p.bank_account_number)) filled.push("account no.");
      if (setIfEmpty("bank_account_name", p.bank_account_name)) filled.push("account name");
      if (!form.title.value.trim() && p.supplier) {
        form.title.value = p.ref_number ? `${p.supplier} — ${p.ref_number}` : String(p.supplier);
        filled.push("title");
      }
      // summarise what the invoice is for, since expenses have no item lines
      if (!form.description.value.trim()) {
        const bits = [];
        if (p.ref_number) bits.push("Invoice " + p.ref_number);
        (p.items || []).forEach((it) => bits.push(`${it.item_name}${it.qty > 1 ? " ×" + it.qty : ""}`));
        (p.charges || []).forEach((c) => bits.push(`${c.name}: ${money(c.amount, cur)}`));
        if (bits.length) form.description.value = bits.join("\n");
      }

      msg.textContent = filled.length
        ? `Read from the invoice (${filled.join(", ")}) — please verify before submitting.`
        : "Nothing new to fill — the fields already have values.";
      msg.className = "msg ok";
      toast("✨ Invoice read");
      if (form._dupCheck) form._dupCheck(); // the number just read may be one already entered
    } catch (err) {
      msg.textContent = friendlyError(err);
      msg.className = "msg error";
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  }

  async function submitRequest(e) {
    e.preventDefault();
    const form = e.target;
    const btn = form.querySelector("button[type=submit]");
    const msg = $("#pr-msg");
    const files = pickedFiles(form.invoice);

    const big = oversized(files);
    if (big) {
      msg.textContent = `"${big.name}" is larger than 10 MB.`;
      msg.className = "msg error";
      return;
    }

    btn.disabled = true;
    msg.className = "msg";
    msg.textContent = "Checking for invoices already entered…";
    if (!(await passDupCheck(expenseCand(form)))) { btn.disabled = false; msg.textContent = ""; return; }
    msg.textContent = "Submitting…";

    try {
      const paths = await uploadAll("invoices", files);

      const payload = {
        requester_id: state.user.id,
        title: form.title.value.trim(),
        payee_name: form.payee_name.value.trim(),
        ref_number: form.ref_number.value.trim() || null,
        amount: Number(form.amount.value),
        currency: form.currency.value,
        transaction_date: form.transaction_date.value || null,
        bank_name: form.bank_name.value.trim() || null,
        bank_account_name: form.bank_account_name.value.trim() || null,
        bank_account_number: form.bank_account_number.value.trim() || null,
        description: form.description.value.trim() || null,
        invoice_path: paths[0] || null,
        invoice_paths: paths.length ? paths : null,
      };

      const { error } = await sb.from("payment_requests").insert(payload);
      if (error) throw error;

      toast("Payment request submitted ✔");
      location.hash = "#dashboard";
    } catch (err) {
      msg.textContent = friendlyError(err);
      msg.className = "msg error";
    } finally {
      btn.disabled = false;
    }
  }

  // ==========================================================================
  //  SUPPLIER PAYMENT — invoice/PO drop, priced item lines, FX -> IDR estimate
  // ==========================================================================
  const SP_CURRENCIES = ["IDR", "USD", "SGD", "MYR", "THB", "EUR", "JPY", "CNY", "AUD", "GBP", "KRW", "HKD", "VND", "PHP"];
  const fxCache = {};
  async function fetchIdrRate(cur) {
    if (cur === "IDR") return 1;
    if (fxCache[cur]) return fxCache[cur];
    try {
      const r = await fetch("https://open.er-api.com/v6/latest/" + cur);
      const d = await r.json();
      const rate = d?.rates?.IDR;
      if (rate > 0) { fxCache[cur] = rate; return rate; }
    } catch { /* offline or blocked */ }
    return null;
  }

  function renderSupplierForm(root) {
    root.innerHTML = `
      <form id="sp-form" class="card panel" style="max-width:900px">
        <h3>New Supplier Payment</h3>
        <p class="sub">Drop the supplier invoice or PO — items and prices can be read automatically.</p>
        <div class="form-grid">
          <label class="full">Purpose / Title
            <input name="title" required placeholder="e.g. Golf balls restock — PO 0712" />
          </label>
          <label>Supplier name
            <input name="payee_name" required placeholder="Supplier / vendor" />
          </label>
          <label>PO / Invoice number
            <input name="ref_number" placeholder="e.g. INV-2026-0815" />
          </label>
          <div class="full dup-box hidden" id="sp-dup"></div>
          <label>Currency
            <select name="currency">${SP_CURRENCIES.map((c) => `<option ${c === "IDR" ? "selected" : ""}>${c}</option>`).join("")}</select>
          </label>
          <label>Transaction / transfer date
            <input name="transaction_date" type="date" />
          </label>
          <label>Invoice date <span class="hint">(optional)</span>
            <input name="invoice_date" type="date" />
          </label>
          <label>Buyer entity <span class="hint">(optional)</span>
            <input name="buyer" placeholder="e.g. PT Solusi Golf Indonesia" />
          </label>
          <label>Payment terms <span class="hint">(optional)</span>
            <input name="payment_terms" placeholder="e.g. C.O.D, Bank Transfer" />
          </label>
          <label>Bank name
            <input name="bank_name" placeholder="Supplier's bank" />
          </label>
          <label>Bank account name
            <input name="bank_account_name" placeholder="Account holder name" />
          </label>
          <label class="full">Bank account number
            <input name="bank_account_number" placeholder="Account number to transfer to" />
          </label>
          <label class="full">Notes / details
            <textarea name="description" placeholder="Any extra detail the approver should know"></textarea>
          </label>
          <div class="full">
            <label>Invoice / PO attachments</label>
            <label class="file-drop">
              <input type="file" name="invoice" multiple accept=".pdf,.png,.jpg,.jpeg,.webp,.gif" />
              <span id="sp-file-label">📎 Click to attach the supplier invoice, PO, or both</span>
            </label>
            <div class="file-list" id="sp-file-list"></div>
            <button type="button" class="btn btn-ghost btn-sm hidden" id="sp-parse" style="margin-top:8px">✨ Read items &amp; prices from invoice</button>
          </div>
        </div>
        <div class="ln4-head"><span>Item</span><span>Qty</span><span>Unit price</span><span>Line total</span><span></span></div>
        <div id="sp-lines"></div>
        <button type="button" class="btn btn-ghost btn-sm" id="sp-add-line">➕ Add item</button>
        <div class="ch-head"><span>Biaya (PPN, biaya kirim, dll.)</span><span>Amount</span><span></span></div>
        <div id="sp-charges"></div>
        <button type="button" class="btn btn-ghost btn-sm" id="sp-add-charge">➕ Add biaya</button>
        <div class="grand">
          <span>Total <span class="fx-hint" id="sp-fx-hint"></span></span>
          <span style="text-align:right">
            <span class="amount" id="sp-total">IDR 0</span>
            <div class="fx-hint" id="sp-idr-est"></div>
          </span>
        </div>
        <div class="modal-actions">
          <button type="submit" class="btn btn-primary">Submit request</button>
          <button type="button" class="btn btn-ghost" data-nav="#dashboard">Cancel</button>
        </div>
        <p id="sp-msg" class="msg"></p>
      </form>`;

    const linesBox = $("#sp-lines");
    const addSpLine = () => {
      const row = el(`
        <div class="ln4-row">
          <input type="text" class="ln-item" placeholder="Item name" />
          <input type="number" class="ln-qty" step="0.01" min="0" placeholder="1" />
          <input type="number" class="ln-price" step="0.01" placeholder="0 (negative = discount)" />
          <span class="ln-line-total">—</span>
          <button type="button" class="ln-del" title="Remove line">✕</button>
        </div>`);
      row.querySelector(".ln-qty").addEventListener("input", recomputeSp);
      row.querySelector(".ln-price").addEventListener("input", recomputeSp);
      row.querySelector(".ln-del").addEventListener("click", () => { row.remove(); recomputeSp(); });
      linesBox.append(row);
      return row;
    };
    addSpLine(); addSpLine(); addSpLine();
    $("#sp-add-line").addEventListener("click", () => addSpLine());
    $("#sp-form")._addSpLine = addSpLine;

    const chargesBox = $("#sp-charges");
    const addSpCharge = (name = "", amount = "") => {
      const row = el(`
        <div class="ch-row">
          <input type="text" class="ch-name" placeholder="e.g. PPN 11% / Biaya kirim" />
          <input type="number" class="ch-amt" step="0.01" placeholder="0" />
          <button type="button" class="ln-del" title="Remove">✕</button>
        </div>`);
      row.querySelector(".ch-name").value = name;
      if (amount !== "") row.querySelector(".ch-amt").value = amount;
      row.querySelector(".ch-amt").addEventListener("input", recomputeSp);
      row.querySelector(".ln-del").addEventListener("click", () => { row.remove(); recomputeSp(); });
      chargesBox.append(row);
      return row;
    };
    addSpCharge();
    $("#sp-add-charge").addEventListener("click", () => addSpCharge());
    $("#sp-form")._addSpCharge = addSpCharge;

    $('#sp-form select[name=currency]').addEventListener("change", recomputeSp);

    const fi = $('#sp-form input[name=invoice]');
    wireMultiFile(fi, $("#sp-file-label"), $("#sp-file-list"), "📎 Click to attach the supplier invoice, PO, or both", {
      onChange: (files) => {
        $("#sp-parse").classList.toggle("hidden", !files.length);
        $("#sp-parse").innerHTML = files.length > 1 ? "✨ Read items &amp; prices from the first file" : "✨ Read items &amp; prices from invoice";
      },
    });
    $("#sp-parse").addEventListener("click", () => parseInvoice(pickedFiles(fi)[0]));

    $("#sp-form").addEventListener("submit", submitSupplier);

    const form = $("#sp-form");
    form._dupCheck = wireDupNotice($("#sp-dup"), [form.ref_number, form.payee_name, form.currency], () => supplierCand(form));
  }

  // what the duplicate check compares for the supplier form
  const supplierCand = (form) => ({
    ref_number: form.ref_number.value.trim(), payee_name: form.payee_name.value.trim(),
    amount: Math.round(spLineTotals() * 100) / 100, currency: form.currency.value,
  });

  function spLineTotals() {
    let total = 0;
    $$("#sp-lines .ln4-row").forEach((row) => {
      const qty = Number(row.querySelector(".ln-qty").value) || 0;
      const price = Number(row.querySelector(".ln-price").value) || 0;
      const line = qty * price;
      total += line;
      row.querySelector(".ln-line-total").textContent = line ? line.toLocaleString() : "—";
    });
    $$("#sp-charges .ch-amt").forEach((i) => (total += Number(i.value) || 0));
    return total;
  }

  async function recomputeSp() {
    const form = $("#sp-form");
    if (!form) return;
    const cur = form.currency.value;
    const total = spLineTotals();
    $("#sp-total").textContent = money(total, cur);
    const est = $("#sp-idr-est");
    const hint = $("#sp-fx-hint");
    if (cur === "IDR" || !total) { est.textContent = ""; hint.textContent = ""; form._idrEstimate = null; form._fxRate = null; return; }
    est.textContent = "fetching IDR estimate…";
    const rate = await fetchIdrRate(cur);
    if (form.currency.value !== cur) return; // currency changed meanwhile
    if (rate) {
      form._fxRate = rate;
      form._idrEstimate = Math.round(total * rate);
      est.textContent = "≈ " + money(form._idrEstimate, "IDR");
      hint.textContent = `(1 ${cur} ≈ ${Math.round(rate).toLocaleString()} IDR)`;
    } else {
      form._fxRate = null; form._idrEstimate = null;
      est.textContent = "(IDR estimate unavailable)";
      hint.textContent = "";
    }
  }

  async function parseInvoice(file) {
    const msg = $("#sp-msg");
    const btn = $("#sp-parse");
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) { msg.textContent = "File too large to read automatically (max 8 MB)."; msg.className = "msg error"; return; }

    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = "✨ Reading invoice…";
    msg.className = "msg"; msg.textContent = "";

    try {
      const parsed = await readDocument(file, "invoice");

      const form = $("#sp-form");
      if (parsed.supplier && !form.payee_name.value.trim()) form.payee_name.value = parsed.supplier;
      if (parsed.ref_number && !form.ref_number.value.trim()) form.ref_number.value = parsed.ref_number;
      if (parsed.supplier && !form.title.value.trim()) form.title.value = `Supplier payment — ${parsed.supplier}`;
      // payment instructions printed on the invoice
      if (parsed.bank_name && !form.bank_name.value.trim()) form.bank_name.value = parsed.bank_name;
      if (parsed.bank_account_number && !form.bank_account_number.value.trim()) form.bank_account_number.value = parsed.bank_account_number;
      if (parsed.bank_account_name && !form.bank_account_name.value.trim()) form.bank_account_name.value = parsed.bank_account_name;
      if (!form.transaction_date.value && (parsed.due_date || parsed.invoice_date)) form.transaction_date.value = parsed.due_date || parsed.invoice_date;
      if (parsed.invoice_date && !form.invoice_date.value) form.invoice_date.value = parsed.invoice_date;
      if (parsed.buyer && !form.buyer.value.trim()) form.buyer.value = parsed.buyer;
      if (parsed.payment_terms && !form.payment_terms.value.trim()) form.payment_terms.value = parsed.payment_terms;
      // keep the printed gross/discount for the purchasing compilation
      form._gross = Number(parsed.gross_subtotal) || null;
      form._discount = Number(parsed.discount_total) || null;

      const cur = String(parsed.currency || "IDR").toUpperCase();
      if (![...form.currency.options].some((o) => o.value === cur)) {
        form.currency.append(el(`<option>${esc(cur)}</option>`));
      }
      form.currency.value = cur;
      if (form._dupCheck) form._dupCheck(); // the number just read may be one already entered

      const items = Array.isArray(parsed.items) ? parsed.items : [];
      if (!items.length) { msg.textContent = "No priced items found — enter them manually."; msg.className = "msg error"; return; }

      const linesBox = $("#sp-lines");
      $$(".ln4-row", linesBox).forEach((row) => {
        const filled = row.querySelector(".ln-item").value.trim() || row.querySelector(".ln-price").value;
        if (!filled) row.remove();
      });
      items.forEach((it) => {
        const row = form._addSpLine();
        row.querySelector(".ln-item").value = it.item_name || "";
        row.querySelector(".ln-qty").value = it.qty != null && it.qty > 0 ? it.qty : 1;
        row.querySelector(".ln-price").value = it.unit_price != null ? it.unit_price : "";
        // the supplier's SKU has no column of its own — carry it on the row so
        // it survives to the saved record and the exports
        if (it.item_code) row.dataset.itemCode = it.item_code;
      });

      // fill the biaya/charges section from the document
      const charges = Array.isArray(parsed.charges) ? parsed.charges.filter((c) => c && c.name) : [];
      $$("#sp-charges .ch-row").forEach((row) => {
        const filled = row.querySelector(".ch-name").value.trim() || row.querySelector(".ch-amt").value;
        if (!filled) row.remove();
      });
      charges.forEach((c) => form._addSpCharge(c.name, Number(c.amount) || 0));

      if (parsed.fx_rate) fxCache[cur] = parsed.fx_rate;
      await recomputeSp();

      // safety check: the document's own grand total vs the sum of the lines
      const lineTotal =
        items.reduce((s, it) => s + (Number(it.qty) || 1) * (Number(it.unit_price) || 0), 0) +
        charges.reduce((s, c) => s + (Number(c.amount) || 0), 0);
      const docTotal = Number(parsed.total);
      form._docTotal = docTotal || null;   // the printed total, checked again at submit
      if (docTotal && Math.abs(docTotal - lineTotal) > Math.max(1, docTotal * 0.005)) {
        msg.textContent = `⚠ The invoice's grand total is ${money(docTotal, cur)}, but the lines add up to ${money(lineTotal, cur)} — check for missed discounts or charges before submitting.`;
        msg.className = "msg error";
      } else if (parsed.repaired) {
        // the reader misread a column and the server put the lines back in
        // step with the printed totals — the person should still look
        msg.textContent = "⚠ " + parsed.repaired;
        msg.className = "msg error";
      } else {
        msg.textContent = `Read ${items.length} item${items.length === 1 ? "" : "s"} from the invoice — verify prices before submitting.` + (parsed.fx_error ? " (" + parsed.fx_error + ")" : "");
        msg.className = "msg ok";
      }
      toast(`✨ ${items.length} items read`);
    } catch (err) {
      msg.textContent = friendlyError(err);
      msg.className = "msg error";
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  }

  // Landed cost: what a line really costs once the invoice's charges — tax,
  // shipping, handling — are spread over it, prorated by value exactly as the
  // purchasing spreadsheet did. It belongs to the invoice, not the payment:
  // an invoice has its landed cost the moment it is entered, paid or not.
  function withLandedCost(items, charges) {
    const net = items.reduce((s, it) => s + (Number(it.qty) || 1) * (Number(it.unit_price) || 0), 0);
    const extra = (Array.isArray(charges) ? charges : []).reduce((s, c) => s + (Number(c.amount) || 0), 0);
    const factor = net > 0 ? 1 + extra / net : 1;
    return items.map((it) => ({
      ...it,
      landed_unit_price: Math.round((Number(it.unit_price) || 0) * factor * 1e6) / 1e6,
    }));
  }

  async function submitSupplier(e) {
    e.preventDefault();
    const form = e.target;
    const btn = form.querySelector("button[type=submit]");
    const msg = $("#sp-msg");
    const files = pickedFiles(form.invoice);
    const big = oversized(files);
    if (big) { msg.textContent = `"${big.name}" is larger than 10 MB.`; msg.className = "msg error"; return; }

    // collect priced lines
    const items = [];
    for (const row of $$("#sp-lines .ln4-row")) {
      const name = row.querySelector(".ln-item").value.trim();
      const qty = Number(row.querySelector(".ln-qty").value) || 0;
      const price = Number(row.querySelector(".ln-price").value) || 0;
      if (!name && !price) continue;
      if (!name) { msg.textContent = "Every line needs an item name."; msg.className = "msg error"; return; }
      const code = (row.dataset.itemCode || "").trim();
      items.push({ item_name: name, qty: qty || 1, unit_price: price, ...(code ? { item_code: code } : {}) });
    }
    if (!items.length) { msg.textContent = "Add at least one item line."; msg.className = "msg error"; return; }

    // collect biaya / charges
    const chargesList = [];
    for (const row of $$("#sp-charges .ch-row")) {
      const name = row.querySelector(".ch-name").value.trim();
      const amt = Number(row.querySelector(".ch-amt").value) || 0;
      if (!name && !amt) continue;
      if (!name) { msg.textContent = "Every biaya line needs a name (e.g. PPN, Biaya kirim)."; msg.className = "msg error"; return; }
      chargesList.push({ name, amount: amt });
    }

    const total =
      items.reduce((s, it) => s + it.qty * it.unit_price, 0) +
      chargesList.reduce((s, c) => s + c.amount, 0);
    if (total <= 0) { msg.textContent = "The total must be positive — check the discount lines."; msg.className = "msg error"; return; }
    const cur = form.currency.value;
    // A request saved with lines that don't add up to the invoice is a wrong
    // payment waiting to happen; make the person say so before it is saved.
    if (form._docTotal && Math.abs(form._docTotal - total) > Math.max(1, form._docTotal * 0.005)) {
      const ok = confirm(
        `The invoice says ${money(form._docTotal, cur)} but these lines add up to ${money(total, cur)}.\n\n` +
        "Submit anyway? (Cancel to go back and fix the lines.)"
      );
      if (!ok) return;
    }

    btn.disabled = true; msg.className = "msg"; msg.textContent = "Checking for invoices already entered…";
    const dupCand = {
      ref_number: form.ref_number.value.trim(), payee_name: form.payee_name.value.trim(),
      amount: Math.round(total * 100) / 100, currency: cur,
    };
    if (!(await passDupCheck(dupCand))) { btn.disabled = false; msg.textContent = ""; return; }
    msg.textContent = "Submitting…";

    // last-chance rate fetch so a foreign request never saves without an IDR estimate
    if (cur !== "IDR" && !form._idrEstimate) {
      const rate = await fetchIdrRate(cur);
      if (rate) { form._fxRate = rate; form._idrEstimate = Math.round(total * rate); }
    }

    try {
      const paths = await uploadAll("invoices", files);

      const payload = {
        requester_id: state.user.id,
        request_type: "supplier",
        title: form.title.value.trim(),
        payee_name: form.payee_name.value.trim(),
        ref_number: form.ref_number.value.trim() || null,
        amount: total,
        currency: cur,
        fx_rate: cur === "IDR" ? null : form._fxRate || null,
        idr_estimate: cur === "IDR" ? null : form._idrEstimate || null,
        items: withLandedCost(items, chargesList),
        charges: chargesList.length ? chargesList : null,
        invoice_date: form.invoice_date.value || null,
        buyer: form.buyer.value.trim() || null,
        payment_terms: form.payment_terms.value.trim() || null,
        gross_subtotal: form._gross || null,
        discount_total: form._discount || null,
        transaction_date: form.transaction_date.value || null,
        bank_name: form.bank_name.value.trim() || null,
        bank_account_name: form.bank_account_name.value.trim() || null,
        bank_account_number: form.bank_account_number.value.trim() || null,
        description: form.description.value.trim() || null,
        invoice_path: paths[0] || null,
        invoice_paths: paths.length ? paths : null,
      };

      const { error } = await sb.from("payment_requests").insert(payload);
      if (error) throw error;

      // file the invoice(s) in Drive and refresh the sheet (best effort)
      files.forEach((file, i) => {
        const ext = file.name.includes(".") ? file.name.slice(file.name.lastIndexOf(".")) : "";
        const nth = i ? ` ${i + 1}` : "";
        syncFileToDrive(file, `${safeName(payload.ref_number || payload.title)} - invoice${nth} - ${safeName(payload.payee_name)}${ext}`);
      });
      state.purchAll = null; state.expAll = null; // purchasing book must reload
      syncToGoogleSheet({ silent: true });

      toast("Supplier payment request submitted ✔");
      location.hash = "#dashboard";
    } catch (err) {
      msg.textContent = friendlyError(err);
      msg.className = "msg error";
    } finally {
      btn.disabled = false;
    }
  }

  // ==========================================================================
  //  VIEW: MY TRIP CLAIMS
  // ==========================================================================
  async function renderTrips() {
    const root = $("#view-root");
    root.innerHTML = '<div class="loading">Loading your trip claims…</div>';

    const { data, error } = await sb
      .from("trip_reimbursements")
      .select("*")
      .eq("requester_id", state.user.id)
      .order("created_at", { ascending: false });

    if (error) { root.innerHTML = errorBox(error.message); return; }

    if (!data.length) {
      root.innerHTML =
        '<div class="card panel empty"><div class="big">🚗</div>' +
        "<h3>No trip claims yet</h3>" +
        '<p class="sub">Submit your first trip reimbursement claim.</p>' +
        '<button class="btn btn-primary" data-nav="#newtrip">➕ New Trip Claim</button></div>';
      return;
    }

    root.innerHTML = statusSections(data, tripsTable);
    wireRowClicks(root, data, false, {}, "trip");
  }

  // ==========================================================================
  //  VIEW: NEW TRIP REIMBURSEMENT CLAIM  (matches the Golf Solutions form)
  // ==========================================================================
  function renderNewTrip() {
    const root = $("#view-root");
    const claimItems = ["Parking fees", "Toll charges", "Other"];
    root.innerHTML = `
      <form id="trip-form" class="card panel" style="max-width:820px">
        <h3>Trip Reimbursement Claim</h3>
        <p class="sub">Complete your trip details and attach the map screenshot and receipt.</p>
        <div class="form-grid">
          <label>Name
            <input name="claimant_name" required value="${esc(state.profile.full_name || "")}" />
          </label>
          <label>Date of Trip
            <input name="trip_date" type="date" required />
          </label>
          <label>Vehicle Option
            <select name="vehicle_option" required>
              <option value="" disabled selected>Select…</option>
              <option value="Motorcycle">Motorcycle</option>
              <option value="Car">Car</option>
            </select>
          </label>
          <label>Total Kilometer (Round Trip)
            <input name="total_km" type="number" step="0.1" min="0" placeholder="e.g. 24" />
          </label>
          <label class="full">Trip Purpose
            <input name="trip_purpose" required placeholder="e.g. Site visit to Pondok Indah course" />
          </label>
          <label>Trip value <span class="hint" id="rate-hint">(auto: km × rate)</span>
            <input name="trip_value" type="number" step="0.01" min="0" readonly
                   style="background:#f4f7f5;font-weight:700" placeholder="0" />
          </label>
          <label>Additional fees <span class="hint">(parking, toll, …)</span>
            <input name="additional_fees" type="number" step="0.01" min="0" placeholder="0" />
          </label>
          <div class="full">
            <label>Which items are included in your reimbursement claim? <span class="hint">(select all that apply)</span></label>
            <div class="check-grid" id="claim-items">
              ${claimItems
                .map((it) => `<label><input type="checkbox" name="claim_item" value="${esc(it)}" /> ${esc(it)}</label>`)
                .join("")}
            </div>
            <input name="claim_items_other" placeholder="If 'Other', describe here" style="margin-top:8px" />
          </div>
          <div class="full">
            <label for="map-input">Google Map Screenshots <span class="hint">(required)</span></label>
            <label class="file-drop" id="map-drop">
              <input type="file" id="map-input" name="map_screenshot" multiple accept="image/*,.pdf" />
              <span id="map-label">🗺️ Tap to attach the Google Maps route screenshots</span>
            </label>
            <div class="file-list" id="map-list"></div>
            <small class="hint">Take a screenshot of the route in Google Maps first, then pick it from your photos here. Several legs? Attach one screenshot per leg.</small>
          </div>
          <div class="full">
            <label for="receipt-input">Trip Receipts</label>
            <label class="file-drop" id="receipt-drop">
              <input type="file" id="receipt-input" name="receipt" multiple accept="image/*,.pdf" />
              <span id="receipt-label">📎 Tap to attach the trip receipts (toll / parking / fuel)</span>
            </label>
            <div class="file-list" id="receipt-list"></div>
          </div>
        </div>
        <div class="grand">
          <span>Total claimed <span class="fx-hint" id="trip-breakdown"></span></span>
          <span class="amount" id="trip-total">IDR 0</span>
        </div>
        <div class="modal-actions">
          <button type="submit" class="btn btn-primary">Submit claim</button>
          <button type="button" class="btn btn-ghost" data-nav="#trips">Cancel</button>
        </div>
        <p id="trip-msg" class="msg"></p>
      </form>`;

    wireMultiFile($("#map-input"), $("#map-label"), $("#map-list"), "🗺️ Tap to attach the Google Maps route screenshots");
    wireMultiFile($("#receipt-input"), $("#receipt-label"), $("#receipt-list"), "📎 Tap to attach the trip receipts (toll / parking / fuel)");

    const form = $("#trip-form");
    const recalcTrip = () => {
      const rates = cfg.TRIP_RATE_PER_KM || { Motorcycle: 1500, Car: 3000 };
      const vehicle = form.vehicle_option.value;
      const rate = rates[vehicle];
      const km = Number(form.total_km.value) || 0;
      const tripValue = rate ? Math.round(km * rate) : 0;
      form.trip_value.value = tripValue || "";
      const fees = Number(form.additional_fees.value) || 0;

      $("#rate-hint").textContent = rate
        ? `(${km || 0} km × ${money(rate, "IDR")}/km)`
        : "(choose a vehicle first)";
      $("#trip-total").textContent = money(tripValue + fees, "IDR");
      $("#trip-breakdown").textContent =
        fees > 0 ? `${money(tripValue, "IDR")} trip + ${money(fees, "IDR")} fees` : "";
    };
    ["vehicle_option", "total_km", "additional_fees"].forEach((f) =>
      form[f].addEventListener("input", recalcTrip)
    );
    form.vehicle_option.addEventListener("change", recalcTrip);
    recalcTrip();

    form.addEventListener("submit", submitTrip);
  }

  async function submitTrip(e) {
    e.preventDefault();
    const form = e.target;
    const btn = form.querySelector("button[type=submit]");
    const msg = $("#trip-msg");
    const mapFiles = pickedFiles(form.map_screenshot);
    const receiptFiles = pickedFiles(form.receipt);

    if (!mapFiles.length) {
      msg.textContent = "Attach the Google Maps screenshot of the route — it is required for every trip claim.";
      msg.className = "msg error";
      const box = $("#map-drop");
      box.classList.add("needs-file");
      box.scrollIntoView({ behavior: "smooth", block: "center" });
      setTimeout(() => box.classList.remove("needs-file"), 2500);
      return;
    }

    const big = oversized([...mapFiles, ...receiptFiles]);
    if (big) {
      msg.textContent = `"${big.name}" is over 10 MB — each file must be under 10 MB.`;
      msg.className = "msg error";
      return;
    }

    // recompute from the policy rate rather than trusting the read-only field
    const rates = cfg.TRIP_RATE_PER_KM || { Motorcycle: 1500, Car: 3000 };
    const rate = rates[form.vehicle_option.value] || 0;
    const tripValue = Math.round((Number(form.total_km.value) || 0) * rate);
    const fees = Number(form.additional_fees.value) || 0;
    if (tripValue + fees <= 0) {
      msg.textContent = "Enter the kilometres travelled (or an additional fee) so the claim has a value.";
      msg.className = "msg error";
      return;
    }

    btn.disabled = true;
    msg.className = "msg";
    msg.textContent = "Submitting…";

    try {
      const mapPaths = await uploadAll("trip-files", mapFiles, "map");
      const receiptPaths = await uploadAll("trip-files", receiptFiles, "receipt");

      const items = $$('#trip-form input[name=claim_item]:checked').map((c) => c.value);

      const payload = {
        requester_id: state.user.id,
        claimant_name: form.claimant_name.value.trim(),
        trip_date: form.trip_date.value || null,
        vehicle_option: form.vehicle_option.value || null,
        trip_purpose: form.trip_purpose.value.trim(),
        total_km: form.total_km.value ? Number(form.total_km.value) : null,
        trip_value: tripValue,
        additional_fees: fees,
        amount: tripValue + fees,
        currency: "IDR",
        claim_items: items,
        claim_items_other: form.claim_items_other.value.trim() || null,
        map_screenshot_path: mapPaths[0],
        map_screenshot_paths: mapPaths,
        receipt_path: receiptPaths[0] || null,
        receipt_paths: receiptPaths.length ? receiptPaths : null,
      };

      const { error } = await sb.from("trip_reimbursements").insert(payload);
      if (error) throw error;

      toast("Trip claim submitted ✔");
      location.hash = "#trips";
    } catch (err) {
      msg.textContent = friendlyError(err);
      msg.className = "msg error";
    } finally {
      btn.disabled = false;
    }
  }

  // ==========================================================================
  //  VIEW: MY PETTY CASH
  // ==========================================================================
  async function renderPetty() {
    const root = $("#view-root");
    root.innerHTML = '<div class="loading">Loading your petty cash claims…</div>';

    const { data, error } = await sb
      .from("petty_cash_claims")
      .select("*")
      .eq("requester_id", state.user.id)
      .order("created_at", { ascending: false });

    if (error) { root.innerHTML = errorBox(error.message); return; }

    if (!data.length) {
      root.innerHTML =
        '<div class="card panel empty"><div class="big">🧾</div>' +
        "<h3>No petty cash claims yet</h3>" +
        '<p class="sub">Create a claim and add each expense as a line.</p>' +
        '<button class="btn btn-primary" data-nav="#newpetty">➕ New Petty Cash</button></div>';
      return;
    }

    root.innerHTML = statusSections(data, pettyTable, { amountOf: (r) => r.total_amount });
    wireRowClicks(root, data, false, {}, "petty");
  }

  // ==========================================================================
  //  VIEW: NEW PETTY CASH (multi-line: keterangan, total, picture + grand total)
  // ==========================================================================
  function renderNewPetty() {
    const root = $("#view-root");
    root.innerHTML = `
      <form id="petty-form" class="card panel" style="max-width:900px">
        <h3>Petty Cash Reimbursement</h3>
        <p class="sub">Add each expense as a line — description (keterangan), total, and a photo of the receipt.</p>
        <div class="form-grid">
          <label>Title <span class="hint">(optional)</span>
            <input name="title" placeholder="e.g. Office supplies — week 30" />
          </label>
          <label>Claim date
            <input name="claim_date" type="date" />
          </label>
          <label>Currency
            <select name="currency">
              <option value="IDR" selected>IDR</option>
              <option value="USD">USD</option>
              <option value="SGD">SGD</option>
              <option value="EUR">EUR</option>
            </select>
          </label>
        </div>

        <div class="lines-head"><span>Keterangan</span><span>Total</span><span>Photo</span><span></span></div>
        <div id="lines"></div>
        <button type="button" class="btn btn-ghost btn-sm" id="add-line">➕ Add line</button>

        <div class="grand"><span>Grand total</span><span class="amount" id="grand-total">IDR 0</span></div>

        <div class="modal-actions">
          <button type="submit" class="btn btn-primary">Submit claim</button>
          <button type="button" class="btn btn-ghost" data-nav="#petty">Cancel</button>
        </div>
        <p id="petty-msg" class="msg"></p>
      </form>`;

    $("#add-line").addEventListener("click", () => addPettyLine());
    $('#petty-form select[name=currency]').addEventListener("change", recomputePettyTotal);
    addPettyLine();
    addPettyLine();
    $("#petty-form").addEventListener("submit", submitPetty);
  }

  function addPettyLine() {
    const row = el(`
      <div class="line-row">
        <input type="text" class="ln-ket" placeholder="Description of expense" />
        <input type="number" class="ln-amt" step="0.01" min="0" placeholder="0" />
        <label class="ln-file-btn" title="Attach receipt photos — tap again to add another">📷
          <input type="file" class="ln-file" multiple accept="image/*,.pdf" />
        </label>
        <button type="button" class="ln-del" title="Remove line">✕</button>
        <div class="file-list ln-files"></div>
      </div>`);

    row.querySelector(".ln-amt").addEventListener("input", recomputePettyTotal);
    const fileBtn = row.querySelector(".ln-file-btn");
    wireMultiFile(row.querySelector(".ln-file"), null, row.querySelector(".ln-files"), "", {
      onChange: (files) => {
        fileBtn.classList.toggle("has-file", files.length > 0);
        fileBtn.firstChild.textContent = files.length ? "✓" + (files.length > 1 ? files.length : "") : "📷";
      },
    });
    row.querySelector(".ln-del").addEventListener("click", () => {
      row.remove();
      recomputePettyTotal();
    });

    $("#lines").append(row);
  }

  function recomputePettyTotal() {
    const currency = $('#petty-form select[name=currency]').value;
    let total = 0;
    $$("#lines .ln-amt").forEach((i) => (total += Number(i.value) || 0));
    $("#grand-total").textContent = money(total, currency);
  }

  async function submitPetty(e) {
    e.preventDefault();
    const form = e.target;
    const btn = form.querySelector("button[type=submit]");
    const msg = $("#petty-msg");

    // collect non-empty lines
    const rowEls = $$("#lines .line-row");
    const lines = [];
    for (const row of rowEls) {
      const keterangan = row.querySelector(".ln-ket").value.trim();
      const amountRaw = row.querySelector(".ln-amt").value;
      const files = pickedFiles(row.querySelector(".ln-file"));
      if (!keterangan && !amountRaw && !files.length) continue; // skip blank row
      if (!keterangan) { msg.textContent = "Every line needs a keterangan (description)."; msg.className = "msg error"; return; }
      const big = oversized(files);
      if (big) { msg.textContent = `"${big.name}" is over 10 MB.`; msg.className = "msg error"; return; }
      lines.push({ keterangan, amount: Number(amountRaw) || 0, files });
    }
    if (!lines.length) { msg.textContent = "Add at least one line."; msg.className = "msg error"; return; }

    const currency = form.currency.value;
    const total = lines.reduce((s, l) => s + l.amount, 0);

    btn.disabled = true;
    msg.className = "msg";
    msg.textContent = "Submitting…";

    let claimId = null;
    try {
      // 1) insert header
      const { data: header, error: hErr } = await sb
        .from("petty_cash_claims")
        .insert({
          requester_id: state.user.id,
          title: form.title.value.trim() || null,
          claim_date: form.claim_date.value || null,
          currency,
          total_amount: total,
        })
        .select()
        .single();
      if (hErr) throw hErr;
      claimId = header.id;

      // 2) upload each line's picture, then insert lines
      const lineRows = [];
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        const paths = await uploadAll("petty-cash", l.files, `${claimId}/${i}`);
        lineRows.push({
          claim_id: claimId,
          requester_id: state.user.id,
          keterangan: l.keterangan,
          amount: l.amount,
          picture_path: paths[0] || null,
          picture_paths: paths.length ? paths : null,
          position: i,
        });
      }

      const { error: lErr } = await sb.from("petty_cash_lines").insert(lineRows);
      if (lErr) throw lErr;

      toast("Petty cash claim submitted ✔");
      location.hash = "#petty";
    } catch (err) {
      // best-effort rollback of the header if lines failed
      if (claimId) await sb.from("petty_cash_claims").delete().eq("id", claimId);
      msg.textContent = friendlyError(err);
      msg.className = "msg error";
    } finally {
      btn.disabled = false;
    }
  }

  // ==========================================================================
  //  Shared: user directory (for assignment dropdowns + names)
  // ==========================================================================
  async function loadUsers() {
    if (state.users) return state.users;
    const { data, error } = await sb.from("user_directory").select("*").order("full_name");
    if (error) { toast(friendlyError(error), "error"); return []; }
    state.users = data || [];
    return state.users;
  }
  const userName = (id) => {
    const u = (state.users || []).find((x) => x.id === id);
    return u ? u.full_name || u.email : "—";
  };
  const assigneeSelect = (nameAttr, required = true) =>
    `<select name="${nameAttr}" ${required ? "required" : ""}>
       <option value="" disabled selected>Assign to…</option>
       ${(state.users || [])
         .map((u) => `<option value="${u.id}">${esc(u.full_name || u.email)}</option>`)
         .join("")}
     </select>`;

  // generic item/qty/unit line editor
  function addItemLine(container) {
    const row = el(`
      <div class="ln3-row">
        <input type="text" class="ln-item" placeholder="Item name" />
        <input type="number" class="ln-qty" step="0.01" min="0" placeholder="Qty" />
        <input type="text" class="ln-unit" placeholder="Unit" />
        <button type="button" class="ln-del" title="Remove line">✕</button>
      </div>`);
    row.querySelector(".ln-del").addEventListener("click", () => row.remove());
    container.append(row);
  }
  function collectItemLines(container, msgEl) {
    const lines = [];
    for (const row of $$(".ln3-row", container)) {
      const item = row.querySelector(".ln-item").value.trim();
      const qtyRaw = row.querySelector(".ln-qty").value;
      const unit = row.querySelector(".ln-unit").value.trim();
      if (!item && !qtyRaw) continue;
      if (!item) { msgEl.textContent = "Every line needs an item name."; msgEl.className = "msg error"; return null; }
      const qty = Number(qtyRaw);
      if (!qty || qty <= 0) { msgEl.textContent = `"${item}" needs a quantity.`; msgEl.className = "msg error"; return null; }
      lines.push({ item_name: item, qty, unit: unit || null });
    }
    if (!lines.length) { msgEl.textContent = "Add at least one item."; msgEl.className = "msg error"; return null; }
    return lines;
  }

  // Group a person's own records into collapsible status sections.
  // Pending opens by default (that's what still needs watching).
  function statusSections(rows, tableFn, opts = {}) {
    // "approved" covers two very different states for the person waiting on
    // the money, so it is split: still to be paid, and paid.
    const ORDER = [
      ["pending", "⏳ Pending", true],
      ["approved", "✅ Approved — awaiting payment", false],
      ["paid", "💸 Paid", false],
      ["rejected", "✕ Rejected", false],
      ["cancelled", "⊘ Cancelled", false],
    ];
    const groupOf = (r) => (r.status === "approved" && r.paid_at ? "paid" : r.status);
    const totalOf = (list) => {
      const t = {};
      list.forEach((r) => {
        const cur = (r.currency || "IDR").toUpperCase();
        const amt = Number(opts.amountOf ? opts.amountOf(r) : r.amount) || 0;
        if (amt) t[cur] = (t[cur] || 0) + amt;
      });
      const s = Object.entries(t).map(([c, v]) => money(v, c)).join(" + ");
      return s || "";
    };
    return ORDER.filter(([key]) => rows.some((r) => groupOf(r) === key))
      .map(([key, label, open]) => {
        const group = rows.filter((r) => groupOf(r) === key);
        const sum = totalOf(group);
        return (
          `<details class="batch-sec"${open ? " open" : ""}>` +
          `<summary class="section-h${key === "paid" ? " paid" : ""}">${label} (${group.length})${
            sum ? ` · <b>${sum}</b>` : ""
          }</summary>` +
          tableFn(group, false) +
          `</details>`
        );
      })
      .join("");
  }

  const filterPills = (current, options) =>
    `<div class="toolbar">` +
    options
      .map(
        ([key, label]) =>
          `<button class="filter-pill ${key === current ? "active" : ""}" data-filter="${key}">${label}</button>`
      )
      .join("") +
    `</div>`;

  // ==========================================================================
  //  RECEIVING — part of an order
  //  A receiving is not all-or-nothing: each arrival of goods is recorded as a
  //  delivery (receiving_deliveries + receiving_delivery_lines) and the
  //  receiving stays "partial" until everything has come, or until it is
  //  closed because the rest is not coming. A database trigger keeps
  //  receiving_lines.received_qty and the receiving's status in step.
  //  Needs setup-partial-receiving.sql — until that has been run the app keeps
  //  the old rule: every item ticked, then confirm.
  // ==========================================================================
  async function partialRecvReady() {
    if (state.partialRecv) return true;
    try {
      const { error } = await sb.from("receiving_deliveries").select("id").limit(1);
      state.partialRecv = !error;
    } catch (_e) { state.partialRecv = false; }
    return state.partialRecv;
  }
  const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
  const fmtQty = (n) => String(round2(n));
  // how many of a line have been received so far. Without the received_qty
  // column (script not run yet) a confirmed receiving's ticked lines came in full.
  const recvGot = (r, l) =>
    l.received_qty == null
      ? (r.status === "confirmed" && l.checked ? Number(l.qty) : 0)
      : Number(l.received_qty);
  const recvLeft = (r, l) => Math.max(0, round2(Number(l.qty) - recvGot(r, l)));
  const recvLabel = (r) =>
    r.status === "pending" ? "to check"
    : r.status === "partial" ? "partly received"
    : r.closed_short ? "closed incomplete" : "confirmed";
  const recvBadge = (r) =>
    `<span class="badge ${r.status === "confirmed" && r.closed_short ? "short" : r.status}">${recvLabel(r)}</span>`;

  // Escaped text with every search term wrapped in <mark>.
  const markTerms = (text, terms) => {
    const str = String(text ?? "");
    const low = str.toLowerCase();
    // a few letters change length when lower-cased; skip the highlight then
    if (!terms.length || low.length !== str.length) return esc(str);
    const spans = [];
    terms.forEach((t) => {
      for (let i = low.indexOf(t); i !== -1; i = low.indexOf(t, i + t.length)) spans.push([i, i + t.length]);
    });
    if (!spans.length) return esc(str);
    spans.sort((a, b) => a[0] - b[0]);
    let out = "", at = 0;
    spans.forEach(([from, to]) => {
      if (to <= at) return;
      const start = Math.max(from, at);
      out += esc(str.slice(at, start)) + "<mark>" + esc(str.slice(start, to)) + "</mark>";
      at = to;
    });
    return out + esc(str.slice(at));
  };

  // ---- list search, shared by Receiving and Site Ops Tracking --------------
  const lowerOf = (v) => String(v ?? "").toLowerCase();
  const termsOf = (text) => lowerOf(text).split(/\s+/).filter(Boolean);
  // every word typed has to be somewhere in the row; any order, any field
  const hasAll = (text, ts) => { const t = lowerOf(text); return ts.every((x) => t.includes(x)); };
  const hasAny = (text, ts) => { const t = lowerOf(text); return ts.some((x) => t.includes(x)); };
  // What matched, when it is not something the row already shows: of the
  // words the row itself does not carry, the entries holding the most.
  const matchWhy = (shown, extras, ts) => {
    const seen = lowerOf(shown.join("\n"));
    const need = ts.filter((x) => !seen.includes(x));
    if (!need.length) return "";
    const score = (x) => { const t = lowerOf(x.text); return need.filter((n) => t.includes(n)).length; };
    const best = extras.reduce((m, x) => Math.max(m, score(x)), 0);
    if (!best) return "";
    const bits = extras.filter((x) => score(x) === best);
    return `<div class="match-why">${bits
      .slice(0, 2)
      .map((x) => esc(x.pre || "") + markTerms(x.text, ts))
      .join(" · ")}${bits.length > 2 ? ` · +${bits.length - 2} more` : ""}</div>`;
  };
  // Item names of a lines table, grouped by the record they belong to.
  async function itemNamesBy(table, key) {
    const map = {};
    // PostgREST pages at 1,000 rows
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb.from(table).select(`${key},item_name`).order("id").range(from, from + 999);
      if (error || !data) break;
      data.forEach((l) => (map[l[key]] = map[l[key]] || []).push(l.item_name || ""));
      if (data.length < 1000) break;
    }
    return map;
  }
  const invoiceItems = (p) =>
    Array.isArray(p?.items)
      ? p.items.map((i) => `${i.item_name || ""} ${i.item_code || ""}`.trim()).filter(Boolean)
      : [];
  // The invoices a list of receivings was started from, by id. `known` are the
  // ones already on the page, which are not read again.
  async function linkedInvoices(orders, known = {}) {
    const map = {};
    const ids = [...new Set(orders.map((o) => o.payment_request_id).filter((id) => id && !known[id]))];
    for (let i = 0; i < ids.length; i += 100) {
      const { data } = await sb
        .from("payment_requests").select("id,ref_number,payee_name,items").in("id", ids.slice(i, i + 100));
      (data || []).forEach((p) => (map[p.id] = p));
    }
    return map;
  }
  // A receiving is found by its own number, supplier and items, and by the
  // number, supplier and items of the invoice it was started from (p).
  const recvHit = (r, p, lines, ts) =>
    hasAll([r.ref_number, r.supplier, p?.ref_number, p?.payee_name, ...lines, ...invoiceItems(p)].join("\n"), ts);
  const recvWhy = (r, p, lines, ts) => {
    // the invoice's items only when the receiving's own lines do not explain the match
    const own = [...new Set(lines)];
    const its = own.some((x) => hasAny(x, ts)) ? own : invoiceItems(p);
    return matchWhy([r.ref_number, r.supplier], [
      ...(p && lowerOf(p.ref_number) !== lowerOf(r.ref_number) ? [{ pre: "Invoice no. ", text: p.ref_number }] : []),
      ...(p && lowerOf(p.payee_name) !== lowerOf(r.supplier) ? [{ pre: "Supplier on the invoice: ", text: p.payee_name }] : []),
      ...its.map((text) => ({ text })),
    ], ts);
  };
  // The box sits outside the part of the page that is redrawn, so typing keeps
  // its place. wireSearchBox returns set(text), used by "Clear search".
  const searchBoxHtml = (id, text, placeholder) =>
    `<input id="${id}" class="list-search" placeholder="${esc(placeholder)}" autocomplete="off" value="${esc(text || "")}" />
     <button class="btn btn-ghost btn-sm${text ? "" : " hidden"}" id="${id}-clear">✕ Clear</button>`;
  function wireSearchBox(id, onChange) {
    const box = $("#" + id), clear = $("#" + id + "-clear");
    const set = (text) => {
      if (box.value !== text) box.value = text;
      clear.classList.toggle("hidden", !text);
      onChange(text);
    };
    box.addEventListener("input", () => set(box.value));
    clear.addEventListener("click", () => { set(""); box.focus(); });
    return (text) => { set(text); box.focus(); };
  }
  // matches the chosen filter is hiding, while it still shows some …
  const matchWord = (n) => (n === 1 ? " matches" : "s match");
  const searchMore = (n, noun) =>
    `<p class="search-note">${n} more ${noun}${matchWord(n)} under <b>All</b>. <a href="#" data-show-all>Show ${
      n === 1 ? "it" : "them"}</a></p>`;
  // … and what stands in for the list when a search leaves it empty
  const searchEmpty = (text, noun, elsewhere, loading) => {
    const typed = esc(String(text || "").trim());
    if (elsewhere)
      return '<div class="card panel empty"><div class="big">🔍</div><h3>Nothing in this filter</h3>' +
        `<p class="sub">${elsewhere} ${noun}${matchWord(elsewhere)} “${typed}” under <b>All</b>.</p>` +
        `<button class="btn btn-primary" data-show-all>Show ${elsewhere === 1 ? "it" : "them"}</button></div>`;
    if (loading) return '<div class="loading">Searching…</div>';
    return '<div class="card panel empty"><div class="big">🔍</div><h3>Nothing matches</h3>' +
      `<p class="sub">No ${noun} matches “${typed}”.</p>` +
      '<button class="btn btn-ghost" data-clear-search>Clear search</button></div>';
  };

  // ==========================================================================
  //  VIEW: RECEIVING (list)
  // ==========================================================================
  async function renderReceiving() {
    const root = $("#view-root");
    root.innerHTML = '<div class="loading">Loading receiving orders…</div>';
    await loadUsers();

    const { data, error } = await sb
      .from("receiving_orders")
      .select("*")
      .order("created_at", { ascending: false });
    if (error) { root.innerHTML = errorBox(error.message); return; }

    // approved supplier purchases that have no receiving started yet
    const { data: purchases } = await sb
      .from("payment_requests")
      .select("*")
      .eq("request_type", "supplier")
      .eq("status", "approved")
      .order("reviewed_at", { ascending: false });
    const linked = new Set((data || []).map((o) => o.payment_request_id).filter(Boolean));
    // Purchases marked as "no goods to receive" (service invoices etc.).
    // Tolerate the table not existing yet so a missing migration can't take
    // down the whole Receiving page.
    const { data: dismissals, error: dErr } = await sb
      .from("receiving_dismissals")
      .select("payment_request_id");
    const dismissAvailable = !dErr;
    const dismissed = new Set((dismissals || []).map((d) => d.payment_request_id));
    const notLinked = (purchases || []).filter((p) => !linked.has(p.id));
    const toReceive = notLinked.filter((p) => !dismissed.has(p.id));

    // ---- search: item name, supplier name, invoice / PO number -------------
    // A receiving started from a purchase is also found by that invoice's
    // number and items. Item names, and invoices not already on the page, are
    // read once and only when somebody actually searches.
    const purchById = {};
    (purchases || []).forEach((p) => (purchById[p.id] = p));
    let lineMap = null, lineLoad = null;
    const loadLines = () =>
      lineLoad ||
      (lineLoad = (async () => {
        let names = {};
        try {
          const [n, invoices] = await Promise.all([
            itemNamesBy("receiving_lines", "order_id"), linkedInvoices(data || [], purchById)]);
          names = n;
          Object.assign(purchById, invoices);
        } catch (_) { /* search what is already on the page */ }
        lineMap = names;
      })());
    const linesOf = (r) => (lineMap && lineMap[r.id]) || [];
    const orderHit = (r, ts) => recvHit(r, purchById[r.payment_request_id], linesOf(r), ts);
    const orderWhy = (r, ts) => recvWhy(r, purchById[r.payment_request_id], linesOf(r), ts);
    const purchHit = (p, ts) => hasAll([p.ref_number, p.payee_name, p.title, ...invoiceItems(p)].join("\n"), ts);
    const purchWhy = (p, ts) =>
      matchWhy([p.ref_number, p.payee_name, p.title], invoiceItems(p).map((text) => ({ text })), ts);

    const pillOpts = [["assigned", "Assigned to me"], ["mine", "Created by me"], ["all", "All"]];
    const hidden = notLinked.filter((p) => dismissed.has(p.id));
    const dirNameMap = {};
    (state.users || []).forEach((u) => (dirNameMap[u.id] = u.full_name || u.email));

    // the search box stays put; only the lists under it are redrawn while typing
    root.innerHTML = `
      <div class="toolbar">${searchBoxHtml("recv-search", state.recvSearch, "Search item, supplier or invoice no…")}</div>
      <div id="recv-body"></div>`;
    const body = $("#recv-body");
    const setSearch = wireSearchBox("recv-search", (text) => { state.recvSearch = text; draw(); });

    function draw() {
      const ts = termsOf(state.recvSearch);
      const searching = ts.length > 0;
      // item names are on the lines: fetch them on the first search, then draw again
      if (searching && !lineMap) loadLines().then(() => { if (body.isConnected) draw(); });
      const hl = (v) => markTerms(v, ts);

      const f = state.recvFilter;
      const ready = searching ? toReceive.filter((p) => purchHit(p, ts)) : toReceive;
      const shownHidden = searching ? hidden.filter((p) => purchHit(p, ts)) : hidden;
      const found = searching ? (data || []).filter((r) => orderHit(r, ts)) : data || [];
      const rows = found.filter((r) =>
        f === "assigned" ? r.assigned_to === state.user.id :
        f === "mine" ? r.created_by === state.user.id : true
      );
      // matches the chosen filter is hiding
      const elsewhere = searching ? found.length - rows.length : 0;
      const hiddenLine = (approved) =>
        `${shownHidden.length} ${searching ? "matching " : ""}${approved ? "approved " : ""}purchase${
          shownHidden.length === 1 ? "" : "s"
        } marked as needing no receiving. <a href="#" id="show-dismissed">Show ${shownHidden.length === 1 ? "it" : "them"}</a>`;

      let html = "";
      if (ready.length) {
        html += `<div class="card panel" style="margin-bottom:16px">
          <h3 style="margin:0 0 4px">📦 Approved purchases ready to receive</h3>
          <p class="sub">These supplier payments were approved — start the receiving process when the goods arrive.</p>
          <div class="table-wrap"><table>
            <thead><tr><th>Ref / PO</th><th>Supplier</th><th>Purchase</th><th>Approved</th><th></th></tr></thead>
            <tbody>${ready
              .map(
                (p) => `<tr data-pid="${p.id}">
                  <td>${hl(p.ref_number || "—")}</td>
                  <td>${hl(p.payee_name)}</td>
                  <td>${hl(p.title)}${purchWhy(p, ts)}</td>
                  <td>${fmtDate(p.reviewed_at)}</td>
                  <td style="white-space:nowrap">
                    <button class="btn btn-primary btn-sm start-recv" data-id="${p.id}">📥 Start receiving</button>
                    ${dismissAvailable
                      ? `<button class="btn btn-ghost btn-sm dismiss-recv" data-id="${p.id}" title="No goods to receive — remove from this list">✕</button>`
                      : ""}
                  </td>
                </tr>`
              )
              .join("")}</tbody></table></div>
          ${shownHidden.length ? `<p class="sub" style="margin:10px 0 0">${hiddenLine(false)}</p>` : ""}
        </div>`;
      } else if (shownHidden.length) {
        html += `<div class="card panel" style="margin-bottom:16px">
          <p class="sub" style="margin:0">${hiddenLine(true)}</p>
        </div>`;
      }

      html += filterPills(f, pillOpts);
      if (elsewhere && rows.length) html += searchMore(elsewhere, "receiving order");

      if (rows.length) {
        html += `<div class="card table-wrap"><table>
          <thead><tr><th>Ref / PO</th><th>Supplier</th><th>Site</th><th>Created by</th><th>Assigned to</th><th>Status</th></tr></thead>
          <tbody>${rows
            .map(
              (r) => `<tr data-id="${r.id}">
                <td>${hl(r.ref_number || "—")}</td>
                <td>${hl(r.supplier || "—")}${orderWhy(r, ts)}</td>
                <td>${esc(r.location)}</td>
                <td>${esc(userName(r.created_by))}</td>
                <td>${esc(userName(r.assigned_to))}</td>
                <td>${recvBadge(r)}</td>
              </tr>`
            )
            .join("")}</tbody></table></div>`;
      } else if (searching) {
        html += searchEmpty(state.recvSearch, "receiving order", elsewhere, !lineMap);
      } else {
        html +=
          '<div class="card panel empty"><div class="big">📥</div><h3>Nothing here</h3>' +
          '<p class="sub">No receiving orders in this filter.</p>' +
          '<button class="btn btn-primary" data-nav="#newreceiving">➕ New Receiving</button></div>';
      }
      body.innerHTML = html;

      $$(".filter-pill", body).forEach((p) =>
        p.addEventListener("click", () => { state.recvFilter = p.dataset.filter; draw(); })
      );
      $$("[data-show-all]", body).forEach((b) =>
        b.addEventListener("click", (e) => { e.preventDefault(); state.recvFilter = "all"; draw(); })
      );
      $$("[data-clear-search]", body).forEach((b) => b.addEventListener("click", () => setSearch("")));
      $$("tbody tr[data-id]", body).forEach((tr) =>
        tr.addEventListener("click", () => {
          const r = rows.find((x) => x.id === tr.dataset.id);
          if (r) openReceivingDetail(r);
        })
      );
      $$(".start-recv", body).forEach((b) =>
        b.addEventListener("click", (e) => {
          e.stopPropagation();
          const p = toReceive.find((x) => x.id === b.dataset.id);
          if (!p) return;
          state.prefillReceiving = p;
          location.hash = "#newreceiving";
        })
      );

      // mark a purchase as "no goods to receive" (service invoices, fees, …)
      $$(".dismiss-recv", body).forEach((b) =>
        b.addEventListener("click", async (e) => {
          e.stopPropagation();
          const p = toReceive.find((x) => x.id === b.dataset.id);
          if (!p) return;
          if (!confirm(`Remove "${p.ref_number || p.title}" from the receiving list?\n\nUse this for invoices with no goods to check (services, courier, commission). It can be restored later.`)) return;
          b.disabled = true;
          const { error: dErr } = await sb.from("receiving_dismissals").insert({
            payment_request_id: p.id, dismissed_by: state.user.id,
          });
          if (dErr) { toast(friendlyError(dErr), "error"); b.disabled = false; return; }
          toast("Removed from the receiving list");
          renderReceiving();
        })
      );

      // restore anything previously dismissed
      $("#show-dismissed")?.addEventListener("click", async (e) => {
        e.preventDefault();
        const card = el(`
          <div>
            <div style="display:flex;justify-content:space-between;align-items:start;gap:12px">
              <h3 style="margin:0">Purchases needing no receiving</h3>
              <button class="btn btn-ghost btn-sm" data-close>✕</button>
            </div>
            <p class="sub">These were removed from the receiving list. Restore any that do have goods to check.</p>
            <div class="table-wrap"><table>
              <thead><tr><th>Ref / PO</th><th>Supplier</th><th>Purchase</th><th></th></tr></thead>
              <tbody>${shownHidden
                .map(
                  (p) => `<tr><td>${hl(p.ref_number || "—")}</td><td>${hl(p.payee_name || "—")}</td>
                    <td>${hl(p.title || "")}${purchWhy(p, ts)}</td>
                    <td><button class="btn btn-ghost btn-sm restore-recv" data-id="${p.id}">↩︎ Restore</button></td></tr>`
                )
                .join("")}</tbody></table></div>
          </div>`);
        openModal(card);
        $$(".restore-recv", card).forEach((rb) =>
          rb.addEventListener("click", async () => {
            rb.disabled = true;
            const { error: rErr } = await sb
              .from("receiving_dismissals").delete().eq("payment_request_id", rb.dataset.id);
            if (rErr) { toast(friendlyError(rErr), "error"); rb.disabled = false; return; }
            closeModal();
            toast("Restored to the receiving list");
            renderReceiving();
          })
        );
      });
      // purchase rows open the payment request's detail popup
      $$("tr[data-pid]", body).forEach((tr) =>
        tr.addEventListener("click", (e) => {
          if (e.target.closest(".start-recv, .dismiss-recv")) return;
          const p = toReceive.find((x) => x.id === tr.dataset.pid);
          if (p) openDetail(p, state.profile.role === "admin", dirNameMap, "payment", { hidePrices: true });
        })
      );
    }
    draw();
  }

  // ==========================================================================
  //  VIEW: NEW RECEIVING
  // ==========================================================================
  async function renderNewReceiving() {
    const root = $("#view-root");
    root.innerHTML = '<div class="loading">Loading…</div>';
    await loadUsers();

    root.innerHTML = `
      <form id="recv-form" class="card panel" style="max-width:860px">
        <h3>New Receiving</h3>
        <p class="sub">Register incoming goods, attach the PO / supplier invoice, and assign someone to check them on site.</p>
        <div class="form-grid">
          <label>PO / Invoice number
            <input name="ref_number" placeholder="e.g. PO-2026-0712" />
          </label>
          <label>Supplier
            <input name="supplier" placeholder="Supplier name" />
          </label>
          <label>Receiving site
            <select name="location">${LOCATIONS.map((l) => `<option ${l === "Manhattan" ? "selected" : ""}>${l}</option>`).join("")}</select>
          </label>
          <label>Assign checker
            ${assigneeSelect("assigned_to")}
          </label>
          <label class="full">Notes
            <textarea name="notes" placeholder="Anything the checker should know"></textarea>
          </label>
          <div class="full">
            <label>PO / Invoice attachments</label>
            <label class="file-drop">
              <input type="file" name="attachment" multiple accept="image/*,.pdf" />
              <span id="recv-file-label">📎 Click to attach the PO, supplier invoice, or both</span>
            </label>
            <div class="file-list" id="recv-file-list"></div>
            <button type="button" class="btn btn-ghost btn-sm hidden" id="recv-parse" style="margin-top:8px">✨ Read items from PO</button>
          </div>
        </div>
        <div class="ln3-head"><span>Item</span><span>Qty</span><span>Unit</span><span></span></div>
        <div id="recv-lines"></div>
        <button type="button" class="btn btn-ghost btn-sm" id="recv-add-line">➕ Add item</button>
        <div class="modal-actions">
          <button type="submit" class="btn btn-primary">Create receiving</button>
          <button type="button" class="btn btn-ghost" data-nav="#receiving">Cancel</button>
        </div>
        <p id="recv-msg" class="msg"></p>
      </form>`;

    const linesBox = $("#recv-lines");
    const pre = state.prefillReceiving;
    state.prefillReceiving = null;
    if (pre) {
      const form = $("#recv-form");
      form._prefill = pre;
      form.ref_number.value = pre.ref_number || "";
      form.supplier.value = pre.payee_name || "";
      form.notes.value = `From approved purchase: ${pre.title || ""}`.trim();
      const preItems = Array.isArray(pre.items) ? pre.items : [];
      preItems.forEach((it) => {
        addItemLine(linesBox);
        const row = linesBox.lastElementChild;
        row.querySelector(".ln-item").value = it.item_name || "";
        row.querySelector(".ln-qty").value = it.qty != null && it.qty > 0 ? it.qty : 1;
        if (it.unit) row.querySelector(".ln-unit").value = it.unit;
      });
      if (!preItems.length) { addItemLine(linesBox); addItemLine(linesBox); addItemLine(linesBox); }
      $("#recv-form .sub").textContent = "Started from an approved supplier purchase — check the lines, assign a checker, and create.";
    } else {
      addItemLine(linesBox); addItemLine(linesBox); addItemLine(linesBox);
    }
    $("#recv-add-line").addEventListener("click", () => addItemLine(linesBox));

    const fi = $('#recv-form input[name=attachment]');
    const recvDefault = pre && filesOf(pre, "invoice_path").length
      ? "📎 The purchase's invoice/PO will be attached automatically — or add different files here"
      : "📎 Click to attach the PO, supplier invoice, or both";
    wireMultiFile(fi, $("#recv-file-label"), $("#recv-file-list"), recvDefault, {
      onChange: (files) => {
        $("#recv-parse").classList.toggle("hidden", !files.length);
        $("#recv-parse").textContent = files.length > 1 ? "✨ Read items from the first file" : "✨ Read items from PO";
      },
    });

    $("#recv-parse").addEventListener("click", () => parsePO(pickedFiles(fi)[0], linesBox));

    $("#recv-form").addEventListener("submit", submitReceiving);
  }

  // Read the attached PO/invoice with AI (edge function "parse-po") and
  // pre-fill supplier, ref number and item lines for the user to verify.
  async function parsePO(file, linesBox) {
    const msg = $("#recv-msg");
    const btn = $("#recv-parse");
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) {
      msg.textContent = "File is too large to read automatically (max 8 MB) — type the items manually.";
      msg.className = "msg error";
      return;
    }

    btn.disabled = true;
    const oldLabel = btn.textContent;
    btn.textContent = "✨ Reading PO…";
    msg.className = "msg";
    msg.textContent = "";

    try {
      const parsed = await readDocument(file);

      const form = $("#recv-form");
      if (parsed.supplier && !form.supplier.value.trim()) form.supplier.value = parsed.supplier;
      if (parsed.ref_number && !form.ref_number.value.trim()) form.ref_number.value = parsed.ref_number;

      const items = Array.isArray(parsed.items) ? parsed.items : [];
      if (!items.length) {
        msg.textContent = "No item lines found in this document — type them manually.";
        msg.className = "msg error";
        return;
      }

      // drop empty editor rows, then append the parsed lines
      $$(".ln3-row", linesBox).forEach((row) => {
        const filled = row.querySelector(".ln-item").value.trim() || row.querySelector(".ln-qty").value;
        if (!filled) row.remove();
      });
      items.forEach((it) => {
        addItemLine(linesBox);
        const row = linesBox.lastElementChild;
        row.querySelector(".ln-item").value = it.item_name || "";
        row.querySelector(".ln-qty").value = it.qty != null && it.qty > 0 ? it.qty : 1;
        row.querySelector(".ln-unit").value = it.unit || "";
      });

      msg.textContent = `Read ${items.length} item${items.length === 1 ? "" : "s"} from the PO — please verify before submitting.`;
      msg.className = "msg ok";
      toast(`✨ ${items.length} items read from PO`);
    } catch (err) {
      msg.textContent = friendlyError(err);
      msg.className = "msg error";
    } finally {
      btn.disabled = false;
      btn.textContent = oldLabel;
    }
  }

  async function submitReceiving(e) {
    e.preventDefault();
    const form = e.target;
    const btn = form.querySelector("button[type=submit]");
    const msg = $("#recv-msg");
    const lines = collectItemLines($("#recv-lines"), msg);
    if (!lines) return;
    const files = pickedFiles(form.attachment);
    const big = oversized(files);
    if (big) { msg.textContent = `"${big.name}" is over 10 MB.`; msg.className = "msg error"; return; }

    btn.disabled = true; msg.className = "msg"; msg.textContent = "Creating…";
    let orderId = null;
    try {
      const paths = await uploadAll("receiving-files", files);
      // started from an approved purchase and no new file chosen:
      // carry the purchase's invoice/PO files over so the checker can open them
      if (!paths.length && form._prefill) {
        for (const src of filesOf(form._prefill, "invoice_path")) {
          try {
            const dl = await sb.storage.from("invoices").download(src);
            if (!dl.data) continue;
            const orig = src.split("/").pop().replace(/^\d{13}-/, "");
            const dest = `${state.user.id}/${Date.now()}-${paths.length}-${orig}`;
            const cp = await sb.storage.from("receiving-files").upload(dest, dl.data, { upsert: false });
            if (!cp.error) paths.push(dest);
          } catch { /* attachment copy is best-effort */ }
        }
      }
      const { data: order, error: oErr } = await sb
        .from("receiving_orders")
        .insert({
          created_by: state.user.id,
          ref_number: form.ref_number.value.trim() || null,
          supplier: form.supplier.value.trim() || null,
          location: form.location.value,
          assigned_to: form.assigned_to.value,
          notes: form.notes.value.trim() || null,
          attachment_path: paths[0] || null,
          attachment_paths: paths.length ? paths : null,
          payment_request_id: form._prefill?.id || null,
        })
        .select().single();
      if (oErr) throw oErr;
      orderId = order.id;

      const { error: lErr } = await sb.from("receiving_lines").insert(
        lines.map((l, i) => ({ order_id: orderId, ...l, position: i }))
      );
      if (lErr) throw lErr;

      toast("Receiving created ✔ — assigned to " + userName(form.assigned_to.value));
      state.recvSearch = "";   // an earlier search must not hide the new receiving
      location.hash = "#receiving";
    } catch (err) {
      if (orderId) await sb.from("receiving_orders").delete().eq("id", orderId);
      msg.textContent = friendlyError(err);
      msg.className = "msg error";
    } finally {
      btn.disabled = false;
    }
  }

  // ==========================================================================
  //  RECEIVING DETAIL — checklist + confirm + report
  // ==========================================================================
  async function openReceivingDetail(r) {
    const isAssignee = r.assigned_to === state.user.id;
    const isAdmin = state.profile.role === "admin";
    const isOpen = r.status === "pending" || r.status === "partial";
    const canCheck = (isAssignee || isAdmin) && isOpen;
    const partial = await partialRecvReady();

    const card = el(`
      <div>
        <div style="display:flex;justify-content:space-between;align-items:start;gap:12px">
          <div>
            <h3 style="margin:0 0 4px">📥 ${esc(r.ref_number || "Receiving")}</h3>
            ${recvBadge(r)}
          </div>
          <button class="btn btn-ghost btn-sm" data-close>✕</button>
        </div>
        <div style="margin-top:14px">
          <div class="detail-row"><span class="k">Supplier</span><span class="v">${esc(r.supplier || "—")}</span></div>
          <div class="detail-row"><span class="k">Site</span><span class="v">${esc(r.location)}</span></div>
          <div class="detail-row"><span class="k">Created by</span><span class="v">${esc(userName(r.created_by))}</span></div>
          <div class="detail-row"><span class="k">Assigned checker</span><span class="v">${esc(userName(r.assigned_to))}</span></div>
          ${r.payment_request_id ? '<div class="detail-row"><span class="k">Source</span><span class="v">📦 From approved supplier purchase</span></div>' : ""}
          ${r.notes ? `<div class="detail-row"><span class="k">Notes</span><span class="v">${esc(r.notes)}</span></div>` : ""}
          ${r.status === "confirmed" ? `<div class="detail-row"><span class="k">${r.closed_short ? "Closed with items missing" : "Confirmed"}</span><span class="v">${esc(userName(r.confirmed_by))} · ${fmtDate(r.confirmed_at)}</span></div>` : ""}
        </div>
        <div id="recv-attach" class="chips" style="margin-top:12px"></div>
        <div class="check-progress" id="recv-progress"></div>
        <p class="hint hidden" id="recv-hint" style="margin:0 0 8px"></p>
        <div id="recv-checklist"></div>
        <div id="recv-deliveries"></div>
        <div id="detail-actions" class="modal-actions"></div>
        <p id="detail-msg" class="msg"></p>
      </div>`);
    openModal(card);

    // Documents. The copy taken when the receiving was created is the one any
    // signed-in checker can open; the invoices bucket itself is restricted to
    // whoever filed the purchase and to reviewers. So the copy comes first,
    // and the original is only reached for when there is no copy.
    const docSlot = card.querySelector("#recv-attach");
    const docChip = (label, href) =>
      el(`<a class="btn btn-ghost btn-sm" href="${href}" target="_blank" rel="noopener">${esc(label)}</a>`);

    const attached = filesOf(r, "attachment_path");
    for (const [i, p] of attached.entries()) {
      const { data } = await sb.storage.from("receiving-files").createSignedUrl(p, 300);
      if (data) docSlot.append(docChip(attached.length > 1 ? `📎 PO / invoice ${i + 1} of ${attached.length}` : "📎 View PO / invoice", data.signedUrl));
    }

    if (r.payment_request_id) {
      const { data: pr } = await sb
        .from("payment_requests").select("*").eq("id", r.payment_request_id).maybeSingle();
      if (pr) {
        const invs = attached.length ? [] : filesOf(pr, "invoice_path");
        for (const [i, p] of invs.entries()) {
          const { data: iu } = await sb.storage.from("invoices").createSignedUrl(p, 300);
          if (iu) docSlot.append(docChip(invs.length > 1 ? `🧾 Supplier invoice ${i + 1} of ${invs.length}` : "🧾 View supplier invoice", iu.signedUrl));
        }
        (Array.isArray(pr.drive_invoice_files) ? pr.drive_invoice_files : []).forEach((d) => {
          if (d && d.url) docSlot.append(docChip("📄 " + (d.name || "Invoice in Drive"), d.url));
        });
        const open = el('<button class="btn btn-ghost btn-sm">📦 View purchase details</button>');
        // what was ordered is the checker's business; what it cost is not,
        // unless they also work on the purchasing side
        const seePrices = can("purchasing") || can("approval");
        open.addEventListener("click", () =>
          openDetail(pr, state.profile.role === "admin", {}, "payment", { hidePrices: !seePrices })
        );
        docSlot.append(open);
      } else if (!attached.length) {
        docSlot.append(
          el('<span class="hint">The purchase this came from is not visible to your account — ask an admin for a copy of the invoice.</span>')
        );
      }
    }

    if (!docSlot.children.length) {
      docSlot.append(el('<span class="hint">No invoice or PO attached to this receiving.</span>'));
    }

    // lines
    const { data: lines, error } = await sb
      .from("receiving_lines").select("*").eq("order_id", r.id).order("position");
    if (error) { card.querySelector("#recv-checklist").innerHTML = errorBox(error.message); return; }

    // every arrival of goods recorded so far, oldest first
    let deliveries = [];
    if (partial) {
      const { data: ds } = await sb
        .from("receiving_deliveries").select("*").eq("order_id", r.id).order("received_at");
      deliveries = ds || [];
      if (deliveries.length) {
        const { data: dl } = await sb
          .from("receiving_delivery_lines").select("*").in("delivery_id", deliveries.map((d) => d.id));
        deliveries.forEach((d, i) => {
          d.n = i + 1;
          d.lines = (dl || []).filter((x) => x.delivery_id === d.id);
        });
      }
    }

    const listBox = card.querySelector("#recv-checklist");
    const progress = card.querySelector("#recv-progress");
    const actions = card.querySelector("#detail-actions");
    const msg = card.querySelector("#detail-msg");
    const hint = card.querySelector("#recv-hint");

    const got = (l) => recvGot(r, l);
    const left = (l) => recvLeft(r, l);
    const unitOf = (l) => (l.unit ? " " + l.unit : "");
    // what the checker has counted for the delivery being checked now:
    // everything still outstanding, unless a different number was typed
    const counted = (l) => {
      const c = partial && l.count_qty != null ? round2(l.count_qty) : left(l);
      return c > 0 ? c : 0;
    };
    const openLines = () => lines.filter((l) => left(l) > 0);

    // after anything that changes the receiving: refresh the list behind and
    // show this receiving again as it now stands
    const refresh = async (text) => {
      toast(text);
      route();
      const { data: fresh } = await sb.from("receiving_orders").select("*").eq("id", r.id).maybeSingle();
      if (fresh) openReceivingDetail(fresh); else closeModal();
    };

    let confirmBtn = null;
    const updateProgress = () => {
      const open = openLines();
      const ticked = open.filter((l) => l.checked);
      const full = lines.length - open.length;
      progress.textContent = isOpen
        ? `Checked ${ticked.length} of ${open.length} item${open.length === 1 ? "" : "s"}` +
          (full ? ` · ${full} already received` : "")
        : open.length
          ? `${full} of ${lines.length} items received in full`
          : lines.length === 1 ? "The item was received" : `All ${lines.length} items received`;
      if (!confirmBtn) return;
      const whole = ticked.length === open.length && ticked.every((l) => counted(l) >= left(l));
      confirmBtn.textContent = !partial || !ticked.length || whole ? "✔ Confirm receiving" : "✔ Confirm part received";
      confirmBtn.disabled = partial ? !ticked.length : !whole;
    };

    lines.forEach((l) => {
      const rest = left(l);
      const had = got(l);
      const ordered = Number(l.qty);

      // nothing more to come on this line, or the receiving is closed
      if (rest <= 0 || !isOpen) {
        const full = rest <= 0;
        listBox.append(el(`
          <div class="check-line ${full ? (isOpen ? "got" : "done") : ""}">
            <span class="cl-mark">${full ? "✔" : "✕"}</span>
            <span class="cl-text"><span class="cl-name">${esc(l.item_name)}</span>${
              full ? "" : `<span class="cl-sub">${had > 0 ? `${esc(fmtQty(rest))}${esc(unitOf(l))} not received` : "not received"}</span>`
            }</span>
            <span class="cl-qty">${
              had === ordered
                ? `${esc(fmtQty(ordered))}${esc(unitOf(l))}`
                : `${esc(fmtQty(had))} of ${esc(fmtQty(ordered))}${esc(unitOf(l))}`
            }</span>
          </div>`));
        return;
      }

      const typed = canCheck && partial;
      const row = el(`
        <div class="check-line">
          <label class="cl-main">
            <input type="checkbox" ${canCheck ? "" : "disabled"} />
            <span class="cl-text"><span class="cl-name">${esc(l.item_name)}</span>${
              had > 0 ? `<span class="cl-sub">${esc(fmtQty(had))} of ${esc(fmtQty(ordered))}${esc(unitOf(l))} received earlier</span>` : ""
            }</span>
          </label>
          <span class="cl-qty">${
            typed
              ? `<input type="number" class="cl-count" min="0" step="any" inputmode="decimal" aria-label="How many arrived" /> of ${esc(fmtQty(rest))}${esc(unitOf(l))}`
              : `<span class="cl-static"></span>`
          }</span>
        </div>`);
      const box = row.querySelector("input[type=checkbox]");
      const num = row.querySelector(".cl-count");
      const fixed = row.querySelector(".cl-static");

      const paint = () => {
        const on = !!l.checked;
        box.checked = on;
        row.classList.toggle("done", on);
        row.classList.toggle("short", on && counted(l) < rest);
        if (num) num.value = fmtQty(on ? counted(l) : rest);
        if (fixed) {
          fixed.textContent = on && counted(l) !== rest
            ? `${fmtQty(counted(l))} of ${fmtQty(rest)}${unitOf(l)}`
            : `${fmtQty(rest)}${unitOf(l)}`;
        }
        updateProgress();
      };
      // the tick and the count are saved as the checker goes, so a reload or
      // a second person opening the receiving sees the same progress
      const save = async (checked, count) => {
        const patch = { checked };
        if (partial) patch.count_qty = checked && count !== rest ? count : null;
        const { error: uErr } = await sb.from("receiving_lines").update(patch).eq("id", l.id);
        if (uErr) { toast(friendlyError(uErr), "error"); return; }
        l.checked = checked;
        if (partial) l.count_qty = patch.count_qty;
      };

      if (canCheck) {
        box.addEventListener("change", async () => {
          const v = num ? round2(num.value) : rest;
          await save(box.checked, v > 0 ? v : rest);
          paint();
        });
        if (num) {
          // typing a number ticks the line; zero (or nothing) unticks it
          num.addEventListener("change", async () => {
            const v = round2(num.value);
            if (v > 0) await save(true, v); else await save(false, rest);
            paint();
          });
        }
      }
      listBox.append(row);
      paint();
    });

    if (canCheck) {
      hint.classList.remove("hidden");
      if (partial) {
        hint.textContent = "Tick what has arrived. Where fewer came than ordered, change the number — the receiving stays open for the rest.";
      } else if (isAdmin) {
        hint.textContent = "Receiving part of an order needs the database update setup-partial-receiving.sql. Until it has been run, every item must be ticked before confirming.";
      } else {
        hint.classList.add("hidden");
      }

      confirmBtn = el('<button class="btn btn-success">✔ Confirm receiving</button>');
      confirmBtn.addEventListener("click", async () => {
        const open = openLines();
        const ticked = open.filter((l) => l.checked);
        if (!ticked.length) return;

        // before the database update: all items at once, as it always was
        if (!partial) {
          confirmBtn.disabled = true;
          msg.className = "msg"; msg.textContent = "Confirming…";
          const { error: cErr } = await sb.from("receiving_orders").update({
            status: "confirmed",
            confirmed_by: state.user.id,
            confirmed_at: new Date().toISOString(),
          }).eq("id", r.id);
          if (cErr) { msg.textContent = cErr.message; msg.className = "msg error"; confirmBtn.disabled = false; return; }
          closeModal();
          toast("Receiving confirmed ✔");
          route();
          return;
        }

        const rows = ticked.map((l) => ({ l, qty: counted(l), rest: left(l) })).filter((x) => x.qty > 0);
        if (!rows.length) return;
        const short = rows.filter((x) => x.qty < x.rest);
        const over = rows.filter((x) => x.qty > x.rest);
        const absent = open.filter((l) => !l.checked);
        const remains = short.length + absent.length > 0;

        // anything other than "all of it, exactly" is read back before saving
        if (remains || over.length) {
          const say = (list) => [
            ...list.slice(0, 8).map((x) => ` • ${x.l.item_name} — ${fmtQty(x.qty)} of ${fmtQty(x.rest)}${unitOf(x.l)}`),
            ...(list.length > 8 ? [` • …and ${list.length - 8} more`] : []),
          ];
          const exact = rows.length - short.length - over.length;
          const text = [remains ? "Not everything has arrived. Record what came?" : "Record this delivery?", ""];
          if (exact) text.push(`Arrived in full: ${exact} item${exact === 1 ? "" : "s"}`);
          if (short.length) text.push("Arrived short:", ...say(short));
          if (over.length) text.push("More than ordered:", ...say(over));
          if (absent.length) text.push(`Not arrived: ${absent.length} item${absent.length === 1 ? "" : "s"}`);
          if (remains) text.push("", "The receiving stays open for the rest.");
          if (!confirm(text.join("\n"))) return;
        }

        confirmBtn.disabled = true;
        msg.className = "msg"; msg.textContent = "Saving…";
        let deliveryId = null;
        try {
          const { data: d, error: dErr } = await sb
            .from("receiving_deliveries")
            .insert({ order_id: r.id, received_by: state.user.id })
            .select().single();
          if (dErr) throw dErr;
          deliveryId = d.id;
          const { error: lErr } = await sb.from("receiving_delivery_lines").insert(
            rows.map((x) => ({ delivery_id: d.id, line_id: x.l.id, qty: x.qty }))
          );
          if (lErr) throw lErr;
        } catch (err) {
          // a delivery with no lines would be an empty record: take it back
          if (deliveryId) await sb.from("receiving_deliveries").delete().eq("id", deliveryId);
          msg.textContent = friendlyError(err); msg.className = "msg error";
          confirmBtn.disabled = false;
          return;
        }
        if (remains) { refresh("Delivery recorded — the receiving stays open for the rest"); return; }
        closeModal();
        toast("Receiving confirmed ✔");
        route();
      });
      actions.append(confirmBtn);

      // the supplier will not send the rest
      if (partial && r.status === "partial") {
        const shut = el('<button class="btn btn-ghost">Close — the rest is not coming</button>');
        shut.addEventListener("click", async () => {
          const open = openLines();
          if (open.some((l) => l.checked)) {
            msg.textContent = "Some items are ticked but not confirmed yet — confirm them first, or untick them.";
            msg.className = "msg error";
            return;
          }
          if (!confirm(`Close this receiving with ${open.length} item${open.length === 1 ? "" : "s"} not fully received?\n\nUse this when the supplier will not send the rest. It can be reopened later.`)) return;
          shut.disabled = true;
          const { error: cErr } = await sb.from("receiving_orders").update({
            status: "confirmed",
            closed_short: true,
            confirmed_by: state.user.id,
            confirmed_at: new Date().toISOString(),
          }).eq("id", r.id);
          if (cErr) { msg.textContent = friendlyError(cErr); msg.className = "msg error"; shut.disabled = false; return; }
          refresh("Receiving closed — the missing items are on the report");
        });
        actions.append(shut);
      }
    }

    // closed with items missing, and they turned up after all
    if (partial && r.status === "confirmed" && r.closed_short && (isAssignee || isAdmin)) {
      const again = el('<button class="btn btn-ghost">↩︎ Reopen</button>');
      again.addEventListener("click", async () => {
        again.disabled = true;
        const { error: oErr } = await sb.from("receiving_orders").update({
          status: "partial", closed_short: false, confirmed_by: null, confirmed_at: null,
        }).eq("id", r.id);
        if (oErr) { msg.textContent = friendlyError(oErr); msg.className = "msg error"; again.disabled = false; return; }
        refresh("Receiving reopened");
      });
      actions.append(again);
    }

    if (r.status !== "pending") {
      const printBtn = el('<button class="btn btn-primary">🖨️ Print report</button>');
      printBtn.addEventListener("click", () => printReceivingReport(r, lines));
      actions.append(printBtn);
    }

    if (r.created_by === state.user.id && r.status === "pending") {
      const del = el('<button class="btn btn-danger">Delete</button>');
      del.addEventListener("click", async () => {
        if (!confirm("Delete this receiving order?")) return;
        const { error: dErr } = await sb.from("receiving_orders").delete().eq("id", r.id);
        if (dErr) { toast(friendlyError(dErr), "error"); return; }
        closeModal(); toast("Deleted"); route();
      });
      actions.append(del);
    }

    // each arrival of goods, with its own report for Odoo
    if (deliveries.length) {
      const delBox = card.querySelector("#recv-deliveries");
      delBox.innerHTML =
        '<div class="check-progress">Deliveries recorded</div>' +
        deliveries
          .map((d) => {
            const n = d.lines.length;
            const mayUndo = isAdmin || d.received_by === state.user.id;
            return `<div class="deliv-row" data-id="${d.id}">
              <span><b>Delivery ${d.n}</b> · ${fmtDate(d.received_at)} · ${esc(userName(d.received_by))} · ${n} item${n === 1 ? "" : "s"}</span>
              <span class="dv-act">
                <button class="btn btn-ghost btn-sm dv-print" title="Goods Received Report for this delivery">🖨️ Report</button>
                ${mayUndo ? '<button class="btn btn-ghost btn-sm dv-undo" title="Recorded by mistake — take it back">↩︎ Undo</button>' : ""}
              </span>
            </div>`;
          })
          .join("");
      $$(".deliv-row", delBox).forEach((rowEl) => {
        const d = deliveries.find((x) => x.id === rowEl.dataset.id);
        rowEl.querySelector(".dv-print").addEventListener("click", () =>
          printReceivingReport(r, lines, { delivery: d, deliveries })
        );
        const undo = rowEl.querySelector(".dv-undo");
        if (undo) {
          undo.addEventListener("click", async () => {
            if (!confirm(`Undo delivery ${d.n} of ${fmtDate(d.received_at)}?\n\nIts items go back to "still to receive"${r.status === "confirmed" ? " and the receiving is reopened" : ""}. Use this only when it was recorded by mistake.`)) return;
            undo.disabled = true;
            const { error: uErr } = await sb.from("receiving_deliveries").delete().eq("id", d.id);
            if (uErr) { toast(friendlyError(uErr), "error"); undo.disabled = false; return; }
            refresh("Delivery undone");
          });
        }
      });
    }

    updateProgress();
  }

  // Printable Goods Received Report (for Odoo entry).
  // With opts.delivery it covers that one arrival of goods — what came, and
  // what is still to come after it; without, the receiving as a whole.
  function printReceivingReport(r, lines, opts = {}) {
    const company = cfg.COMPANY_NAME || "Company";
    const today = new Date().toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric" });
    const d = opts.delivery || null;
    const unit = (l) => esc(l.unit || "—");

    let tables, note, checkedBy, when, standing;
    if (d) {
      // totals as they stood once this delivery was in
      const upTo = (opts.deliveries || [d]).filter((x) => x.n <= d.n);
      const sum = (list, id) =>
        list.reduce((t, x) => t + x.lines.filter((y) => y.line_id === id).reduce((u, y) => u + Number(y.qty), 0), 0);
      const here = lines.filter((l) => sum([d], l.id) > 0);
      const toCome = lines.filter((l) => round2(Number(l.qty) - sum(upTo, l.id)) > 0);
      tables = `
        <table>
          <thead><tr><th>#</th><th>Item</th><th class="r">Ordered</th><th class="r">This delivery</th><th class="r">Received so far</th><th>Unit</th></tr></thead>
          <tbody>${here
            .map(
              (l, i) => `<tr><td>${i + 1}</td><td>${esc(l.item_name)}</td>
                <td class="r">${esc(fmtQty(l.qty))}</td><td class="r"><b>${esc(fmtQty(sum([d], l.id)))}</b></td>
                <td class="r">${esc(fmtQty(sum(upTo, l.id)))}</td><td>${unit(l)}</td></tr>`
            )
            .join("")}</tbody>
        </table>` +
        (toCome.length
          ? `<h4>Still to come after this delivery</h4>
        <table>
          <thead><tr><th>#</th><th>Item</th><th class="r">Ordered</th><th class="r">Received so far</th><th class="r">Still to come</th><th>Unit</th></tr></thead>
          <tbody>${toCome
            .map(
              (l, i) => `<tr><td>${i + 1}</td><td>${esc(l.item_name)}</td>
                <td class="r">${esc(fmtQty(l.qty))}</td><td class="r">${esc(fmtQty(sum(upTo, l.id)))}</td>
                <td class="r"><b>${esc(fmtQty(Number(l.qty) - sum(upTo, l.id)))}</b></td><td>${unit(l)}</td></tr>`
            )
            .join("")}</tbody>
        </table>`
          : "");
      note = toCome.length
        ? "The quantities under “This delivery” were physically checked at the receiving site. Use this report for Odoo entry — the items listed as still to come have not arrived."
        : "The quantities under “This delivery” were physically checked at the receiving site. Use this report for Odoo entry. Nothing is still to come.";
      checkedBy = userName(d.received_by);
      when = `Delivery ${d.n} received: <b>${esc(fmtDate(d.received_at))}</b>`;
      standing = toCome.length ? "Partly received" : "Received in full";
    } else {
      const result = (l) => {
        const had = recvGot(r, l);
        const rest = recvLeft(r, l);
        const extra = round2(had - Number(l.qty));
        if (rest <= 0) return extra > 0 ? `✔ received — ${esc(fmtQty(extra))} more than ordered` : "✔ received";
        // still open: the rest may yet arrive; closed: it will not
        if (r.status === "partial") return had > 0 ? `${esc(fmtQty(rest))} still to come` : "not arrived yet";
        return had > 0 ? `${esc(fmtQty(rest))} not received` : "✕ not received";
      };
      const missing = lines.some((l) => recvLeft(r, l) > 0);
      tables = `
        <table>
          <thead><tr><th>#</th><th>Item</th><th class="r">Ordered</th><th class="r">Received</th><th>Unit</th><th>Check result</th></tr></thead>
          <tbody>${lines
            .map(
              (l, i) => `<tr><td>${i + 1}</td><td>${esc(l.item_name)}</td>
                <td class="r">${esc(fmtQty(l.qty))}</td><td class="r"><b>${esc(fmtQty(recvGot(r, l)))}</b></td>
                <td>${unit(l)}</td><td>${result(l)}</td></tr>`
            )
            .join("")}</tbody>
        </table>`;
      note = !missing
        ? "All listed items were physically checked at the receiving site. Use this report for Odoo entry."
        : r.status === "partial"
          ? "The quantities under “Received” were physically checked at the receiving site. The receiving is still open: the rest has not arrived yet."
          : "The quantities under “Received” were physically checked at the receiving site. The receiving was closed with the remaining items not received.";
      checkedBy = userName(r.confirmed_by || r.assigned_to);
      when = r.status === "confirmed"
        ? `${r.closed_short ? "Closed" : "Confirmed"}: <b>${esc(fmtDate(r.confirmed_at))}</b>`
        : `As of: <b>${esc(today)}</b>`;
      standing = r.status === "partial" ? "Partly received" : missing ? "Closed with items missing" : "Received in full";
    }

    const doc = `<!doctype html><html><head><meta charset="utf-8"><title>Goods Received — ${esc(r.ref_number || "")}${d ? ` — delivery ${d.n}` : ""}</title>
      <style>
        :root { color-scheme: light; }
        * { box-sizing: border-box; }
        html, body { background: #fff; }
        body { font-family: -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif; color: #14211b; margin: 32px; }
        .head { display:flex; justify-content:space-between; border-bottom:3px solid #157347; padding-bottom:14px; margin-bottom:20px; }
        .company { font-size:22px; font-weight:800; color:#0f5132; }
        .doc-title { font-size:13px; letter-spacing:.08em; text-transform:uppercase; color:#5f6f68; margin-top:2px; }
        .meta { text-align:right; font-size:12px; color:#5f6f68; }
        .info { display:grid; grid-template-columns:1fr 1fr; gap:6px 24px; font-size:13.5px; background:#e8f5ee; border-radius:10px; padding:14px 16px; margin-bottom:18px; }
        .info b { font-weight:700; }
        table { width:100%; border-collapse:collapse; font-size:13px; }
        th, td { text-align:left; padding:9px 10px; border-bottom:1px solid #e2e8e4; }
        th { background:#f4f7f5; font-size:11px; text-transform:uppercase; letter-spacing:.04em; color:#5f6f68; }
        td.r, th.r { text-align:right; }
        h4 { font-size:13px; margin:26px 0 8px; color:#35443c; }
        .note { margin-top:20px; font-size:12.5px; color:#35443c; }
        .sign { display:flex; gap:60px; margin-top:48px; font-size:12px; color:#5f6f68; }
        .sign .box { flex:1; }
        .sign .line { border-top:1px solid #9aa8a1; margin-top:44px; padding-top:6px; }
        .toolbar { margin-bottom:18px; }
        .btn { font:inherit; font-weight:600; background:#157347; color:#fff; border:0; border-radius:8px; padding:9px 16px; cursor:pointer; }
        @media print { .toolbar { display:none; } body { margin:0; } }
      </style></head><body>
      <div class="toolbar"><button class="btn" onclick="window.print()">🖨️ Print / Save as PDF</button></div>
      <div class="head">
        <div><div class="company">${esc(company)}</div><div class="doc-title">Goods Received Report${d ? ` — Delivery ${d.n}` : ""}</div></div>
        <div class="meta">Printed: ${esc(today)}<br>Ref: ${esc(r.ref_number || "—")}</div>
      </div>
      <div class="info">
        <div>Supplier: <b>${esc(r.supplier || "—")}</b></div>
        <div>Receiving site: <b>${esc(r.location)}</b></div>
        <div>Created by: <b>${esc(userName(r.created_by))}</b></div>
        <div>Checked by: <b>${esc(checkedBy)}</b></div>
        <div>${when}</div>
        <div>Status: <b>${esc(standing)}</b></div>
        ${r.notes ? `<div>Notes: <b>${esc(r.notes)}</b></div>` : ""}
      </div>
      ${tables}
      <div class="note">${esc(note)}</div>
      <div class="sign">
        <div class="box"><div class="line">Checked by — ${esc(checkedBy)}</div></div>
        <div class="box"><div class="line">Approved by</div></div>
      </div>
      <script>window.addEventListener('load',function(){setTimeout(function(){window.print();},250);});<\/script>
      </body></html>`;

    const w = window.open("", "_blank");
    if (!w) { toast("Allow pop-ups for this site to print", "error"); return; }
    w.document.open(); w.document.write(doc); w.document.close();
  }

  // ==========================================================================
  //  VIEW: STORE MOVEMENTS (list)
  // ==========================================================================
  async function renderMovements() {
    const root = $("#view-root");
    root.innerHTML = '<div class="loading">Loading movements…</div>';
    await loadUsers();

    const { data, error } = await sb
      .from("store_movements")
      .select("*")
      .order("created_at", { ascending: false });
    if (error) { root.innerHTML = errorBox(error.message); return; }

    const f = state.movFilter;
    const rows = (data || []).filter((m) =>
      f === "assigned" ? m.assigned_to === state.user.id :
      f === "mine" ? m.created_by === state.user.id : true
    );

    let html = filterPills(f, [["assigned", "Assigned to me"], ["mine", "Created by me"], ["all", "All"]]);

    if (!rows.length) {
      html +=
        '<div class="card panel empty"><div class="big">🔄</div><h3>Nothing here</h3>' +
        '<p class="sub">No store movements in this filter.</p>' +
        '<button class="btn btn-primary" data-nav="#newmovement">➕ New Movement</button></div>';
    } else {
      html += `<div class="card table-wrap"><table>
        <thead><tr><th>Route</th><th>Created by</th><th>Assigned to</th><th>Date</th><th>Status</th></tr></thead>
        <tbody>${rows
          .map(
            (m) => `<tr data-id="${m.id}">
              <td><b>${esc(m.from_location)}</b> → <b>${esc(m.to_location)}</b></td>
              <td>${esc(userName(m.created_by))}</td>
              <td>${esc(userName(m.assigned_to))}</td>
              <td>${fmtDate(m.created_at)}</td>
              <td><span class="badge ${m.status}">${m.status}</span></td>
            </tr>`
          )
          .join("")}</tbody></table></div>`;
    }
    root.innerHTML = html;

    $$(".filter-pill", root).forEach((p) =>
      p.addEventListener("click", () => { state.movFilter = p.dataset.filter; renderMovements(); })
    );
    $$("tbody tr", root).forEach((tr) =>
      tr.addEventListener("click", () => {
        const m = rows.find((x) => x.id === tr.dataset.id);
        if (m) openMovementDetail(m);
      })
    );
  }

  // ==========================================================================
  //  VIEW: NEW MOVEMENT
  // ==========================================================================
  async function renderNewMovement() {
    const root = $("#view-root");
    root.innerHTML = '<div class="loading">Loading…</div>';
    await loadUsers();

    root.innerHTML = `
      <form id="mov-form" class="card panel" style="max-width:860px">
        <h3>New Store Movement</h3>
        <p class="sub">List the items to move, choose the route, and assign who moves them.</p>
        <div class="form-grid">
          <label>From
            <select name="from_location">${LOCATIONS.map((l) => `<option>${l}</option>`).join("")}</select>
          </label>
          <label>To
            <select name="to_location">${LOCATIONS.map((l, i) => `<option ${i === 1 ? "selected" : ""}>${l}</option>`).join("")}</select>
          </label>
          <label>Assign to
            ${assigneeSelect("assigned_to")}
          </label>
          <label>Notes
            <input name="notes" placeholder="Optional" />
          </label>
        </div>
        <div class="ln3-head"><span>Item</span><span>Qty</span><span>Unit</span><span></span></div>
        <div id="mov-lines"></div>
        <button type="button" class="btn btn-ghost btn-sm" id="mov-add-line">➕ Add item</button>
        <div class="modal-actions">
          <button type="submit" class="btn btn-primary">Create movement</button>
          <button type="button" class="btn btn-ghost" data-nav="#movements">Cancel</button>
        </div>
        <p id="mov-msg" class="msg"></p>
      </form>`;

    const linesBox = $("#mov-lines");
    addItemLine(linesBox); addItemLine(linesBox); addItemLine(linesBox);
    $("#mov-add-line").addEventListener("click", () => addItemLine(linesBox));
    $("#mov-form").addEventListener("submit", submitMovement);
  }

  async function submitMovement(e) {
    e.preventDefault();
    const form = e.target;
    const btn = form.querySelector("button[type=submit]");
    const msg = $("#mov-msg");
    if (form.from_location.value === form.to_location.value) {
      msg.textContent = "From and To must be different locations.";
      msg.className = "msg error";
      return;
    }
    const lines = collectItemLines($("#mov-lines"), msg);
    if (!lines) return;

    btn.disabled = true; msg.className = "msg"; msg.textContent = "Creating…";
    let movId = null;
    try {
      const { data: mov, error: mErr } = await sb
        .from("store_movements")
        .insert({
          created_by: state.user.id,
          from_location: form.from_location.value,
          to_location: form.to_location.value,
          assigned_to: form.assigned_to.value,
          notes: form.notes.value.trim() || null,
        })
        .select().single();
      if (mErr) throw mErr;
      movId = mov.id;

      const { error: lErr } = await sb.from("movement_lines").insert(
        lines.map((l, i) => ({ movement_id: movId, ...l, position: i }))
      );
      if (lErr) throw lErr;

      toast("Movement created ✔ — assigned to " + userName(form.assigned_to.value));
      location.hash = "#movements";
    } catch (err) {
      if (movId) await sb.from("store_movements").delete().eq("id", movId);
      msg.textContent = friendlyError(err);
      msg.className = "msg error";
    } finally {
      btn.disabled = false;
    }
  }

  // ==========================================================================
  //  MOVEMENT DETAIL — prepare / complete
  // ==========================================================================
  async function openMovementDetail(m) {
    const isAssignee = m.assigned_to === state.user.id;
    const isAdmin = state.profile.role === "admin";

    const card = el(`
      <div>
        <div style="display:flex;justify-content:space-between;align-items:start;gap:12px">
          <div>
            <h3 style="margin:0 0 4px">🔄 ${esc(m.from_location)} → ${esc(m.to_location)}</h3>
            <span class="badge ${m.status}">${m.status}</span>
          </div>
          <button class="btn btn-ghost btn-sm" data-close>✕</button>
        </div>
        <div style="margin-top:14px">
          <div class="detail-row"><span class="k">Created by</span><span class="v">${esc(userName(m.created_by))}</span></div>
          <div class="detail-row"><span class="k">Assigned to</span><span class="v">${esc(userName(m.assigned_to))}</span></div>
          <div class="detail-row"><span class="k">Created</span><span class="v">${fmtDate(m.created_at)}</span></div>
          ${m.notes ? `<div class="detail-row"><span class="k">Notes</span><span class="v">${esc(m.notes)}</span></div>` : ""}
          ${m.status === "completed" ? `<div class="detail-row"><span class="k">Completed</span><span class="v">${esc(userName(m.completed_by))} · ${fmtDate(m.completed_at)}</span></div>` : ""}
        </div>
        <div id="mov-items" style="margin-top:12px"></div>
        <div id="detail-actions" class="modal-actions"></div>
        <p id="detail-msg" class="msg"></p>
      </div>`);
    openModal(card);

    const { data: lines, error } = await sb
      .from("movement_lines").select("*").eq("movement_id", m.id).order("position");
    const itemsBox = card.querySelector("#mov-items");
    if (error) { itemsBox.innerHTML = errorBox(error.message); return; }
    itemsBox.innerHTML = `<div class="table-wrap"><table>
      <thead><tr><th>#</th><th>Item</th><th>Qty</th><th>Unit</th></tr></thead>
      <tbody>${(lines || [])
        .map((l, i) => `<tr><td>${i + 1}</td><td>${esc(l.item_name)}</td><td class="amount">${esc(l.qty)}</td><td>${esc(l.unit || "—")}</td></tr>`)
        .join("")}</tbody></table></div>`;

    const actions = card.querySelector("#detail-actions");
    const msg = card.querySelector("#detail-msg");

    const setStatus = async (patch, okMsg) => {
      msg.className = "msg"; msg.textContent = "Saving…";
      const { error: uErr } = await sb.from("store_movements").update(patch).eq("id", m.id);
      if (uErr) { msg.textContent = uErr.message; msg.className = "msg error"; return; }
      closeModal(); toast(okMsg); renderMovements();
    };

    if ((isAssignee || isAdmin) && m.status === "pending") {
      const prep = el('<button class="btn btn-ghost">🚚 Start preparing</button>');
      prep.addEventListener("click", () => setStatus({ status: "preparing" }, "Movement in preparation"));
      actions.append(prep);
    }
    if ((isAssignee || isAdmin) && m.status !== "completed") {
      const done = el('<button class="btn btn-success">✔ Complete movement</button>');
      done.addEventListener("click", () =>
        setStatus(
          { status: "completed", completed_by: state.user.id, completed_at: new Date().toISOString() },
          "Movement completed ✔"
        )
      );
      actions.append(done);
    }
    if (m.status === "completed") {
      const printBtn = el('<button class="btn btn-primary">🖨️ Transfer report</button>');
      printBtn.addEventListener("click", () => printMovementReport(m, lines || []));
      actions.append(printBtn);
    }
    if (m.created_by === state.user.id && m.status === "pending") {
      const del = el('<button class="btn btn-danger">Delete</button>');
      del.addEventListener("click", async () => {
        if (!confirm("Delete this movement?")) return;
        const { error: dErr } = await sb.from("store_movements").delete().eq("id", m.id);
        if (dErr) { toast(friendlyError(dErr), "error"); return; }
        closeModal(); toast("Deleted"); renderMovements();
      });
      actions.append(del);
    }
  }

  // Printable Store Transfer Report (for Odoo entry)
  function printMovementReport(m, lines) {
    const company = cfg.COMPANY_NAME || "Company";
    const today = new Date().toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric" });
    const rowsHtml = lines
      .map((l, i) => `<tr><td>${i + 1}</td><td>${esc(l.item_name)}</td><td class="r">${esc(l.qty)}</td><td>${esc(l.unit || "—")}</td></tr>`)
      .join("");

    const doc = `<!doctype html><html><head><meta charset="utf-8"><title>Transfer — ${esc(m.from_location)} to ${esc(m.to_location)}</title>
      <style>
        :root { color-scheme: light; }
        * { box-sizing: border-box; }
        html, body { background: #fff; }
        body { font-family: -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif; color: #14211b; margin: 32px; }
        .head { display:flex; justify-content:space-between; border-bottom:3px solid #157347; padding-bottom:14px; margin-bottom:20px; }
        .company { font-size:22px; font-weight:800; color:#0f5132; }
        .doc-title { font-size:13px; letter-spacing:.08em; text-transform:uppercase; color:#5f6f68; margin-top:2px; }
        .meta { text-align:right; font-size:12px; color:#5f6f68; }
        .route { font-size:20px; font-weight:800; background:#e8f5ee; border-radius:10px; padding:14px 16px; margin-bottom:14px; color:#0f5132; }
        .info { display:grid; grid-template-columns:1fr 1fr; gap:6px 24px; font-size:13.5px; margin-bottom:18px; }
        table { width:100%; border-collapse:collapse; font-size:13px; }
        th, td { text-align:left; padding:9px 10px; border-bottom:1px solid #e2e8e4; }
        th { background:#f4f7f5; font-size:11px; text-transform:uppercase; letter-spacing:.04em; color:#5f6f68; }
        td.r, th.r { text-align:right; }
        .note { margin-top:20px; font-size:12.5px; color:#35443c; }
        .sign { display:flex; gap:60px; margin-top:48px; font-size:12px; color:#5f6f68; }
        .sign .box { flex:1; }
        .sign .line { border-top:1px solid #9aa8a1; margin-top:44px; padding-top:6px; }
        .toolbar { margin-bottom:18px; }
        .btn { font:inherit; font-weight:600; background:#157347; color:#fff; border:0; border-radius:8px; padding:9px 16px; cursor:pointer; }
        @media print { .toolbar { display:none; } body { margin:0; } }
      </style></head><body>
      <div class="toolbar"><button class="btn" onclick="window.print()">🖨️ Print / Save as PDF</button></div>
      <div class="head">
        <div><div class="company">${esc(company)}</div><div class="doc-title">Store Transfer Report</div></div>
        <div class="meta">Printed: ${esc(today)}</div>
      </div>
      <div class="route">${esc(m.from_location)} &nbsp;→&nbsp; ${esc(m.to_location)}</div>
      <div class="info">
        <div>Requested by: <b>${esc(userName(m.created_by))}</b></div>
        <div>Moved by: <b>${esc(userName(m.completed_by || m.assigned_to))}</b></div>
        <div>Created: <b>${esc(fmtDate(m.created_at))}</b></div>
        <div>Completed: <b>${esc(fmtDate(m.completed_at))}</b></div>
        ${m.notes ? `<div>Notes: <b>${esc(m.notes)}</b></div>` : ""}
      </div>
      <table>
        <thead><tr><th>#</th><th>Item</th><th class="r">Qty</th><th>Unit</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
      <div class="note">Transfer completed between the sites above. Use this report for Odoo entry.</div>
      <div class="sign">
        <div class="box"><div class="line">Moved by — ${esc(userName(m.completed_by || m.assigned_to))}</div></div>
        <div class="box"><div class="line">Received at ${esc(m.to_location)}</div></div>
      </div>
      <script>window.addEventListener('load',function(){setTimeout(function(){window.print();},250);});<\/script>
      </body></html>`;

    const w = window.open("", "_blank");
    if (!w) { toast("Allow pop-ups for this site to print", "error"); return; }
    w.document.open(); w.document.write(doc); w.document.close();
  }

  // ==========================================================================
  //  EXPORT: GS Purchasing compilation (CSV, same columns as the spreadsheet)
  // ==========================================================================
  const PURCHASING_COLUMNS = [
    "Invoice No", "Invoice Date", "Supplier", "Buyer", "Payment Terms",
    "Gross Subtotal (Rp)", "Discount (Rp)", "Tax / PPN (Rp)", "Other Fee (Rp)", "Invoice Total (Rp)",
    "Bank Name", "Account Name", "Account Number",
    "Payment Status", "Amount Paid (Rp)", "Payment Date", "Payment Ref / Notes",
  ];

  // Build the two compilation tables once; used by both the CSV export and the
  // Google Sheets sync. Returns { invoiceRows, itemRows } including headers.
  async function buildPurchasingRows(onlyIds) {
    const { data: all, error } = await sb
      .from("payment_requests")
      .select("*")
      .order("invoice_date", { ascending: true, nullsFirst: false });
    if (error) throw new Error(error.message);
    // the Purchasing Book exports what is on screen; the compilation export and
    // the Google sync always send the whole book
    const rows = onlyIds ? (all || []).filter((r) => onlyIds.has(r.id)) : all;
    if (!rows || !rows.length) throw new Error("Nothing to export yet.");

    // payment batches carry the transfer date / reference / fees
    const batchIds = [...new Set(rows.map((r) => r.batch_id).filter(Boolean))];
    const batchMap = {};
    if (batchIds.length) {
      const { data: bts } = await sb.from("disbursement_batches").select("*").in("id", batchIds);
      (bts || []).forEach((b) => (batchMap[b.id] = b));
    }

    const num = (v) => (v == null || v === "" ? "" : Math.round(Number(v) * 100) / 100);
    const lines = [PURCHASING_COLUMNS];

    rows.forEach((r) => {
      const bt = r.batch_id ? batchMap[r.batch_id] : null;
      const cur = (r.currency || "IDR").toUpperCase();
      // the compilation is in Rupiah — convert foreign invoices with the realised
      // rate when we have it, otherwise the estimate; leave blank if neither.
      const rate = cur === "IDR" ? 1 : r.fx_rate_actual || r.fx_rate || null;
      const toIdr = (v) => (v == null || v === "" ? "" : rate ? num(Number(v) * rate) : "");

      const charges = Array.isArray(r.charges) ? r.charges : [];
      const isTax = (n) => /ppn|tax|vat|pajak/i.test(n || "");
      const taxTotal = charges.filter((c) => isTax(c.name)).reduce((s, c) => s + (Number(c.amount) || 0), 0);
      const feeTotal = charges.filter((c) => !isTax(c.name)).reduce((s, c) => s + (Number(c.amount) || 0), 0);

      const itemsSubtotal = (Array.isArray(r.items) ? r.items : []).reduce(
        (s, it) => s + (Number(it.qty) || 1) * (Number(it.unit_price) || 0), 0
      );
      const gross = r.gross_subtotal != null ? r.gross_subtotal : itemsSubtotal || null;
      const discount = r.discount_total != null ? r.discount_total : (r.gross_subtotal != null ? null : 0);

      const status = r.paid_at
        ? "Paid"
        : r.status === "approved" ? "Approved – not yet paid"
        : r.status === "rejected" ? "Rejected"
        : r.status === "cancelled" ? "Cancelled" : "Pending approval";

      const amountPaid = r.paid_at
        ? (r.idr_actual != null ? num(r.idr_actual) : toIdr(r.amount))
        : "";

      const notes = [];
      if (bt?.bank_ref) notes.push("Ref No. " + bt.bank_ref);
      if (bt?.note) notes.push(bt.note);
      if (bt?.fees) notes.push(`Bank fee ${money(bt.fees, bt.currency || "IDR")} (excluded from amount paid)`);
      if (cur !== "IDR") {
        notes.push(
          `Invoice in ${cur} ${money(r.amount, cur)}` +
          (r.fx_rate_actual ? ` — paid at 1 ${cur} = ${Math.round(r.fx_rate_actual).toLocaleString()} IDR`
            : rate ? ` — converted at an estimated 1 ${cur} = ${Math.round(rate).toLocaleString()} IDR` : "")
        );
      }
      if (r.request_type !== "supplier") notes.push("Expense payment (non-supplier)");
      if (r.description) notes.push(r.description.replace(/\s+/g, " ").slice(0, 300));

      lines.push([
        r.ref_number || "",
        r.invoice_date || "",
        r.payee_name || "",
        r.buyer || "",
        r.payment_terms || "",
        toIdr(gross),
        toIdr(discount),
        toIdr(taxTotal || null),
        toIdr(feeTotal || null),
        toIdr(r.amount),
        r.bank_name || "",
        r.bank_account_name || "",
        r.bank_account_number || "",
        status,
        amountPaid,
        bt?.paid_date || (r.paid_at ? String(r.paid_at).slice(0, 10) : ""),
        notes.join(" | "),
      ]);
    });

    // ---- per-item detail (one row per invoice line, incl. charges) ----
    const itemLines = [[
      "Invoice No", "Invoice Date", "Supplier", "Line Type", "Item Code", "Item / Charge",
      "Qty", "Unit", "Unit Price", "Line Total", "Currency",
      "Unit Price (Rp)", "Line Total (Rp)",
      "Landed Unit Price", "Landed Line Total", "Landed Unit Price (Rp)", "Landed Line Total (Rp)",
      "Payment Status", "Payment Date",
    ]];

    rows.forEach((r) => {
      const bt = r.batch_id ? batchMap[r.batch_id] : null;
      const cur = (r.currency || "IDR").toUpperCase();
      const rate = cur === "IDR" ? 1 : r.fx_rate_actual || r.fx_rate || null;
      const status = r.paid_at ? "Paid" : r.status === "approved" ? "Approved – not yet paid"
        : r.status === "rejected" ? "Rejected" : r.status === "cancelled" ? "Cancelled" : "Pending approval";
      const payDate = bt?.paid_date || (r.paid_at ? String(r.paid_at).slice(0, 10) : "");
      const base = [r.ref_number || "", r.invoice_date || "", r.payee_name || ""];

      (Array.isArray(r.items) ? r.items : []).forEach((it) => {
        const qty = Number(it.qty) || 1;
        const price = Number(it.unit_price) || 0;
        // prefer the actual IDR unit price written at payment time
        const idrUnit = it.idr_unit_price != null ? Number(it.idr_unit_price) : rate ? price * rate : null;
        // landed = unit price carrying its share of the invoice's tax/shipping.
        // Convert it with the SAME effective rate the unit price got, so the
        // two rupiah columns can never disagree about the exchange rate.
        const landed = it.landed_unit_price != null ? Number(it.landed_unit_price) : null;
        const lrate = it.idr_unit_price != null && price > 0 ? Number(it.idr_unit_price) / price : rate;
        const idrLanded = landed == null || lrate == null ? null : landed * lrate;
        itemLines.push([
          ...base, "Item", it.item_code && it.item_code !== "N/A" ? it.item_code : "", it.item_name || "",
          qty, it.unit || "", num(price), num(qty * price), cur,
          idrUnit == null ? "" : num(idrUnit),
          idrUnit == null ? "" : num(qty * idrUnit),
          landed == null ? "" : num(landed),
          landed == null ? "" : num(qty * landed),
          idrLanded == null ? "" : num(idrLanded),
          idrLanded == null ? "" : num(qty * idrLanded),
          status, payDate,
        ]);
      });

      (Array.isArray(r.charges) ? r.charges : []).forEach((c) => {
        const amt = Number(c.amount) || 0;
        const idrAmt = c.idr_amount != null ? Number(c.idr_amount) : rate ? amt * rate : null;
        itemLines.push([
          ...base, "Charge", "", c.name || "",
          1, "", num(amt), num(amt), cur,
          idrAmt == null ? "" : num(idrAmt),
          idrAmt == null ? "" : num(idrAmt),
          "", "", "", "",
          status, payDate,
        ]);
      });
    });

    return { invoiceRows: lines, itemRows: itemLines, count: rows.length };
  }

  async function exportPurchasingCsv(onlyIds) {
    toast("Preparing export…");
    try {
      const { invoiceRows, itemRows, count } = await buildPurchasingRows(onlyIds);
      const stamp = new Date().toISOString().slice(0, 10);
      const tag = onlyIds ? "_filtered" : "";
      downloadCsv(`GS_Purchasing_invoices${tag}_${stamp}.csv`, invoiceRows);
      setTimeout(() => downloadCsv(`GS_Purchasing_items${tag}_${stamp}.csv`, itemRows), 600);
      toast(
        `Exported ${count} invoice(s) and ${itemLineCount(itemRows)} item line(s)` +
        (onlyIds ? " from the current filter" : "") + " ✔"
      );
    } catch (e) {
      toast(e.message || "Export failed", "error");
    }
  }

  // rows minus the header, and minus the charge rows — charges are not items
  const itemLineCount = (itemRows) =>
    itemRows.slice(1).filter((r) => r[3] === "Item").length;

  // ==========================================================================
  //  GOOGLE SYNC — writes the compilation into the Sheet, files into Drive
  // ==========================================================================
  const googleSyncOn = () => !!(cfg.GOOGLE_SYNC_ENABLED && cfg.GOOGLE_SHEET_ID);

  async function callGoogleSync(payload) {
    const { data, error } = await sb.functions.invoke(cfg.GOOGLE_SYNC_FUNCTION || "gs-sync", { body: payload });
    if (error) {
      let detail = "";
      try { detail = (await error.context?.json())?.error || ""; } catch { /* ignore */ }
      throw new Error(detail || "Google sync is unavailable — is the gs-sync function deployed?");
    }
    if (data?.error) throw new Error(data.error);
    return data;
  }

  async function syncToGoogleSheet({ silent = false } = {}) {
    if (!googleSyncOn()) {
      if (!silent) toast("Google sync is turned off in config.js", "error");
      return;
    }
    try {
      if (!silent) toast("Syncing to Google Sheets…");
      const { invoiceRows, itemRows, count } = await buildPurchasingRows();
      await callGoogleSync({
        action: "sheet",
        spreadsheetId: cfg.GOOGLE_SHEET_ID,
        tabs: [
          { name: cfg.GOOGLE_SHEET_TAB_INVOICES || "App Invoice Summary", rows: invoiceRows },
          { name: cfg.GOOGLE_SHEET_TAB_ITEMS || "App Item Detail", rows: itemRows },
        ],
      });
      if (!silent) toast(`Synced ${count} invoice(s) to Google Sheets ✔`);
    } catch (e) {
      // never block the app on a sync problem
      toast("Google sync: " + (e.message || "failed"), "error");
    }
  }

  // ---- attachments: every picker takes several files ----------------------
  // The files a picker has collected so far. Picks add to the set (so a phone
  // can take one photo after another) and a chip's ✕ removes one, which the
  // input element's own FileList cannot do.
  function pickedFiles(input) {
    return (input && input._files) || [];
  }

  // Wire a file input to collect many files. A chip per file (name, size, a
  // thumbnail for images, a remove button) is rendered into listEl; labelEl,
  // when given, shows the count or defaultText. opts.onChange(files) runs
  // after every change.
  function wireMultiFile(input, labelEl, listEl, defaultText, opts = {}) {
    input.multiple = true;
    input._files = [];
    const sizeOf = (f) => {
      const kb = Math.round(f.size / 1024);
      return kb >= 1024 ? (kb / 1024).toFixed(1) + " MB" : kb + " KB";
    };
    const render = () => {
      const files = input._files;
      const drop = input.closest(".file-drop");
      if (drop) drop.classList.toggle("has-file", files.length > 0);
      if (labelEl) {
        labelEl.innerHTML = files.length
          ? `<span class="file-name">✅ ${files.length} file${files.length === 1 ? "" : "s"} attached</span> — tap to add more`
          : defaultText;
      }
      $$("img.file-thumb", listEl).forEach((img) => URL.revokeObjectURL(img.src));
      listEl.innerHTML = "";
      files.forEach((f, i) => {
        const isImage = (f.type || "").startsWith("image/");
        const chip = el(`<div class="file-chip">
          ${isImage ? '<img class="file-thumb" alt="" />' : `<span class="file-ico">${/\.pdf$/i.test(f.name) ? "📄" : "📎"}</span>`}
          <span class="file-chip-name" title="${esc(f.name)}">${esc(f.name)}</span>
          <span class="file-chip-size">${sizeOf(f)}</span>
          <button type="button" class="file-chip-del" title="Remove" aria-label="Remove ${esc(f.name)}">✕</button>
        </div>`);
        const img = chip.querySelector("img");
        if (img) img.src = URL.createObjectURL(f);
        chip.querySelector(".file-chip-del").addEventListener("click", (e) => {
          e.preventDefault();
          input._files.splice(i, 1);
          render();
          if (opts.onChange) opts.onChange(input._files);
        });
        listEl.append(chip);
      });
    };
    input.addEventListener("change", () => {
      for (const f of input.files) {
        const dup = input._files.some((g) => g.name === f.name && g.size === f.size && g.lastModified === f.lastModified);
        if (!dup) input._files.push(f);
      }
      input.value = ""; // so the same file can be picked again after a remove
      render();
      if (opts.onChange) opts.onChange(input._files);
    });
    render();
  }

  // The first file over 10 MB, or null. Every bucket caps files at 10 MB.
  function oversized(files) {
    return files.find((f) => f.size > 10 * 1024 * 1024) || null;
  }

  // Upload every picked file to a bucket under the signed-in user's folder
  // (the storage policies key on that folder). Returns the paths in order.
  async function uploadAll(bucket, files, tag) {
    const paths = [];
    for (const file of files) {
      const safe = file.name.replace(/[^\w.\-]+/g, "_").slice(-50);
      const path = `${state.user.id}/${tag ? tag + "-" : ""}${Date.now()}-${paths.length}-${safe}`;
      const up = await sb.storage.from(bucket).upload(path, file, { cacheControl: "3600", upsert: false });
      if (up.error) throw up.error;
      paths.push(path);
    }
    return paths;
  }

  // Every file stored under one column. The first lives in the original
  // single-path column, the whole list in the *_paths array that came later,
  // so rows saved before the array existed still show their one file.
  function filesOf(r, col) {
    const more = Array.isArray(r[col + "s"]) ? r[col + "s"] : [];
    return [...new Set([r[col], ...more].filter(Boolean))];
  }

  // The original file name behind a storage path (the upload prefix removed).
  function fileLabel(path) {
    const base = String(path || "").split("/").pop().replace(/^(?:[a-z0-9]+-)?\d{13}-(?:\d+-)?/, "");
    return base.length > 34 ? base.slice(0, 32) + "…" : base;
  }

  // Link descriptors for every file under a column: the single label when
  // there is one file, "<plural> 1 of n" when there are several.
  function fileLinks(r, col, bucket, single, plural) {
    const paths = filesOf(r, col);
    return paths.map((path, i) => ({
      bucket,
      path,
      label: paths.length > 1 ? `${plural} ${i + 1} of ${paths.length}` : single,
      title: fileLabel(path),
    }));
  }

  // Upload one attachment into the Drive folder (best effort, non-blocking).
  async function syncFileToDrive(file, filename) {
    if (!googleSyncOn() || !cfg.GOOGLE_DRIVE_FOLDER_ID || !file) return;
    try {
      const b64 = await new Promise((res, rej) => {
        const rd = new FileReader();
        rd.onload = () => res(String(rd.result).split(",")[1]);
        rd.onerror = rej;
        rd.readAsDataURL(file);
      });
      await callGoogleSync({
        action: "file",
        folderId: cfg.GOOGLE_DRIVE_FOLDER_ID,
        filename,
        mimeType: file.type || "application/octet-stream",
        data: b64,
      });
    } catch (e) {
      toast("Drive upload: " + (e.message || "failed"), "error");
    }
  }

  const safeName = (s) => String(s || "").replace(/[\\/:*?"<>|]+/g, "-").replace(/\s+/g, " ").trim().slice(0, 80);

  function downloadCsv(filename, lines) {
    const csv = lines
      .map((row) => row.map((c) => `"${String(c ?? "").replace(/"/g, '""')}"`).join(","))
      .join("\r\n");
    const blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  // ==========================================================================
  //  VIEW: PURCHASING BOOK (admin) — the searchable replacement for the sheet
  // ==========================================================================
  async function renderPurchasing() {
    const root = $("#view-root");
    if (!state.purchAll) {
      root.innerHTML = '<div class="loading">Loading the purchasing book…</div>';
      const { data, error } = await sb
        .from("payment_requests")
        .select("*")
        .order("invoice_date", { ascending: false, nullsFirst: false })
        .order("created_at", { ascending: false });
      if (error) { root.innerHTML = errorBox(error.message); return; }
      state.purchAll = data || [];
    }

    const q = (state.purchSearch || "").trim().toLowerCase();
    const f = state.purchFilter || "all";
    // editing writes to payment_requests, which the database only allows to
    // reviewers — don't offer a pencil that would fail on save
    const canEdit = can("approval");

    // value in IDR: what was actually paid, else the invoice/estimate
    const idrOf = (r) => {
      if (r.idr_actual != null) return Number(r.idr_actual);
      if ((r.currency || "IDR") === "IDR") return Number(r.amount || 0);
      if (r.idr_estimate != null) return Number(r.idr_estimate);
      return null;
    };
    // the invoice's own date, falling back to when it was entered
    const dateOf = (r) => r.invoice_date || String(r.created_at || "").slice(0, 10);

    const matches = (r) => {
      if (f === "paid" && !r.paid_at) return false;
      if (f === "unpaid" && (r.paid_at || r.status !== "approved")) return false;
      if (f === "pending" && r.status !== "pending") return false;
      if (f === "cancelled" && r.status !== "cancelled") return false;
      if (state.purchSupplier && (r.payee_name || "") !== state.purchSupplier) return false;
      if (state.purchCurrency && (r.currency || "IDR") !== state.purchCurrency) return false;
      if (state.purchFrom && dateOf(r) < state.purchFrom) return false;
      if (state.purchTo && dateOf(r) > state.purchTo) return false;
      if (!inPaidRange(paidDayOf(r), state.purchPaidFrom, state.purchPaidTo)) return false;
      if (!q) return true;
      const hay = [
        r.ref_number, r.payee_name, r.title, r.buyer, r.description,
        r.bank_name, r.bank_account_number, r.payment_terms,
        ...(Array.isArray(r.items) ? r.items.map((i) => `${i.item_name} ${i.item_code || ""}`) : []),
      ].join(" ").toLowerCase();
      return hay.includes(q);
    };

    const rows = state.purchAll.filter(matches);

    // ---- sorting: click a column header to sort by it ----------------------
    const SORTS = {
      ref: (r) => (r.ref_number || "").toLowerCase(),
      date: (r) => dateOf(r) || "",
      supplier: (r) => (r.payee_name || "").toLowerCase(),
      // blanks sort last whichever way round, so they never top the list
      amount: (r) => (idrOf(r) == null ? -1 : idrOf(r)),
      status: (r) => r.status || "",
      paid: (r) => r.paid_at || "",
    };
    const sort = state.purchSort || { key: "date", dir: "desc" };
    const sortKey = SORTS[sort.key] ? sort.key : "date";
    const sortVal = SORTS[sortKey];
    const dir = sort.dir === "asc" ? 1 : -1;
    rows.sort((a, b) => {
      const va = sortVal(a), vb = sortVal(b);
      if (va < vb) return -dir;
      if (va > vb) return dir;
      return 0;
    });

    const totalIdr = rows.reduce((s, r) => s + (idrOf(r) || 0), 0);
    const unknown = rows.filter((r) => idrOf(r) == null).length;
    const paidCount = rows.filter((r) => r.paid_at).length;
    // foreign rows not yet repriced contribute an estimated IDR to the total
    const estimatedCount = rows.filter(
      (r) => (r.currency || "IDR") !== "IDR" && r.idr_actual == null && idrOf(r) != null
    ).length;

    // paid foreign invoices still carrying only an estimate — what the
    // "reprice paid invoices" button exists to clear up. Counted over the whole
    // book, not the filtered view, because that is what the button acts on.
    const needReprice = state.purchAll.filter(
      (r) => r.paid_at && (r.currency || "IDR") !== "IDR" && r.idr_actual == null && Number(r.amount) > 0
    ).length;

    const pill = (key, label) =>
      `<button class="filter-pill ${f === key ? "active" : ""}" data-filter="${key}">${label}</button>`;
    const th = (key, label, cls = "") =>
      `<th class="sortable ${cls}${sortKey === key ? " sorted" : ""}" data-sort="${key}">${label}<span class="sort-caret">${
        sortKey === key ? (sort.dir === "asc" ? "▲" : "▼") : "↕"
      }</span></th>`;

    const suppliers = [...new Set(state.purchAll.map((r) => r.payee_name).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b));
    const currencies = [...new Set(state.purchAll.map((r) => r.currency || "IDR"))].sort();
    const opt = (v, cur, label) =>
      `<option value="${esc(v)}"${cur === v ? " selected" : ""}>${esc(label != null ? label : v)}</option>`;
    const filtered =
      state.purchSupplier || state.purchCurrency || state.purchFrom || state.purchTo ||
      state.purchPaidFrom || state.purchPaidTo;

    root.innerHTML = `
      <div class="toolbar">
        <input id="purch-search" placeholder="Search invoice no, supplier, item, note…"
               value="${esc(state.purchSearch || "")}" style="max-width:340px" />
        ${pill("all", "All")}${pill("paid", "Paid")}${pill("unpaid", "Approved – unpaid")}${pill("pending", "Pending")}${pill("cancelled", "Cancelled")}
        <span class="spacer"></span>
        ${
          canEdit
            ? `<button class="btn btn-ghost btn-sm" id="purch-reprice"${
                needReprice ? "" : " disabled"
              }>💱 Reprice paid invoices${needReprice ? ` (${needReprice})` : ""}</button>`
            : ""
        }
        <button class="btn btn-ghost btn-sm" id="purch-refresh">↻ Refresh</button>
      </div>
      <div class="toolbar filters">
        <select id="purch-supplier" title="Supplier">
          ${opt("", state.purchSupplier, "All suppliers")}${suppliers.map((s) => opt(s, state.purchSupplier)).join("")}
        </select>
        <select id="purch-currency" title="Currency">
          ${opt("", state.purchCurrency, "All currencies")}${currencies.map((c) => opt(c, state.purchCurrency)).join("")}
        </select>
        <span class="range-pair"><label class="daterange">Invoice date from
          <input type="date" id="purch-from" value="${esc(state.purchFrom || "")}" /></label>
        <label class="daterange">to
          <input type="date" id="purch-to" value="${esc(state.purchTo || "")}" /></label></span>
        <span class="range-pair"><label class="daterange" title="The day the invoice was settled — the date in the Paid column">Paid from
          <input type="date" id="purch-paid-from" value="${esc(state.purchPaidFrom || "")}" /></label>
        <label class="daterange">to
          <input type="date" id="purch-paid-to" value="${esc(state.purchPaidTo || "")}" /></label></span>
        ${filtered ? '<button class="btn btn-ghost btn-sm" id="purch-clear">✕ Clear filters</button>' : ""}
      </div>
      ${actionRow("purch", rows.length, state.purchAll.length, filtered || q || f !== "all", [
        ["purch-report", "🖨️ Report"],
        ["purch-export", "⬇️ Export CSV"],
        ["purch-zip", "📦 Download invoices"],
      ])}
      <div class="grand" style="margin-top:0">
        <span>${rows.length} invoice${rows.length === 1 ? "" : "s"} · ${paidCount} paid${
          estimatedCount ? ` · <span class="fx-hint">incl. ${estimatedCount} estimated</span>` : ""
        }${unknown ? ` · <span class="fx-hint">${unknown} without an IDR value</span>` : ""}</span>
        <span class="amount">${money(totalIdr, "IDR")}${
          estimatedCount ? '<div class="fx-hint" style="text-align:right">estimated where unpaid</div>' : ""
        }</span>
      </div>
      ${
        rows.length
          ? `<div class="card table-wrap" style="margin-top:14px"><table>
              <thead><tr>${th("ref", "Invoice no")}${th("date", "Date")}${th("supplier", "Supplier")}${th(
                "amount", "Amount", "amount"
              )}${th("status", "Status")}${th("paid", "Paid")}${canEdit ? "<th></th>" : ""}</tr></thead>
              <tbody>${rows
                .map((r) => {
                  const idr = idrOf(r);
                  const foreign = (r.currency || "IDR") !== "IDR";
                  // an estimate, not a settled figure: foreign and not yet repriced
                  const estimated = foreign && r.idr_actual == null;
                  const nFiles = filesOf(r, "invoice_path").length;
                  const docs =
                    (Array.isArray(r.drive_invoice_files) && r.drive_invoice_files.length ? "📄" : "") +
                    (Array.isArray(r.drive_payment_files) && r.drive_payment_files.length ? "🧾" : "") +
                    (nFiles ? "📎" + (nFiles > 1 ? nFiles : "") : "");
                  return `<tr data-id="${r.id}">
                    <td>${esc(r.ref_number || "—")}${docs ? ` <span title="documents attached">${docs}</span>` : ""}</td>
                    <td>${fmtDate(r.invoice_date || r.created_at)}</td>
                    <td>${esc(r.payee_name || "—")}${
                      r.request_type !== "supplier" ? ' <span class="type-tag">expense</span>' : ""
                    }</td>
                    <td class="amount">${
                      estimated
                        // not settled yet: the foreign amount is the real figure,
                        // the IDR underneath is only an estimate for totalling
                        ? `${money(r.amount, r.currency)}<div class="paytiny">${
                            idr != null ? "≈ " + money(idr, "IDR") + " est." : "no IDR estimate"
                          }</div>`
                        : `${idr != null ? money(idr, "IDR") : "—"}${
                            foreign ? `<div class="paytiny">${money(r.amount, r.currency)} paid</div>` : ""
                          }`
                    }</td>
                    <td><span class="badge ${r.status}">${r.status}</span></td>
                    <td>${r.paid_at ? fmtDate(r.paid_at) : '<span class="paytiny">—</span>'}</td>
                    ${canEdit ? '<td class="row-edit"><button class="btn btn-ghost btn-sm" data-edit title="Edit this invoice">✏️</button></td>' : ""}
                  </tr>`;
                })
                .join("")}</tbody></table></div>`
          : '<div class="card panel empty"><div class="big">🔍</div><h3>Nothing matches</h3><p class="sub">Try a different search or filter.</p></div>'
      }`;

    const search = $("#purch-search");
    let t;
    search.addEventListener("input", () => {
      clearTimeout(t);
      t = setTimeout(() => {
        state.purchSearch = search.value;
        renderPurchasing();
        const s = $("#purch-search");
        if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); }
      }, 250);
    });
    $$(".filter-pill", root).forEach((p) =>
      p.addEventListener("click", () => { state.purchFilter = p.dataset.filter; renderPurchasing(); })
    );
    $$("th.sortable", root).forEach((h) =>
      h.addEventListener("click", () => {
        const key = h.dataset.sort;
        // same column again flips the direction; a new column starts on the
        // reading people expect — newest / largest / A–Z
        state.purchSort =
          sortKey === key
            ? { key, dir: sort.dir === "asc" ? "desc" : "asc" }
            : { key, dir: key === "date" || key === "amount" || key === "paid" ? "desc" : "asc" };
        renderPurchasing();
      })
    );
    const setFilter = (id, prop) =>
      $("#" + id)?.addEventListener("change", (e) => { state[prop] = e.target.value; renderPurchasing(); });
    setFilter("purch-supplier", "purchSupplier");
    setFilter("purch-currency", "purchCurrency");
    setFilter("purch-from", "purchFrom");
    setFilter("purch-to", "purchTo");
    setFilter("purch-paid-from", "purchPaidFrom");
    setFilter("purch-paid-to", "purchPaidTo");
    $("#purch-clear")?.addEventListener("click", () => {
      state.purchSupplier = state.purchCurrency = state.purchFrom = state.purchTo = "";
      state.purchPaidFrom = state.purchPaidTo = "";
      renderPurchasing();
    });
    $("#purch-refresh").addEventListener("click", () => { state.purchAll = null; state.expAll = null; renderPurchasing(); });
    $("#purch-export").addEventListener("click", () =>
      exportPurchasingCsv(rows.length === state.purchAll.length ? null : new Set(rows.map((r) => r.id)))
    );
    $("#purch-reprice")?.addEventListener("click", () => repriceAllPaid($("#purch-reprice")));
    $("#purch-zip")?.addEventListener("click", () => downloadInvoicesZip(rows, $("#purch-zip")));
    $("#purch-report")?.addEventListener("click", () => printPurchasingReport(rows));
    $$("tbody tr", root).forEach((tr) =>
      tr.addEventListener("click", (e) => {
        const r = rows.find((x) => x.id === tr.dataset.id);
        if (!r) return;
        if (e.target.closest("[data-edit]")) openEditInvoice(r);
        else openDetail(r, true, {}, "payment");
      })
    );
  }

  // The row that sits under the filters on the Purchasing Book and the Expense
  // Tracker: every button in it acts on the filtered list, and the row says so
  // with the count, so nobody exports the whole book when they meant a month.
  function actionRow(prefix, shown, total, narrowed, buttons) {
    const what = shown === 1 ? "item" : "items";
    return `
      <div class="toolbar actions" id="${prefix}-actions">
        <span class="fx-hint">${
          narrowed
            ? `Report and exports cover the <b>${shown}</b> ${what} that match the filters (of ${total})`
            : `Report and exports cover all <b>${shown}</b> ${what}`
        }</span>
        <span class="spacer"></span>
        ${buttons.map(([id, label]) => `<button class="btn btn-ghost btn-sm" id="${id}"${shown ? "" : " disabled"}>${label} (${shown})</button>`).join("")}
      </div>`;
  }

  // Printable report of the filtered Purchasing Book: totals by supplier, by
  // month and by status, then the invoices. Rupiah throughout — the realised
  // figure where an invoice is paid, the estimate where it is not.
  function printPurchasingReport(rows) {
    if (!rows.length) { toast("Nothing to report", "error"); return; }
    const idrOf = (r) => {
      if (r.idr_actual != null) return Number(r.idr_actual);
      if ((r.currency || "IDR") === "IDR") return Number(r.amount || 0);
      if (r.idr_estimate != null) return Number(r.idr_estimate);
      return null;
    };
    const stateOf = (r) => r.paid_at ? "Paid" : r.status === "approved" ? "Approved – not yet paid"
      : r.status === "rejected" ? "Rejected" : r.status === "cancelled" ? "Cancelled" : "Pending approval";
    const dateOf = (r) => r.invoice_date || String(r.created_at || "").slice(0, 10);
    const company = cfg.COMPANY_NAME || "Company";
    const today = new Date().toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric" });
    const preparedBy = state.profile.full_name || state.profile.email || "";
    const period = reportPeriod(state.purchFrom, state.purchTo, state.purchPaidFrom, state.purchPaidTo, "Invoiced");
    const FILTER_LABEL = { all: "all statuses", paid: "paid", unpaid: "approved – unpaid", pending: "pending", cancelled: "cancelled" };
    const scope = [
      state.purchSupplier || "all suppliers",
      state.purchCurrency || "all currencies",
      FILTER_LABEL[state.purchFilter || "all"],
      state.purchSearch ? `matching “${state.purchSearch}”` : "",
    ].filter(Boolean).join(" · ");

    const total = rows.reduce((s, r) => s + (idrOf(r) || 0), 0);
    const unknown = rows.filter((r) => idrOf(r) == null).length;
    const estimated = rows.filter((r) => (r.currency || "IDR") !== "IDR" && r.idr_actual == null && idrOf(r) != null).length;
    const group = (keyOf, labelOf) => {
      const m = new Map();
      rows.forEach((r) => {
        const k = keyOf(r);
        const g = m.get(k) || { label: labelOf(r), n: 0, idr: 0, unknown: 0 };
        g.n++; const v = idrOf(r); if (v == null) g.unknown++; else g.idr += v;
        m.set(k, g);
      });
      return [...m.values()].sort((a, b) => b.idr - a.idr);
    };
    const bySupplier = group((r) => (r.payee_name || "—").trim().toLowerCase(), (r) => r.payee_name || "—");
    const byMonth = group((r) => dateOf(r).slice(0, 7), (r) =>
      dateOf(r) ? new Date(dateOf(r) + "T12:00:00").toLocaleDateString("en-GB", { month: "long", year: "numeric" }) : "undated"
    ).sort((a, b) => a.label.localeCompare(b.label));
    const byState = group(stateOf, stateOf);

    const sumTable = (title, groups) => `
      <h2>${esc(title)}</h2>
      <table><thead><tr><th>${esc(title.replace(/^By /, ""))}</th><th class="r">Invoices</th><th class="r">Amount (Rp)</th><th class="r">Share</th></tr></thead>
      <tbody>${groups.map((g) => `<tr><td>${esc(g.label)}${g.unknown ? ` <span class="part">+ ${g.unknown} with no rupiah figure</span>` : ""}</td><td class="r">${g.n}</td><td class="r">${esc(money(g.idr, "IDR"))}</td><td class="r">${total ? (g.idr / total * 100).toFixed(1) : "0.0"}%</td></tr>`).join("")}</tbody>
      <tfoot><tr><td>Total</td><td class="r">${rows.length}</td><td class="r">${esc(money(total, "IDR"))}</td><td class="r">100%</td></tr></tfoot></table>`;

    const lines = [...rows].sort((a, b) => dateOf(a).localeCompare(dateOf(b)));
    const doc = `<!doctype html><html><head><meta charset="utf-8"><title>Purchasing Report — ${esc(period)}</title>
      <style>
        :root { color-scheme: light; }
        * { box-sizing: border-box; }
        html, body { background: #ffffff; }
        body { font-family: -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif; color: #14211b; margin: 32px; }
        .head { display:flex; justify-content:space-between; align-items:flex-start; border-bottom:3px solid #157347; padding-bottom:14px; margin-bottom:20px; }
        .company { font-size:22px; font-weight:800; color:#0f5132; }
        .doc-title { font-size:13px; letter-spacing:.08em; text-transform:uppercase; color:#5f6f68; margin-top:2px; }
        .meta { text-align:right; font-size:12px; color:#5f6f68; }
        .who { background:#e8f5ee; border-radius:10px; padding:14px 16px; margin-bottom:18px; }
        .who .n { font-size:17px; font-weight:700; }
        .who .r { font-size:14px; margin-top:4px; }
        h2 { font-size:13px; text-transform:uppercase; letter-spacing:.06em; color:#5f6f68; margin:22px 0 6px; }
        table { width:100%; border-collapse:collapse; font-size:12.5px; margin-top:6px; }
        th, td { text-align:left; padding:7px 9px; border-bottom:1px solid #e2e8e4; vertical-align:top; }
        th { background:#f4f7f5; font-size:11px; text-transform:uppercase; letter-spacing:.04em; color:#5f6f68; }
        td.r, th.r { text-align:right; font-variant-numeric: tabular-nums; white-space:nowrap; }
        tfoot td { font-weight:700; background:#f4f7f5; }
        tr { page-break-inside: avoid; }
        .part { font-size:10px; color:#8a5a12; white-space:normal; }
        .small { font-size:11px; color:#5f6f68; }
        .sign { display:flex; gap:60px; margin-top:40px; font-size:12px; color:#5f6f68; }
        .sign .box { flex:1; }
        .sign .line { border-top:1px solid #9aa8a1; margin-top:44px; padding-top:6px; }
        .toolbar { margin-bottom:18px; }
        .btn { font:inherit; font-weight:600; background:#157347; color:#fff; border:0; border-radius:8px; padding:9px 16px; cursor:pointer; }
        @media print { .toolbar { display:none; } body { margin:0; } h2 { page-break-after: avoid; } }
      </style></head><body>
      <div class="toolbar"><button class="btn" onclick="window.print()">🖨️ Print / Save as PDF</button></div>
      <div class="head">
        <div><div class="company">${esc(company)}</div><div class="doc-title">Purchasing report · supplier invoices</div></div>
        <div class="meta">Printed: ${esc(today)}</div>
      </div>
      <div class="who">
        <div class="n">${esc(period)}</div>
        <div class="r">${esc(scope)} · ${rows.length} invoice${rows.length === 1 ? "" : "s"} · <b>${esc(money(total, "IDR"))}</b>${
          estimated ? ` <span class="part">incl. ${estimated} unpaid foreign at an estimated rate</span>` : ""
        }${unknown ? ` <span class="part">+ ${unknown} with no rupiah figure</span>` : ""}</div>
      </div>
      ${sumTable("By supplier", bySupplier)}
      ${sumTable("By month", byMonth)}
      ${sumTable("By status", byState)}
      <h2>Invoices</h2>
      <table>
        <thead><tr><th>Invoice date</th><th>Invoice no</th><th>Supplier</th><th>Description</th><th class="r">Amount (Rp)</th><th>Status</th><th>Paid</th></tr></thead>
        <tbody>${lines.map((r) => {
          const v = idrOf(r); const foreign = (r.currency || "IDR") !== "IDR";
          return `<tr>
          <td style="white-space:nowrap">${esc(fmtDate(dateOf(r)))}</td>
          <td>${esc(r.ref_number || "—")}</td>
          <td>${esc(r.payee_name || "—")}${r.request_type !== "supplier" ? ' <span class="small">(expense)</span>' : ""}</td>
          <td>${esc(r.title || "")}</td>
          <td class="r">${v == null ? "—" : esc(money(v, "IDR"))}${foreign ? `<div class="small">${esc(money(r.amount, r.currency))}${r.idr_actual ? " paid" : v == null ? "" : " est."}</div>` : ""}</td>
          <td>${esc(stateOf(r))}</td>
          <td style="white-space:nowrap">${r.paid_at ? esc(fmtDate(r.paid_at)) : "—"}</td>
        </tr>`; }).join("")}</tbody>
        <tfoot><tr><td colspan="4">Total</td><td class="r">${esc(money(total, "IDR"))}</td><td colspan="2"></td></tr></tfoot>
      </table>
      <div class="sign">
        <div class="box"><div class="line">Prepared by${preparedBy ? " — " + esc(preparedBy) : ""}</div></div>
        <div class="box"><div class="line">Reviewed by</div></div>
      </div>
      <script>window.addEventListener('load',function(){setTimeout(function(){window.print();},250);});<\/script>
      </body></html>`;

    const w = window.open("", "_blank");
    if (!w) { toast("Allow pop-ups for this site to print", "error"); return; }
    w.document.open(); w.document.write(doc); w.document.close();
  }

  // --------------------------------------------------------------------------
  //  Every invoice file in the current list, as one zip. Built in the browser
  //  from the signed-in session, so the storage rules decide what goes in —
  //  nothing is pulled through a shared key. Invoices that live in Drive (the
  //  imported history) can't be fetched cross-site; they are listed in the
  //  index file with their links instead.
  // --------------------------------------------------------------------------
  async function loadJsZip() {
    if (window.JSZip) return window.JSZip;
    await new Promise((ok, fail) => {
      const sc = document.createElement("script");
      sc.src = "https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js";
      sc.onload = ok;
      sc.onerror = () => fail(new Error("Could not load the zip library — check the connection and try again."));
      document.head.appendChild(sc);
    });
    return window.JSZip;
  }

  async function downloadInvoicesZip(list, btn) {
    const withFile = list.filter((r) => filesOf(r, "invoice_path").length);
    const driveOnly = list.filter((r) => !filesOf(r, "invoice_path").length && Array.isArray(r.drive_invoice_files) && r.drive_invoice_files.length);
    if (!withFile.length && !driveOnly.length) { toast("None of these invoices has a file attached", "error"); return; }

    const label = btn ? btn.textContent : "";
    const say = (t) => { if (btn) btn.textContent = t; };
    if (btn) btn.disabled = true;
    try {
      const JSZip = await loadJsZip();
      const zip = new JSZip();
      const used = new Set();
      const index = [["Invoice No", "Invoice Date", "Supplier", "Amount", "Currency", "File in zip", "Drive link(s)", "Note"]];
      let done = 0, failed = 0;

      for (const [k, r] of withFile.entries()) {
        say(`📦 ${k + 1} of ${withFile.length}…`);
        const name = `${safeName(r.ref_number || r.title || "invoice")} — ${safeName(r.payee_name || "")}`.replace(/ — $/, "");
        const inZip = [], problems = [];
        // an invoice with several files gets "name.pdf", "name (2).jpg", …
        for (const path of filesOf(r, "invoice_path")) {
          const ext = (path.match(/\.[a-z0-9]{2,5}$/i) || [".pdf"])[0].toLowerCase();
          let candidate = name + ext, n = 2;
          while (used.has(candidate.toLowerCase())) candidate = `${name} (${n++})${ext}`;
          const { data, error } = await sb.storage.from("invoices").download(path);
          if (error || !data) { problems.push("file could not be read: " + (error?.message || "missing")); continue; }
          used.add(candidate.toLowerCase());
          zip.file(candidate, data);
          inZip.push(candidate);
        }
        done += inZip.length;
        if (!inZip.length) failed++;
        index.push([r.ref_number || "", r.invoice_date || "", r.payee_name || "", r.amount ?? "", r.currency || "IDR", inZip.join(" | "), "", problems.join("; ")]);
      }
      driveOnly.forEach((r) => {
        index.push([r.ref_number || "", r.invoice_date || "", r.payee_name || "", r.amount ?? "", r.currency || "IDR", "",
          r.drive_invoice_files.map((d) => d.url).join(" | "), "kept in Google Drive — open the link"]);
      });

      const csv = index.map((row) => row.map((c) => `"${String(c ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n");
      zip.file("_index.csv", "﻿" + csv);

      say("📦 Compressing…");
      const blob = await zip.generateAsync({ type: "blob", compression: "DEFLATE", compressionOptions: { level: 6 } });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `GS_invoices_${new Date().toISOString().slice(0, 10)}.zip`;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);

      const bits = [`${done} file${done === 1 ? "" : "s"} zipped`];
      if (driveOnly.length) bits.push(`${driveOnly.length} in Drive (links in _index.csv)`);
      if (failed) bits.push(`${failed} could not be read`);
      toast(bits.join(" · "), failed && !done ? "error" : "ok");
    } catch (err) {
      toast(err.message || "Download failed", "error");
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = label; }
    }
  }

  // --------------------------------------------------------------------------
  //  Reprice every paid foreign invoice at the rupiah that actually left the
  //  bank. The real rate is not the day's market rate — it is the transfer
  //  itself, so it is derived from the payment batches, never from an FX feed.
  //  Invoices that already carry a real IDR figure are left untouched.
  // --------------------------------------------------------------------------
  async function repriceAllPaid(btn) {
    const candidates = (state.purchAll || []).filter(
      // a zero-value invoice has no rate to derive — leave it settled at zero
      (r) => r.paid_at && (r.currency || "IDR") !== "IDR" && r.idr_actual == null && Number(r.amount) > 0
    );
    if (!candidates.length) { toast("Every paid foreign invoice already has its real IDR value"); return; }
    if (!confirm(
      `Reprice ${candidates.length} paid invoice${candidates.length === 1 ? "" : "s"} using the rupiah actually transferred?\n\n` +
      "Invoices that already have a real IDR figure are left as they are."
    )) return;

    if (btn) { btn.disabled = true; btn.textContent = "💱 Repricing…"; }
    try {
      const byId = Object.fromEntries((state.purchAll || []).map((r) => [r.id, r]));
      const ids = candidates.map((r) => r.id);

      const { data: mine, error: aErr } = await sb
        .from("payment_allocations")
        .select("batch_id,payment_request_id,amount")
        .in("payment_request_id", ids);
      if (aErr) throw aErr;

      const allocs = [...(mine || [])];
      const covered = new Set(allocs.map((a) => a.payment_request_id));
      // older rows may predate allocations: treat the invoice as one full
      // allocation against the batch that settled it
      candidates
        .filter((r) => !covered.has(r.id) && r.batch_id && Number(r.amount) > 0)
        .forEach((r) => allocs.push({ batch_id: r.batch_id, payment_request_id: r.id, amount: Number(r.amount) }));

      const batchIds = [...new Set(allocs.map((a) => a.batch_id).filter(Boolean))];
      if (!batchIds.length) { toast("None of these invoices is linked to a recorded payment", "error"); return; }

      const { data: batches, error: bErr } = await sb
        .from("disbursement_batches")
        .select("id,amount,currency,paid_date,bank_ref")
        .in("id", batchIds);
      if (bErr) throw bErr;
      const batchMap = Object.fromEntries((batches || []).map((b) => [b.id, b]));

      // Every invoice settled by those transfers, not just ours: a transfer may
      // also have covered rupiah invoices, whose share has to come off the top
      // before the rest is split. Missing one would inflate the rate.
      const { data: siblings, error: sErr } = await sb
        .from("payment_allocations")
        .select("batch_id,payment_request_id,amount")
        .in("batch_id", batchIds);
      if (sErr) throw sErr;
      const lineKey = (a) => a.batch_id + "|" + a.payment_request_id;
      const lineMap = new Map((siblings || []).map((a) => [lineKey(a), a]));
      const inBatch = new Set(batchIds);
      // fill in anything settled by these transfers that has no allocation row
      [...allocs, ...(state.purchAll || [])
        .filter((r) => r.paid_at && inBatch.has(r.batch_id) && Number(r.amount) > 0)
        .map((r) => ({ batch_id: r.batch_id, payment_request_id: r.id, amount: Number(r.amount) }))]
        .forEach((a) => { if (!lineMap.has(lineKey(a))) lineMap.set(lineKey(a), a); });
      const allLines = [...lineMap.values()].map((a) => ({ a, r: byId[a.payment_request_id] }));

      // work out one realized rate per batch
      const rateOf = {};
      const skipped = [];
      const liveRates = {};
      // the invoices a transfer pays, named so a skipped line can be found:
      // "INV-123 · Acme Golf", at most four, then "+ n more"
      const invoicesOf = (id) => {
        const seen = new Set();
        const names = allocs
          .filter((a) => a.batch_id === id && byId[a.payment_request_id] && !seen.has(a.payment_request_id) && seen.add(a.payment_request_id))
          .map((a) => {
            const r = byId[a.payment_request_id];
            return `${r.ref_number || r.title || "invoice"} · ${r.payee_name || "no vendor"}`;
          });
        return names.length > 4 ? [...names.slice(0, 4), `+ ${names.length - 4} more`] : names;
      };
      for (const id of batchIds) {
        const b = batchMap[id];
        const inv = invoicesOf(id);
        const label = (b && b.paid_date ? fmtDate(b.paid_date) : "a payment") + (inv.length ? ` — ${inv.join(", ")}` : "");
        if (!b || !(Number(b.amount) > 0)) { skipped.push(`${label}: no amount recorded on the transfer`); continue; }
        if ((b.currency || "IDR") !== "IDR") {
          skipped.push(`${label}: the transfer itself is in ${b.currency}, so it holds no rupiah figure`);
          continue;
        }
        const lines = allLines.filter((x) => x.a.batch_id === id && x.r);
        const idrLines = lines.filter((x) => (x.r.currency || "IDR") === "IDR");
        const fxLines = lines.filter((x) => (x.r.currency || "IDR") !== "IDR");
        const curs = [...new Set(fxLines.map((x) => x.r.currency))];
        if (curs.length > 1) {
          skipped.push(`${label}: one transfer covering ${curs.join(" and ")} — split it by hand`);
          continue;
        }
        const fxTotal = fxLines.reduce((s, x) => s + Number(x.a.amount || 0), 0);
        // the rupiah left over once the rupiah invoices in the same transfer
        // have taken their share
        const idrForFx = Number(b.amount) - idrLines.reduce((s, x) => s + Number(x.a.amount || 0), 0);
        if (!(fxTotal > 0) || !(idrForFx > 0)) { skipped.push(`${label}: nothing left to allocate`); continue; }
        const rate = idrForFx / fxTotal;

        // Sanity band. A transfer amount entered in the wrong currency, or a
        // wire covering invoices that were never linked to it, produces a rate
        // that is out by a factor — and would write a badly wrong figure into
        // the books. Compare against today's market rate before trusting it.
        const cur = curs[0];
        if (!(cur in liveRates)) liveRates[cur] = (await fetchIdrRate(cur)) || null;
        const live = liveRates[cur];
        if (live && (rate > live * 1.25 || rate < live * 0.75)) {
          skipped.push(
            `${label}: works out at 1 ${cur} = ${Math.round(rate).toLocaleString()} IDR, ` +
            `far off today's ${Math.round(live).toLocaleString()} — check the transfer amount`
          );
          continue;
        }
        rateOf[id] = rate;
      }

      // add up each invoice's rupiah across the transfers that paid it
      const idrByInvoice = {};
      const incomplete = new Set();
      for (const a of allocs) {
        const rate = rateOf[a.batch_id];
        if (rate == null) { incomplete.add(a.payment_request_id); continue; }
        idrByInvoice[a.payment_request_id] = (idrByInvoice[a.payment_request_id] || 0) + Number(a.amount || 0) * rate;
      }

      let done = 0, failed = 0, noPayment = 0;
      for (const r of candidates) {
        const idr = idrByInvoice[r.id];
        // a part-derived total would silently understate the invoice
        if (idr == null || incomplete.has(r.id)) { noPayment++; continue; }
        if (await repriceToIdr(r, Math.round(idr))) done++; else failed++;
      }

      state.purchAll = null; state.expAll = null;
      const bits = [`${done} invoice${done === 1 ? "" : "s"} repriced`];
      if (noPayment) bits.push(`${noPayment} could not be derived from a transfer`);
      if (failed) bits.push(`${failed} failed to save`);
      toast(bits.join(" · "), done ? "ok" : "error");
      if (skipped.length) alert("Left alone:\n\n• " + [...new Set(skipped)].join("\n• "));
      renderPurchasing();
    } catch (err) {
      toast(friendlyError(err), "error");
      if (btn) { btn.disabled = false; btn.textContent = "💱 Reprice paid invoices"; }
    }
  }

  // --------------------------------------------------------------------------
  //  Admin: correct an invoice by hand. Imported rows and AI-read documents
  //  both need fixing occasionally — supplier misspelt, wrong date, an item
  //  whose options were lost. Money that has already been settled is shown
  //  but not edited here; use the repricing action for that.
  // --------------------------------------------------------------------------
  function openEditInvoice(r) {
    const isSupplier = r.request_type === "supplier";
    const items = Array.isArray(r.items) ? r.items : [];
    const field = (name, label, value, type = "text", extra = "") =>
      `<label class="ed-f">${label}<input name="${name}" type="${type}" value="${esc(value == null ? "" : value)}" ${extra} /></label>`;

    const card = el(`
      <div>
        <div style="display:flex;justify-content:space-between;align-items:start;gap:12px">
          <div>
            <h3 style="margin:0 0 4px">Edit invoice</h3>
            <span class="paytiny">${esc(r.ref_number || r.title || "—")} · ${esc(r.payee_name || "")}</span>
          </div>
          <button class="btn btn-ghost btn-sm" data-close>✕</button>
        </div>
        <form id="ed-form" style="margin-top:14px">
          <label class="ed-f" style="margin-bottom:10px">Purpose / Title
            <input name="title" value="${esc(r.title || "")}" required />
            <small class="hint">This is the description shown in Disburse, Admin Approvals and My Requests.
              <button type="button" class="link-btn" id="ed-title-match" hidden></button>
            </small>
          </label>
          <div class="ed-grid">
            ${field("payee_name", isSupplier ? "Supplier" : "Payee / Vendor", r.payee_name)}
            ${field("ref_number", "PO / Invoice no", r.ref_number)}
            ${field("invoice_date", "Invoice date", r.invoice_date, "date")}
            ${field("transaction_date", "Transfer date", r.transaction_date, "date")}
            <label class="ed-f">Currency
              <select name="currency">${SP_CURRENCIES.map(
                (c) => `<option${c === (r.currency || "IDR") ? " selected" : ""}>${c}</option>`
              ).join("")}</select>
            </label>
            ${field("amount", "Invoice total", r.amount, "number", 'step="0.01" min="0"')}
            ${field("buyer", "Bought by", r.buyer)}
            ${field("payment_terms", "Payment terms", r.payment_terms)}
            ${field("bank_name", "Bank name", r.bank_name)}
            ${field("bank_account_name", "Account name", r.bank_account_name)}
            ${field("bank_account_number", "Account number", r.bank_account_number)}
          </div>
          <label class="ed-f" style="margin-top:10px">Notes
            <input name="description" value="${esc(r.description || "")}" />
          </label>

          <div class="ln4-head" style="display:block;grid-template-columns:none">Item lines</div>
          <div id="ed-lines"></div>
          <button type="button" class="btn btn-ghost btn-sm" id="ed-add">+ Add line</button>

          <div class="ln4-head" style="display:block;grid-template-columns:none">Attachments</div>
          <div class="file-list" id="ed-have"></div>
          <p class="hint" id="ed-have-none" hidden>No files attached yet.</p>
          <label class="file-drop" id="ed-drop" style="margin-top:8px">
            <input type="file" name="invoice_more" multiple accept=".pdf,.png,.jpg,.jpeg,.webp,.gif" />
            <span id="ed-file-label">📎 Click to add PDFs or images (max 10&nbsp;MB each)</span>
          </label>
          <div class="file-list" id="ed-file-list"></div>

          ${
            r.paid_at
              ? `<p class="hint" style="margin-top:12px">💸 Paid ${fmtDate(r.paid_at)}${
                  r.idr_actual ? " · " + money(r.idr_actual, "IDR") + " settled" : ""
                }. Changing the total here does not change what was transferred.</p>`
              : ""
          }
          <div class="modal-actions">
            <button type="submit" class="btn btn-primary">Save changes</button>
            <button type="button" class="btn btn-ghost" data-close>Cancel</button>
          </div>
          <p id="ed-msg" class="msg"></p>
        </form>
      </div>`);

    openModal(card);

    // The title normally carries the supplier's name ("Supplier payment — X"),
    // and it is the text every list shows, so correcting the supplier has to
    // carry into it. Only the part matching the name it already had is
    // rewritten — a title somebody wrote themselves is left alone.
    const titleInput = card.querySelector("[name=title]");
    const payeeInput = card.querySelector("[name=payee_name]");
    const matchBtn = card.querySelector("#ed-title-match");
    const derivedTitle = (payee) => `${isSupplier ? "Supplier payment" : "Payment"} — ${payee}`;
    let appliedPayee = (r.payee_name || "").trim();

    // offered when the title has drifted from the supplier — for records where
    // the name was changed before the two were kept in step
    const refreshMatchOffer = () => {
      const payee = payeeInput.value.trim();
      const stale = payee && !titleInput.value.includes(payee);
      matchBtn.hidden = !stale;
      if (stale) matchBtn.textContent = `Use “${derivedTitle(payee)}”`;
    };
    matchBtn.addEventListener("click", () => {
      titleInput.value = derivedTitle(payeeInput.value.trim());
      appliedPayee = payeeInput.value.trim();
      refreshMatchOffer();
    });
    payeeInput.addEventListener("input", () => {
      const next = payeeInput.value.trim();
      if (next && appliedPayee && titleInput.value.includes(appliedPayee)) {
        titleInput.value = titleInput.value.split(appliedPayee).join(next);
        appliedPayee = next;
      }
      refreshMatchOffer();
    });
    titleInput.addEventListener("input", refreshMatchOffer);
    refreshMatchOffer();

    const linesBox = card.querySelector("#ed-lines");
    const addLine = (it = {}) => {
      const row = el(`
        <div class="ed-line">
          <input class="ed-name"  value="${esc(it.item_name || "")}" placeholder="Item name, including its options" />
          <input class="ed-code"  value="${esc(it.item_code && it.item_code !== "N/A" ? it.item_code : "")}" placeholder="Code / SKU" />
          <input class="ed-qty"   type="number" step="0.01" min="0" value="${esc(it.qty != null ? it.qty : 1)}" placeholder="Qty" />
          <input class="ed-price" type="number" step="0.01" min="0" value="${esc(it.unit_price != null ? it.unit_price : "")}" placeholder="Unit price" />
          <button type="button" class="btn btn-ghost btn-sm ed-del" title="Remove line">✕</button>
        </div>`);
      row._src = it;
      row.querySelector(".ed-del").addEventListener("click", () => row.remove());
      linesBox.append(row);
      return row;
    };
    items.forEach(addLine);
    card.querySelector("#ed-add").addEventListener("click", () => addLine());

    // Attachments: the files already on the request (storage, then the
    // Drive-only documents of historical imports) and a picker for more.
    // Nothing is removed here — only added.
    const haveBox = card.querySelector("#ed-have");
    const havePaths = filesOf(r, "invoice_path");
    const driveDocs = Array.isArray(r.drive_invoice_files) ? r.drive_invoice_files : [];
    card.querySelector("#ed-have-none").hidden = havePaths.length + driveDocs.length > 0;
    havePaths.forEach((p) => {
      const label = fileLabel(p);
      const chip = el(`<div class="file-chip">
        <span class="file-ico">${/\.pdf$/i.test(p) ? "📄" : "📎"}</span>
        <span class="file-chip-name" title="${esc(label)}">${esc(label)}</span>
        <span class="file-chip-size">…</span>
      </div>`);
      haveBox.append(chip);
      sb.storage.from("invoices").createSignedUrl(p, 120).then(({ data, error }) => {
        const slot = chip.querySelector(".file-chip-size");
        if (error || !data) { slot.textContent = "(unavailable)"; return; }
        slot.replaceWith(el(`<a href="${data.signedUrl}" target="_blank" rel="noopener" style="font-weight:600;white-space:nowrap">View</a>`));
      });
    });
    driveDocs.forEach((d) => {
      const name = d.name || "Document";
      const label = name.length > 34 ? name.slice(0, 32) + "…" : name;
      haveBox.append(
        el(`<div class="file-chip" title="Kept in Google Drive">
          <span class="file-ico">📄</span>
          <span class="file-chip-name" title="${esc(name)}">${esc(label)}</span>
          <span class="file-chip-size">Drive</span>
          <a href="${esc(d.url || "#")}" target="_blank" rel="noopener" style="font-weight:600;white-space:nowrap">View</a>
        </div>`)
      );
    });
    const moreInput = card.querySelector("#ed-drop input[type=file]");
    wireMultiFile(moreInput, card.querySelector("#ed-file-label"), card.querySelector("#ed-file-list"), "📎 Click to add PDFs or images (max 10&nbsp;MB each)");

    card.querySelector("#ed-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const msg = card.querySelector("#ed-msg");
      const val = (n) => card.querySelector(`[name=${n}]`).value.trim();
      const title = val("title");
      if (!title) { msg.textContent = "The purpose / title cannot be empty — it is what the lists show."; msg.className = "msg error"; return; }
      const payee = val("payee_name");
      if (!payee) { msg.textContent = "The supplier / payee name cannot be empty."; msg.className = "msg error"; return; }
      const amount = Number(val("amount"));
      if (Number.isNaN(amount) || amount < 0) { msg.textContent = "Enter a valid invoice total."; msg.className = "msg error"; return; }
      const moreFiles = pickedFiles(moreInput);
      const big = oversized(moreFiles);
      if (big) { msg.textContent = `"${big.name}" is larger than 10 MB.`; msg.className = "msg error"; return; }

      const newItems = [];
      for (const row of $$(".ed-line", card)) {
        const name = row.querySelector(".ed-name").value.trim();
        const price = Number(row.querySelector(".ed-price").value) || 0;
        if (!name && !price) continue;
        if (!name) { msg.textContent = "Every line needs an item name."; msg.className = "msg error"; return; }
        const code = row.querySelector(".ed-code").value.trim();
        // keep whatever the line already carried (landed cost, IDR repricing)
        // so an edit to the name doesn't wipe the figures underneath it
        newItems.push({
          ...(row._src || {}),
          item_name: name,
          qty: Number(row.querySelector(".ed-qty").value) || 1,
          unit_price: price,
          item_code: code || null,
        });
      }

      const patch = {
        title,
        payee_name: payee,
        ref_number: val("ref_number") || null,
        invoice_date: val("invoice_date") || null,
        transaction_date: val("transaction_date") || null,
        currency: val("currency"),
        amount,
        buyer: val("buyer") || null,
        payment_terms: val("payment_terms") || null,
        bank_name: val("bank_name") || null,
        bank_account_name: val("bank_account_name") || null,
        bank_account_number: val("bank_account_number") || null,
        description: val("description") || null,
        items: newItems.length ? withLandedCost(newItems, r.charges) : null,
      };

      if (moreFiles.length) {
        msg.className = "msg";
        msg.textContent = `Uploading ${moreFiles.length} file${moreFiles.length === 1 ? "" : "s"}…`;
        let added;
        try {
          added = await uploadAll("invoices", moreFiles);
        } catch (err) {
          msg.textContent = friendlyError(err); msg.className = "msg error"; return;
        }
        // the first file stays in invoice_path, the whole list in invoice_paths
        const all = [...havePaths, ...added];
        patch.invoice_paths = all;
        if (!r.invoice_path) patch.invoice_path = all[0];
      }

      msg.className = "msg"; msg.textContent = "Saving…";
      const { error } = await sb.from("payment_requests").update(patch).eq("id", r.id);
      if (error) { msg.textContent = friendlyError(error); msg.className = "msg error"; return; }
      state.purchAll = null; state.expAll = null;
      closeModal();
      toast("Invoice updated");
      route();
    });
  }

  // ==========================================================================
  //  VIEW: EXPENSE TRACKER (admin) — everything paid out that is NOT a supplier
  //  invoice: trip reimbursements, petty cash claims and expense payments. The
  //  Purchasing Book's sibling: the same filters and sorting, a printable
  //  report, and exports that carry the detail the accountant codes from —
  //  every petty cash line, the trip's km and vehicle.
  // ==========================================================================
  const EXP_TYPES = { trip: "🚗 Trip", petty: "🧾 Petty cash", expense: "💳 Expense payment" };
  const EXP_STATES = {
    paid: "Paid", unpaid: "Approved – not yet paid", pending: "Pending approval",
    rejected: "Rejected", cancelled: "Cancelled",
  };
  // the TYPES key behind each tracker type (expense payments are payment_requests)
  const expKind = (it) => (it.type === "expense" ? "payment" : it.type);

  async function loadExpenses() {
    const [trips, petty, pays] = await Promise.all([
      sb.from("trip_reimbursements").select("*").order("trip_date", { ascending: false }),
      sb.from("petty_cash_claims").select("*").order("claim_date", { ascending: false }),
      sb.from("payment_requests").select("*").neq("request_type", "supplier").order("created_at", { ascending: false }),
    ]);
    const err = trips.error || petty.error || pays.error;
    if (err) throw err;
    const items = [
      ...(trips.data || []).map((r) => ({ type: "trip", r })),
      ...(petty.data || []).map((r) => ({ type: "petty", r })),
      ...(pays.data || []).map((r) => ({ type: "expense", r })),
    ];

    // petty cash lines — the detail that actually gets coded
    const linesByClaim = {};
    const pettyIds = (petty.data || []).map((r) => r.id);
    for (let i = 0; i < pettyIds.length; i += 200) {
      const { data: lines } = await sb
        .from("petty_cash_lines").select("claim_id,keterangan,amount,position")
        .in("claim_id", pettyIds.slice(i, i + 200)).order("position");
      (lines || []).forEach((l) => (linesByClaim[l.claim_id] = linesByClaim[l.claim_id] || []).push(l));
    }

    const uids = [...new Set(items.map((it) => it.r.requester_id).filter(Boolean))];
    const nameMap = {};
    if (uids.length) {
      const { data: profs } = await sb.from("profiles").select("id,full_name,email").in("id", uids);
      (profs || []).forEach((p) => (nameMap[p.id] = p.full_name || p.email));
    }
    const bids = [...new Set(items.map((it) => it.r.batch_id).filter(Boolean))];
    const batchMap = {};
    if (bids.length) {
      const { data: bts } = await sb.from("disbursement_batches").select("id,paid_date,bank_ref").in("id", bids);
      (bts || []).forEach((b) => (batchMap[b.id] = b));
    }

    items.forEach((it) => {
      const r = it.r;
      it.id = r.id;
      const own = it.type === "trip" ? r.trip_date : it.type === "petty" ? r.claim_date : r.transaction_date;
      it.date = own || String(r.created_at || "").slice(0, 10);
      it.who = nameMap[r.requester_id] || "—";
      it.title =
        it.type === "trip" ? r.trip_purpose || "Trip reimbursement"
        : it.type === "petty" ? r.title || "Petty cash reimbursement"
        : r.title || "";
      it.amount = Number(it.type === "petty" ? r.total_amount : r.amount) || 0;
      it.currency = r.currency || "IDR";
      it.idr = idrValue(expKind(it), r);                // null = foreign with no rupiah figure
      it.state = r.paid_at ? "paid" : r.status === "approved" ? "unpaid" : r.status;
      it.lines = it.type === "petty" ? linesByClaim[r.id] || [] : [];
      it.batch = r.batch_id ? batchMap[r.batch_id] || null : null;
      // only a settled item has a pay date — a part-paid one carries the batch
      // of its last transfer but is still owed
      it.paidOn = r.paid_at ? (it.batch && it.batch.paid_date) || String(r.paid_at).slice(0, 10) : "";
      it.detail =
        it.type === "trip"
          ? [r.vehicle_option, r.total_km != null ? `${r.total_km} km` : "", (r.claim_items || []).join("/"), r.claim_items_other]
              .filter(Boolean).join(" · ")
          : it.type === "petty"
          ? `${it.lines.length} line${it.lines.length === 1 ? "" : "s"}`
          : [r.payee_name, r.ref_number].filter(Boolean).join(" · ");
    });
    return { items, nameMap };
  }

  // what the current filters leave on screen, in the chosen order
  function expFiltered() {
    const { items } = state.expAll;
    const q = (state.expSearch || "").trim().toLowerCase();
    const list = items.filter((it) => {
      if (state.expType && it.type !== state.expType) return false;
      if (state.expState !== "all" && it.state !== state.expState) return false;
      if (state.expWho && it.r.requester_id !== state.expWho) return false;
      if (state.expFrom && it.date < state.expFrom) return false;
      if (state.expTo && it.date > state.expTo) return false;
      if (!inPaidRange(it.paidOn, state.expPaidFrom, state.expPaidTo)) return false;
      if (!q) return true;
      const hay = [it.who, it.title, it.detail, it.r.description, it.r.review_note, it.r.cancel_reason,
        it.r.payee_name, it.r.ref_number, it.r.claimant_name, ...it.lines.map((l) => l.keterangan)]
        .join(" ").toLowerCase();
      return hay.includes(q);
    });
    const SORTS = {
      date: (it) => it.date || "",
      type: (it) => it.type,
      requester: (it) => it.who.toLowerCase(),
      title: (it) => it.title.toLowerCase(),
      amount: (it) => (it.idr == null ? -1 : it.idr),
      status: (it) => it.state,
      paid: (it) => it.paidOn || "",
    };
    const sort = state.expSort;
    const val = SORTS[sort.key] || SORTS.date;
    const dir = sort.dir === "asc" ? 1 : -1;
    return list.sort((a, b) => (val(a) < val(b) ? -dir : val(a) > val(b) ? dir : 0));
  }

  async function renderExpenses() {
    const root = $("#view-root");
    if (!state.expAll) {
      root.innerHTML = '<div class="loading">Loading expenses…</div>';
      try { state.expAll = await loadExpenses(); }
      catch (err) { root.innerHTML = errorBox(friendlyError(err)); return; }
    }
    const { items, nameMap } = state.expAll;
    const rows = expFiltered();
    const sort = state.expSort;

    // totals in rupiah; foreign items with no rupiah figure are counted, not summed
    const sum = (list, f) => list.reduce((s, it) => s + (f(it) || 0), 0);
    const totalIdr = sum(rows, (it) => it.idr);
    const paidIdr = sum(rows.filter((it) => it.state === "paid"), (it) => it.idr);
    const owedIdr = sum(rows.filter((it) => it.state === "unpaid"), (it) =>
      it.idr == null ? null : it.idr * (remainingOf(expKind(it), it.r) / (it.amount || 1)));
    const unknown = rows.filter((it) => it.idr == null).length;
    const byType = Object.keys(EXP_TYPES).map((t) => [t, rows.filter((it) => it.type === t).length]);

    const pill = (key, label) =>
      `<button class="filter-pill ${state.expState === key ? "active" : ""}" data-state="${key}">${label}</button>`;
    const th = thMaker({ sort });
    const people = [...new Set(items.map((it) => it.r.requester_id).filter(Boolean))]
      .map((id) => [id, nameMap[id] || "—"]).sort((a, b) => a[1].localeCompare(b[1]));
    const opt = (v, cur, label) => `<option value="${esc(v)}"${cur === v ? " selected" : ""}>${esc(label)}</option>`;
    const narrowed = state.expSearch || state.expType || state.expWho || state.expFrom || state.expTo ||
      state.expPaidFrom || state.expPaidTo;

    root.innerHTML = `
      <div class="toolbar">
        <input id="exp-search" placeholder="Search purpose, keterangan, payee, requester…" value="${esc(state.expSearch)}" style="max-width:320px" />
        ${pill("all", "All")}${pill("paid", "Paid")}${pill("unpaid", "Approved – unpaid")}${pill("pending", "Pending")}${pill("rejected", "Rejected")}${pill("cancelled", "Cancelled")}
        <span class="spacer"></span>
        <button class="btn btn-ghost btn-sm" id="exp-refresh">↻ Refresh</button>
      </div>
      <div class="toolbar filters">
        <select id="exp-type">${opt("", state.expType, "All types")}${Object.entries(EXP_TYPES).map(([k, l]) => opt(k, state.expType, l)).join("")}</select>
        <select id="exp-who">${opt("", state.expWho, "Everyone")}${people.map(([id, n]) => opt(id, state.expWho, n)).join("")}</select>
        <span class="range-pair"><label class="daterange">Date from <input type="date" id="exp-from" value="${esc(state.expFrom)}" /></label>
        <label class="daterange">to <input type="date" id="exp-to" value="${esc(state.expTo)}" /></label></span>
        <span class="range-pair"><label class="daterange" title="The transfer date of the payment that settled the item">Paid from <input type="date" id="exp-paid-from" value="${esc(state.expPaidFrom)}" /></label>
        <label class="daterange">to <input type="date" id="exp-paid-to" value="${esc(state.expPaidTo)}" /></label></span>
        ${narrowed ? `<span class="fx-hint">${rows.length} of ${items.length}</span><button class="btn btn-ghost btn-sm" id="exp-clear">✕ Clear filters</button>` : ""}
      </div>
      ${actionRow("exp", rows.length, items.length, narrowed, [
        ["exp-report", "🖨️ Report"],
        ["exp-export", "⬇️ Export CSV"],
      ])}
      <div class="exp-tiles">
        <div class="exp-tile"><div class="k">Items</div><div class="v">${rows.length}</div><div class="f">${byType.map(([t, n]) => `${n} ${EXP_TYPES[t].replace(/^\S+\s/, "").toLowerCase()}`).join(" · ")}</div></div>
        <div class="exp-tile"><div class="k">Total</div><div class="v">${money(totalIdr, "IDR")}</div><div class="f">${unknown ? `${unknown} foreign without a rupiah figure` : "all lines"}</div></div>
        <div class="exp-tile"><div class="k">Paid</div><div class="v">${money(paidIdr, "IDR")}</div><div class="f">${rows.filter((it) => it.state === "paid").length} items settled</div></div>
        <div class="exp-tile${owedIdr ? " warn" : ""}"><div class="k">Still to pay</div><div class="v">${money(owedIdr, "IDR")}</div><div class="f">${rows.filter((it) => it.state === "unpaid").length} approved, unpaid</div></div>
      </div>
      ${
        rows.length
          ? `<div class="card table-wrap"><table>
              <thead><tr>${th("date", "Date")}${th("type", "Type")}${th("requester", "Requester")}${th("title", "Description")}${th("amount", "Amount")}${th("status", "Status")}${th("paid", "Paid")}</tr></thead>
              <tbody>${rows.map((it) => `
                <tr data-id="${it.id}" data-type="${it.type}">
                  <td style="white-space:nowrap">${fmtDate(it.date)}</td>
                  <td><span class="type-tag ${it.type === "expense" ? "payment" : it.type}">${EXP_TYPES[it.type].replace(/^\S+\s/, "")}</span></td>
                  <td>${esc(it.who)}</td>
                  <td>${esc(it.title)}${it.detail ? `<div class="paytiny">${esc(it.detail)}</div>` : ""}</td>
                  <td class="amount">${
                    it.currency === "IDR" || it.idr == null
                      ? money(it.amount, it.currency)
                      : `${money(it.idr, "IDR")}<div class="paytiny">${money(it.amount, it.currency)}${it.r.idr_actual ? " paid" : " est."}</div>`
                  }${isPartiallyPaid(it.r) ? `<div class="paytiny">part-paid ${money(paidSoFar(it.r), it.currency)}</div>` : ""}</td>
                  <td><span class="badge ${it.state === "unpaid" ? "approved" : it.state === "paid" ? "approved" : it.state}">${
                    it.state === "paid" ? "paid" : it.state === "unpaid" ? "approved" : it.state
                  }</span></td>
                  <td style="white-space:nowrap">${it.paidOn ? fmtDate(it.paidOn) : '<span class="paytiny">—</span>'}</td>
                </tr>`).join("")}</tbody></table></div>`
          : '<div class="card panel empty"><div class="big">🔍</div><h3>Nothing matches</h3><p class="sub">Try a different search or filter.</p></div>'
      }`;

    // ---- wiring ----
    const search = $("#exp-search");
    let typing;
    search.addEventListener("input", () => {
      clearTimeout(typing);
      typing = setTimeout(async () => {
        state.expSearch = search.value;
        await renderExpenses();
        const again = $("#exp-search");
        if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
      }, 250);
    });
    $$(".filter-pill", root).forEach((p) => p.addEventListener("click", () => { state.expState = p.dataset.state; renderExpenses(); }));
    $$("th.sortable", root).forEach((hd) =>
      hd.addEventListener("click", () => {
        const key = hd.dataset.sort;
        state.expSort = sort.key === key
          ? { key, dir: sort.dir === "asc" ? "desc" : "asc" }
          : { key, dir: ["date", "amount", "paid"].includes(key) ? "desc" : "asc" };
        renderExpenses();
      })
    );
    const onFilter = (id, prop) => $("#" + id)?.addEventListener("change", (e) => { state[prop] = e.target.value; renderExpenses(); });
    onFilter("exp-type", "expType"); onFilter("exp-who", "expWho"); onFilter("exp-from", "expFrom"); onFilter("exp-to", "expTo");
    onFilter("exp-paid-from", "expPaidFrom"); onFilter("exp-paid-to", "expPaidTo");
    $("#exp-clear")?.addEventListener("click", () => {
      state.expSearch = state.expType = state.expWho = state.expFrom = state.expTo = "";
      state.expPaidFrom = state.expPaidTo = ""; renderExpenses();
    });
    $("#exp-refresh").addEventListener("click", () => { state.expAll = null; renderExpenses(); });
    $("#exp-export").addEventListener("click", () => exportExpensesCsv(rows));
    $("#exp-report").addEventListener("click", () => printExpenseReport(rows));
    $$("tbody tr", root).forEach((tr) =>
      tr.addEventListener("click", () => {
        const it = rows.find((x) => x.id === tr.dataset.id && x.type === tr.dataset.type);
        if (it) openDetail(it.r, true, nameMap, expKind(it));
      })
    );
  }

  // Two files: one row per item with its type-specific detail, and every
  // petty cash line on its own row — the thing the accountant codes from.
  function exportExpensesCsv(rows) {
    if (!rows.length) { toast("Nothing to export", "error"); return; }
    const num = (v) => (v == null || v === "" ? "" : Math.round(Number(v) * 100) / 100);
    const itemsCsv = [[
      "Type", "Date", "Requester", "Description", "Detail", "Amount", "Currency", "Amount (Rp)",
      "Status", "Submitted", "Reviewed", "Paid date", "Payment ref", "Review note", "Cancel reason",
      "Vehicle", "Km", "Trip value", "Additional fees", "Payee", "Ref no",
    ]];
    rows.forEach((it) => {
      const r = it.r;
      itemsCsv.push([
        EXP_TYPES[it.type].replace(/^\S+\s/, ""), it.date || "", it.who, it.title, it.detail,
        num(it.amount), it.currency, it.idr == null ? "" : num(it.idr),
        EXP_STATES[it.state] || it.state, String(r.created_at || "").slice(0, 10), String(r.reviewed_at || "").slice(0, 10),
        it.paidOn, (it.batch && it.batch.bank_ref) || "", r.review_note || "", r.cancel_reason || "",
        it.type === "trip" ? r.vehicle_option || "" : "", it.type === "trip" ? num(r.total_km) : "",
        it.type === "trip" ? num(r.trip_value) : "", it.type === "trip" ? num(r.additional_fees) : "",
        it.type === "expense" ? r.payee_name || "" : "", it.type === "expense" ? r.ref_number || "" : "",
      ]);
    });
    const linesCsv = [["Claim date", "Requester", "Claim title", "#", "Keterangan", "Amount", "Claim status", "Paid date"]];
    rows.filter((it) => it.type === "petty").forEach((it) =>
      it.lines.forEach((l, i) =>
        linesCsv.push([it.date || "", it.who, it.title, i + 1, l.keterangan || "", num(l.amount), EXP_STATES[it.state] || it.state, it.paidOn])
      )
    );
    const stamp = new Date().toISOString().slice(0, 10);
    downloadCsv(`GS_expenses_${stamp}.csv`, itemsCsv);
    if (linesCsv.length > 1) setTimeout(() => downloadCsv(`GS_expenses_petty_lines_${stamp}.csv`, linesCsv), 600);
    toast(`Exported ${rows.length} item(s)${linesCsv.length > 1 ? ` and ${linesCsv.length - 1} petty cash line(s)` : ""} ✔`);
  }

  // A printable report of the filtered list: totals by type, by person, by
  // month and by payment, then the lines — the page an accountant or a
  // director reads.
  function printExpenseReport(rows) {
    if (!rows.length) { toast("Nothing to report", "error"); return; }
    const company = cfg.COMPANY_NAME || "Company";
    const today = new Date().toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric" });
    const preparedBy = state.profile.full_name || state.profile.email || "";
    const period = reportPeriod(state.expFrom, state.expTo, state.expPaidFrom, state.expPaidTo, "Dated");
    const scope = [
      state.expType ? EXP_TYPES[state.expType].replace(/^\S+\s/, "") : "all types",
      state.expState === "all" ? "all statuses" : EXP_STATES[state.expState],
      state.expWho ? (state.expAll.nameMap[state.expWho] || "") : "everyone",
      state.expSearch ? `matching “${state.expSearch}”` : "",
    ].filter(Boolean).join(" · ");

    const group = (keyOf, labelOf) => {
      const m = new Map();
      rows.forEach((it) => {
        const k = keyOf(it);
        const g = m.get(k) || { key: k, label: labelOf(it), n: 0, idr: 0, unknown: 0 };
        g.n++; if (it.idr == null) g.unknown++; else g.idr += it.idr;
        m.set(k, g);
      });
      return [...m.values()].sort((a, b) => b.idr - a.idr);
    };
    const byType = group((it) => it.type, (it) => EXP_TYPES[it.type].replace(/^\S+\s/, ""));
    const byWho = group((it) => it.r.requester_id, (it) => it.who);
    const byMonth = group((it) => (it.date || "").slice(0, 7), (it) =>
      it.date ? new Date(it.date + "T12:00:00").toLocaleDateString("en-GB", { month: "long", year: "numeric" }) : "undated"
    ).sort((a, b) => a.label.localeCompare(b.label));
    // By payment: one row per payment batch (one "Mark paid" action — a
    // transfer), oldest first, so the report can be ticked off against the
    // bank statement. Items paid before batches existed group by their paid
    // date; items not paid yet come last.
    const byPayment = group(
      (it) => (it.state !== "paid" ? "~unpaid" : `${it.paidOn || ""}|${it.r.batch_id || ""}`),
      (it) =>
        it.state !== "paid"
          ? "Not yet paid"
          : `Paid ${it.paidOn ? fmtDate(it.paidOn) : "(date not recorded)"}${it.batch && it.batch.bank_ref ? " · ref " + it.batch.bank_ref : ""}`
    ).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    // two payments on one day with no reference would read the same — number them
    const sameLabel = {};
    byPayment.forEach((g) => (sameLabel[g.label] = (sameLabel[g.label] || 0) + 1));
    const nth = {};
    byPayment.forEach((g) => {
      const base = g.label;
      if (sameLabel[base] > 1) { nth[base] = (nth[base] || 0) + 1; g.label = `${base} · payment ${nth[base]}`; }
    });
    const total = rows.reduce((s, it) => s + (it.idr || 0), 0);
    const unknown = rows.filter((it) => it.idr == null).length;

    const sumTable = (title, groups) => `
      <h2>${esc(title)}</h2>
      <table><thead><tr><th>${esc(title.replace(/^By /, ""))}</th><th class="r">Items</th><th class="r">Amount (Rp)</th><th class="r">Share</th></tr></thead>
      <tbody>${groups.map((g) => `<tr><td>${esc(g.label)}${g.unknown ? ` <span class="part">+ ${g.unknown} foreign, no rupiah figure</span>` : ""}</td><td class="r">${g.n}</td><td class="r">${esc(money(g.idr, "IDR"))}</td><td class="r">${total ? (g.idr / total * 100).toFixed(1) : "0.0"}%</td></tr>`).join("")}</tbody>
      <tfoot><tr><td>Total</td><td class="r">${rows.length}</td><td class="r">${esc(money(total, "IDR"))}</td><td class="r">100%</td></tr></tfoot></table>`;

    const lines = [...rows].sort((a, b) => (a.date || "").localeCompare(b.date || ""));
    const doc = `<!doctype html><html><head><meta charset="utf-8"><title>Expense Report — ${esc(period)}</title>
      <style>
        :root { color-scheme: light; }
        * { box-sizing: border-box; }
        html, body { background: #ffffff; }
        body { font-family: -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif; color: #14211b; margin: 32px; }
        .head { display:flex; justify-content:space-between; align-items:flex-start; border-bottom:3px solid #157347; padding-bottom:14px; margin-bottom:20px; }
        .company { font-size:22px; font-weight:800; color:#0f5132; }
        .doc-title { font-size:13px; letter-spacing:.08em; text-transform:uppercase; color:#5f6f68; margin-top:2px; }
        .meta { text-align:right; font-size:12px; color:#5f6f68; }
        .who { background:#e8f5ee; border-radius:10px; padding:14px 16px; margin-bottom:18px; }
        .who .n { font-size:17px; font-weight:700; }
        .who .r { font-size:14px; margin-top:4px; }
        h2 { font-size:13px; text-transform:uppercase; letter-spacing:.06em; color:#5f6f68; margin:22px 0 6px; }
        table { width:100%; border-collapse:collapse; font-size:12.5px; margin-top:6px; page-break-inside:auto; }
        th, td { text-align:left; padding:7px 9px; border-bottom:1px solid #e2e8e4; vertical-align:top; }
        th { background:#f4f7f5; font-size:11px; text-transform:uppercase; letter-spacing:.04em; color:#5f6f68; }
        td.r, th.r { text-align:right; font-variant-numeric: tabular-nums; white-space:nowrap; }
        tfoot td { font-weight:700; background:#f4f7f5; }
        tr { page-break-inside: avoid; }
        .part { font-size:10px; color:#8a5a12; white-space:normal; }
        .small { font-size:11px; color:#5f6f68; }
        .sign { display:flex; gap:60px; margin-top:40px; font-size:12px; color:#5f6f68; }
        .sign .box { flex:1; }
        .sign .line { border-top:1px solid #9aa8a1; margin-top:44px; padding-top:6px; }
        .toolbar { margin-bottom:18px; }
        .btn { font:inherit; font-weight:600; background:#157347; color:#fff; border:0; border-radius:8px; padding:9px 16px; cursor:pointer; }
        @media print { .toolbar { display:none; } body { margin:0; } h2 { page-break-after: avoid; } }
      </style></head><body>
      <div class="toolbar"><button class="btn" onclick="window.print()">🖨️ Print / Save as PDF</button></div>
      <div class="head">
        <div><div class="company">${esc(company)}</div><div class="doc-title">Expense report · reimbursements &amp; non-supplier payments</div></div>
        <div class="meta">Printed: ${esc(today)}</div>
      </div>
      <div class="who">
        <div class="n">${esc(period)}</div>
        <div class="r">${esc(scope)} · ${rows.length} item${rows.length === 1 ? "" : "s"} · <b>${esc(money(total, "IDR"))}</b>${unknown ? ` <span class="part">+ ${unknown} foreign with no rupiah figure</span>` : ""}</div>
      </div>
      ${sumTable("By type", byType)}
      ${sumTable("By requester", byWho)}
      ${sumTable("By month", byMonth)}
      ${sumTable("By payment", byPayment)}
      <h2>Lines</h2>
      <table>
        <thead><tr><th>Date</th><th>Type</th><th>Requester</th><th>Description</th><th class="r">Amount</th><th>Status</th><th>Paid</th></tr></thead>
        <tbody>${lines.map((it) => `<tr>
          <td style="white-space:nowrap">${esc(fmtDate(it.date))}</td>
          <td>${esc(EXP_TYPES[it.type].replace(/^\S+\s/, ""))}</td>
          <td>${esc(it.who)}</td>
          <td>${esc(it.title)}${it.detail ? `<div class="small">${esc(it.detail)}</div>` : ""}${
            it.type === "petty" && it.lines.length
              ? `<div class="small">${it.lines.map((l) => `${esc(l.keterangan)} — ${esc(money(l.amount, "IDR"))}`).join("<br>")}</div>` : ""
          }</td>
          <td class="r">${it.idr == null ? esc(money(it.amount, it.currency)) : esc(money(it.idr, "IDR"))}${
            it.currency !== "IDR" ? `<div class="small">${esc(money(it.amount, it.currency))}</div>` : ""
          }</td>
          <td>${esc(EXP_STATES[it.state] || it.state)}</td>
          <td style="white-space:nowrap">${it.paidOn ? esc(fmtDate(it.paidOn)) : "—"}${it.batch && it.batch.bank_ref ? `<div class="small">${esc(it.batch.bank_ref)}</div>` : ""}</td>
        </tr>`).join("")}</tbody>
        <tfoot><tr><td colspan="4">Total</td><td class="r">${esc(money(total, "IDR"))}</td><td colspan="2"></td></tr></tfoot>
      </table>
      <div class="sign">
        <div class="box"><div class="line">Prepared by${preparedBy ? " — " + esc(preparedBy) : ""}</div></div>
        <div class="box"><div class="line">Reviewed by</div></div>
      </div>
      <script>window.addEventListener('load',function(){setTimeout(function(){window.print();},250);});<\/script>
      </body></html>`;

    const w = window.open("", "_blank");
    if (!w) { toast("Allow pop-ups for this site to print", "error"); return; }
    w.document.open(); w.document.write(doc); w.document.close();
  }

  // ==========================================================================
  //  VIEW: NAME FINDER (admin) — supplier descriptions → Golf Solutions names
  //  and SKUs. The engine is namefinder.js; this view feeds it the master from
  //  the database and the lines (pasted, or from a supplier invoice), shows
  //  the result on screen, and can hand the hard ones to the AI reader.
  // ==========================================================================
  async function loadMaster(force) {
    if (state.master && !force) return state.master;
    const items = [];
    // PostgREST pages at 1,000 rows; the master is bigger than that
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb.from("product_master").select("sku,name,brand,item_category").order("sku").range(from, from + 999);
      if (error) throw error;
      items.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    state.master = { items, loadedAt: new Date(), index: window.GS_NAMES ? window.GS_NAMES.buildIndex(items) : null };
    return state.master;
  }

  // Brand / Type / Version / Spec 1-3, the way the specification chat laid it
  // out. For engine results they are read off the GS name; the AI fills them
  // in directly.
  function nameParts(r) {
    if (r.version != null && r.specs) return r;
    const name = String(r.name || "");
    const paren = (name.match(/\(([^)]*)\)\s*$/) || [])[1] || "";
    let head = name.replace(/\s*\([^)]*\)\s*$/, "");
    if (r.brand && head.toUpperCase().startsWith(r.brand.toUpperCase())) head = head.slice(r.brand.length).trim();
    if (r.cat && head.toUpperCase().startsWith(r.cat.toUpperCase())) head = head.slice(r.cat.length).trim();
    head = head.replace(/^SHAFT (DRIVER|IRON|HYBRID|PUTTER|FW)( \/ FAIRWAY WOOD)?\s*/i, "").replace(/^(DRIVER|FW|HYBRID|IRON|WEDGE) HEAD\s*/i, "").trim();
    head = head.replace(/^\/\s*FAIRWAY WOOD\s*/i, "").trim();   // "SHAFT DRIVER / FAIRWAY WOOD" names
    r.version = head;
    r.specs = paren ? paren.split("/").map((x) => x.trim()).filter(Boolean).slice(0, 3) : [];
    return r;
  }

  async function renderNames() {
    const root = $("#view-root");
    root.innerHTML = '<div class="loading">Loading the product master…</div>';
    let master;
    try { master = await loadMaster(); }
    catch (err) {
      root.innerHTML = errorBox(
        /product_master/.test(err.message || "")
          ? "The product master table is not set up yet — run setup-product-master.sql and seed-product-master.sql in Supabase."
          : friendlyError(err)
      );
      return;
    }
    if (!window.GS_NAMES) { root.innerHTML = errorBox("namefinder.js did not load — reload the page."); return; }

    // recent supplier invoices, to pull their lines in without retyping
    const { data: invoices } = await sb
      .from("payment_requests").select("id,ref_number,payee_name,items,invoice_date")
      .eq("request_type", "supplier").not("items", "is", null)
      .order("invoice_date", { ascending: false, nullsFirst: false }).limit(60);

    const results = state.namesResults;
    const shown = results ? results.filter((r) => !state.namesOnlyNew || r.status !== "in master") : [];
    const counts = results ? {
      inMaster: results.filter((r) => r.status === "in master").length,
      isNew: results.filter((r) => r.status === "NEW").length,
      unknown: results.filter((r) => r.status === "unknown").length,
    } : null;

    root.innerHTML = `
      <div class="nf-grid">
        <div class="nf-rail">
          <div class="card panel">
            <h3 style="margin:0 0 4px">Lines to name</h3>
            <p class="sub">One product per line, as the supplier wrote it. A quantity after a tab, or “x2”, is kept.</p>
            <select id="nf-invoice" style="margin-bottom:8px">
              <option value="">Load lines from a supplier invoice…</option>
              ${(invoices || []).filter((p) => Array.isArray(p.items) && p.items.length).map((p) =>
                `<option value="${p.id}">${esc(p.ref_number || "—")} · ${esc(p.payee_name || "")} · ${p.items.length} lines</option>`).join("")}
            </select>
            <textarea id="nf-input" rows="14" placeholder="CALLAWAY QUANTUM MAX 10.5&#10;TOUR AD DI-6 S ORANGE&#10;PING G440 SFT 7/22">${esc(state.namesInput || "")}</textarea>
            <div class="modal-actions" style="margin-top:10px">
              <button class="btn btn-primary" id="nf-run">🔎 Find names</button>
              <button class="btn btn-ghost" id="nf-clear">Clear</button>
            </div>
          </div>
          <div class="card panel">
            <h3 style="margin:0 0 4px">Product master</h3>
            <p class="sub" style="margin-bottom:8px"><b>${master.items.length.toLocaleString("en-US")}</b> products loaded${
              master.loadedAt ? " · " + fmtDateTime(master.loadedAt) : ""
            }</p>
            <label class="file-drop" id="nf-master-drop" style="padding:12px">
              <input type="file" id="nf-master-file" accept=".csv,.xlsx,.xls" />
              <span id="nf-master-label">⬆️ Update from an Odoo product export (CSV or XLSX)</span>
            </label>
            <p class="hint" style="margin:8px 0 0">Columns needed: Name, Internal Reference (SKU); Product Category (brand) and Item Category help. Existing SKUs are updated, new ones added, nothing is deleted.</p>
            <p id="nf-master-msg" class="msg"></p>
          </div>
        </div>
        <div class="nf-main">
          ${
            results
              ? `<div class="toolbar" style="margin-bottom:10px">
                  <span class="sub" style="margin:0"><b>${results.length}</b> line${results.length === 1 ? "" : "s"} ·
                    <span class="badge approved">${counts.inMaster} in master</span>
                    <span class="badge pending">${counts.isNew} new</span>
                    ${counts.unknown ? `<span class="badge rejected">${counts.unknown} unknown</span>` : ""}</span>
                  <label class="daterange" style="gap:6px"><input type="checkbox" id="nf-onlynew" ${state.namesOnlyNew ? "checked" : ""} style="width:16px;height:16px;margin:0" /> only new &amp; unknown</label>
                  <span class="spacer"></span>
                  <button class="btn btn-ghost btn-sm" id="nf-ai" title="Send the lines and their nearest master items to the AI reader to settle the hard ones">✨ Refine with AI</button>
                  <button class="btn btn-ghost btn-sm" id="nf-copy">📋 Copy table</button>
                </div>
                <div class="card table-wrap"><table class="nf-table">
                  <thead><tr><th>#</th><th>Qty</th><th>Original</th><th>Brand</th><th>Type</th><th>Version</th><th>Spec 1</th><th>Spec 2</th><th>Spec 3</th><th>GS name · SKU</th><th>Status</th></tr></thead>
                  <tbody>${shown.map(nameParts).map((r) => `
                    <tr class="nf-${r.status === "in master" ? "ok" : r.status === "NEW" ? "new" : "unk"}">
                      <td class="paytiny">${r.i + 1}</td>
                      <td class="amount">${r.qty}</td>
                      <td>${esc(r.text)}${
                        (r.nearest || []).length
                          ? `<details class="nf-near"><summary>nearest in master</summary>${(r.nearest || []).slice(0, 3).map((n) =>
                              `<div><b>${esc(n.sku)}</b> ${esc(n.name)}<div style="color:var(--amber)">${esc(n.differs)}</div></div>`).join("")}</details>`
                          : ""
                      }</td>
                      <td>${esc(r.brand || "—")}</td>
                      <td>${esc(r.cat || "—")}</td>
                      <td>${esc(r.version || "—")}</td>
                      <td>${esc((r.specs || [])[0] || "")}</td>
                      <td>${esc((r.specs || [])[1] || "")}</td>
                      <td>${esc((r.specs || [])[2] || "")}</td>
                      <td><div style="font-weight:600">${esc(r.name || "—")}</div><div class="paytiny" style="white-space:nowrap">${esc(r.sku || "—")}</div>${
                        r.note ? `<div class="nf-note">${esc(r.note)}</div>` : ""
                      }</td>
                      <td><span class="badge ${r.status === "in master" ? "approved" : r.status === "NEW" ? "pending" : "rejected"}">${esc(r.status)}</span>${r.ai ? '<div class="paytiny">✨ AI</div>' : ""}</td>
                    </tr>`).join("")}</tbody>
                </table></div>`
              : `<div class="card panel empty"><div class="big">🔎</div><h3>Paste lines, or pick an invoice</h3>
                  <p class="sub">Each line is matched to the product master. A match with the same spec is <b>in master</b>; a known model in a new spec gets a proposed name and SKU in the house convention; anything else is marked unknown with the nearest items to compare.</p></div>`
          }
        </div>
      </div>`;

    const input = $("#nf-input");
    input.addEventListener("input", () => (state.namesInput = input.value));
    $("#nf-invoice").addEventListener("change", (e) => {
      const p = (invoices || []).find((x) => x.id === e.target.value);
      if (!p) return;
      input.value = p.items.map((it) => `${it.item_name || ""}\t${it.qty || 1}`).join("\n");
      state.namesInput = input.value;
      runNames();
    });
    const runNames = () => {
      const lines = window.GS_NAMES.parseLines(input.value);
      if (!lines.length) { toast("Paste at least one line", "error"); return; }
      const idx = master.index || (master.index = window.GS_NAMES.buildIndex(master.items));
      state.namesResults = lines.map((l, i) => ({ i, qty: l.qty, ...window.GS_NAMES.analyzeLine(l.desc, idx) }));
      renderNames();
    };
    $("#nf-run").addEventListener("click", runNames);
    $("#nf-clear").addEventListener("click", () => { state.namesInput = ""; state.namesResults = null; renderNames(); });
    $("#nf-onlynew")?.addEventListener("change", (e) => { state.namesOnlyNew = e.target.checked; renderNames(); });
    $("#nf-copy")?.addEventListener("click", () => {
      const rows = [["#", "Qty", "Original", "Brand", "Type", "Version", "Spec 1", "Spec 2", "Spec 3", "GS name", "GS SKU", "Status", "Note", "Nearest in master"]]
        .concat(shown.map(nameParts).map((r) => [r.i + 1, r.qty, r.text, r.brand, r.cat, r.version, (r.specs || [])[0] || "", (r.specs || [])[1] || "", (r.specs || [])[2] || "",
          r.name, r.sku, r.status, r.note || "", (r.nearest || []).map((n) => `${n.sku} ${n.name} (${n.differs})`).join(" | ")]));
      const tsv = rows.map((row) => row.map((c) => String(c ?? "").replace(/\t|\n/g, " ")).join("\t")).join("\n");
      navigator.clipboard.writeText(tsv).then(() => toast("Table copied — paste into a sheet")).catch(() => toast("Could not copy", "error"));
    });
    $("#nf-ai")?.addEventListener("click", () => refineNamesWithAi($("#nf-ai")));
    $("#nf-master-file").addEventListener("change", (e) => importMaster(e.target.files[0]));
  }

  // The deterministic engine is right on clean lines; the AI reader settles
  // the rest with the nearest master items in front of it. Only lines not
  // already matched are sent, with their candidates, so the call stays small.
  async function refineNamesWithAi(btnEl) {
    let btn = btnEl;
    const results = state.namesResults || [];
    const todo = results.filter((r) => r.status !== "in master");
    if (!todo.length) { toast("Every line is already matched"); return; }
    btn.disabled = true;
    try {
      // a few lines per call: the reader may search the web for each one, and
      // the function has to answer inside the edge time limit
      const BATCH = 8;
      let done = 0, changed = 0, searches = 0;
      for (let at = 0; at < todo.length; at += BATCH) {
        const slice = todo.slice(at, at + BATCH);
        btn.textContent = `✨ Identifying ${done + 1}–${Math.min(done + slice.length, todo.length)} of ${todo.length}…`;
        const payload = slice.map((r) => ({
          i: r.i, description: r.text, draft: { status: r.status, name: r.name, sku: r.sku },
          candidates: (r.nearest || []).map((n) => ({ sku: n.sku, name: n.name })),
        }));
        const { data, error } = await sb.functions.invoke("swift-action", { body: { mode: "match_names", lines: payload } });
        if (error) {
          let detail = "";
          try { detail = (await error.context?.json())?.error || ""; } catch { /* ignore */ }
          throw new Error(detail || "The AI reader is not available — the parse-po function needs redeploying with match_names.");
        }
        if (data?.error) throw new Error(data.error);
        searches += Number(data.searches) || 0;
        const byI = Object.fromEntries((data.results || []).map((x) => [x.i, x]));
        slice.forEach((r) => {
          const a = byI[r.i]; if (!a) return;
          const status = a.status === "in master" ? "in master" : a.status === "new" ? "NEW" : "unknown";
          if (status !== r.status || (a.gs_sku && a.gs_sku !== r.sku) || (a.gs_name && a.gs_name !== r.name)) changed++;
          Object.assign(r, {
            status, sku: a.gs_sku || r.sku, name: a.gs_name || r.name, brand: a.brand || r.brand, cat: a.type || r.cat,
            version: a.version || "", specs: [a.spec1, a.spec2, a.spec3].map((x) => String(x || "").trim()),
            note: a.note || "", ai: true,
          });
        });
        done += slice.length;
        renderNames();                      // show each batch as it lands
        btn = $("#nf-ai"); if (btn) { btn.disabled = true; }
      }
      toast(`AI identified ${todo.length} line(s) · ${changed} changed${searches ? ` · ${searches} web search${searches === 1 ? "" : "es"}` : ""}`);
      renderNames();
    } catch (err) {
      toast(err.message || "AI refine failed", "error");
      btn = $("#nf-ai"); if (btn) { btn.disabled = false; btn.textContent = "✨ Refine with AI"; }
    }
  }

  // Refresh the master from an Odoo product export — CSV straight away, XLSX
  // through SheetJS loaded on demand. Header names are matched loosely so an
  // export in Indonesian or with extra columns still works.
  async function importMaster(file) {
    if (!file) return;
    const msg = $("#nf-master-msg"); const label = $("#nf-master-label");
    msg.className = "msg"; msg.textContent = "Reading " + file.name + "…";
    try {
      let rows;
      if (/\.xlsx?$/i.test(file.name)) {
        if (!window.XLSX) await new Promise((ok, fail) => {
          const sc = document.createElement("script");
          sc.src = "https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js"; sc.onload = ok;
          sc.onerror = () => fail(new Error("Could not load the spreadsheet reader")); document.head.appendChild(sc);
        });
        const wb = window.XLSX.read(await file.arrayBuffer(), { type: "array" });
        rows = window.XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: "" });
      } else {
        rows = parseCsv(await file.text());
      }
      const head = (rows[0] || []).map((h) => String(h).trim().toLowerCase());
      const col = (...names) => head.findIndex((h) => names.some((n) => h === n || h.includes(n)));
      const cName = col("name", "nama"), cSku = col("internal reference", "default_code", "sku", "referensi"),
        cBrand = col("product category", "kategori produk", "brand"), cCat = col("item category", "kategori item"),
        cCost = col("cost", "biaya"), cW = col("weight");
      if (cName < 0 || cSku < 0) throw new Error("Need at least a Name column and an Internal Reference (SKU) column.");
      const items = rows.slice(1).map((r) => ({
        sku: String(r[cSku] || "").trim(), name: String(r[cName] || "").trim(),
        brand: cBrand > -1 ? String(r[cBrand] || "").trim() || null : null,
        item_category: cCat > -1 ? String(r[cCat] || "").trim() || null : null,
        cost: cCost > -1 && r[cCost] !== "" && !isNaN(Number(r[cCost])) ? Number(r[cCost]) : null,
        weight_g: cW > -1 && r[cW] !== "" && !isNaN(Number(r[cW])) ? Number(r[cW]) : null,
        updated_by: state.user.id,
      })).filter((x) => x.sku && x.name);
      if (!items.length) throw new Error("No rows with both a name and a SKU.");
      for (let i = 0; i < items.length; i += 200) {
        msg.textContent = `Saving ${Math.min(i + 200, items.length)} of ${items.length}…`;
        const { error } = await sb.from("product_master").upsert(items.slice(i, i + 200), { onConflict: "sku" });
        if (error) throw error;
      }
      msg.className = "msg ok"; msg.textContent = `Master updated — ${items.length} products from ${file.name} ✔`;
      label.textContent = "⬆️ Update from an Odoo product export (CSV or XLSX)";
      await loadMaster(true);
      if (state.namesResults) { state.namesResults = null; }
      renderNames();
    } catch (err) {
      msg.className = "msg error"; msg.textContent = friendlyError(err);
    }
  }
  // a small CSV reader that respects quotes — Odoo exports quote names with commas
  function parseCsv(text) {
    const rows = []; let row = [], cell = "", q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
      else if (ch === '"') q = true;
      else if (ch === ",") { row.push(cell); cell = ""; }
      else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
      else cell += ch;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows.filter((r) => r.some((c) => String(c).trim()));
  }

  // ==========================================================================
  //  VIEW: PETTY CASH CODER (admin) — codes petty cash lines to the Odoo chart
  //  of accounts. The coder itself is the page in coder.js (brought in from the
  //  Claude artifact), rendered into an iframe; this view feeds it the claims.
  // ==========================================================================
  function renderCoder() {
    const root = $("#view-root");
    const today = new Date();
    if (!state.coderFrom) state.coderFrom = new Date(today.getFullYear(), today.getMonth(), 1).toISOString().slice(0, 10);
    if (!state.coderTo) state.coderTo = today.toISOString().slice(0, 10);

    root.innerHTML = `
      <div class="toolbar filters" style="margin-top:0">
        <label class="daterange">Claim date from <input type="date" id="cd-from" value="${esc(state.coderFrom)}" /></label>
        <label class="daterange">to <input type="date" id="cd-to" value="${esc(state.coderTo)}" /></label>
        <label class="daterange" style="gap:6px"><input type="checkbox" id="cd-paid" ${state.coderPaidOnly ? "checked" : ""} style="width:16px;height:16px;margin:0" /> paid only</label>
        <button class="btn btn-primary btn-sm" id="cd-load">⬇️ Load from petty cash claims</button>
        <span class="fx-hint" id="cd-note"></span>
      </div>
      <iframe id="coder-frame" class="coder-frame" title="Petty Cash Coder"></iframe>`;
    // the page lives in coder.js and is written into the frame here — there is
    // no coder.html to open without logging in
    $("#coder-frame").srcdoc = window.GS_CODER_HTML || "<p style='font-family:sans-serif;padding:20px'>The coder did not load — reload the page.</p>";

    $("#cd-from").addEventListener("change", (e) => (state.coderFrom = e.target.value));
    $("#cd-to").addEventListener("change", (e) => (state.coderTo = e.target.value));
    $("#cd-paid").addEventListener("change", (e) => (state.coderPaidOnly = e.target.checked));

    $("#cd-load").addEventListener("click", async () => {
      const btn = $("#cd-load"), note = $("#cd-note");
      btn.disabled = true; note.textContent = "Loading…";
      try {
        // approved claims in the window; "paid only" narrows to settled ones
        let q = sb.from("petty_cash_claims").select("id,requester_id,claim_date,created_at,status,paid_at,title")
          .eq("status", "approved").order("claim_date", { ascending: false });
        if (state.coderFrom) q = q.gte("claim_date", state.coderFrom);
        if (state.coderTo) q = q.lte("claim_date", state.coderTo);
        if (state.coderPaidOnly) q = q.not("paid_at", "is", null);
        const { data: claims, error } = await q;
        if (error) throw error;
        if (!claims || !claims.length) { note.textContent = "No approved petty cash claims in that range."; return; }

        const ids = claims.map((c) => c.id);
        const { data: lines, error: lErr } = await sb
          .from("petty_cash_lines").select("claim_id,keterangan,amount,position").in("claim_id", ids).order("position");
        if (lErr) throw lErr;

        const who = [...new Set(claims.map((c) => c.requester_id))];
        const nameMap = {};
        if (who.length) {
          const { data: profs } = await sb.from("profiles").select("id,full_name,email").in("id", who);
          (profs || []).forEach((p) => (nameMap[p.id] = p.full_name || p.email));
        }
        const byClaim = Object.fromEntries(claims.map((c) => [c.id, c]));
        // the coder's own paste format: requester ⇥ description ⇥ date ⇥ amount ⇥ status
        const fmt = (d) => d ? new Date(d).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "";
        const text = (lines || []).map((ln) => {
          const c = byClaim[ln.claim_id];
          return [
            nameMap[c.requester_id] || "—",
            String(ln.keterangan || "").replace(/\s+/g, " ").trim(),
            fmt(c.claim_date || c.created_at),
            "IDR " + Math.round(Number(ln.amount) || 0).toLocaleString("en-US"),
            c.paid_at ? "paid" : "approved",
          ].join("\t");
        }).join("\n");

        const frame = $("#coder-frame");
        frame.contentWindow.postMessage({ type: "gs-lines", text, count: (lines || []).length }, location.origin);
        note.textContent = `${(lines || []).length} lines from ${claims.length} claim${claims.length === 1 ? "" : "s"}`;
      } catch (err) {
        note.textContent = "";
        toast(friendlyError(err), "error");
      } finally {
        btn.disabled = false;
      }
    });
  }

  // ==========================================================================
  //  VIEW: SITE OPS TRACKING (admin) — all receiving + movements, with reports
  // ==========================================================================
  async function renderTracking() {
    const root = $("#view-root");
    root.innerHTML = '<div class="loading">Loading…</div>';
    await loadUsers();

    const mod = state.trackModule;
    const seg = `
      <div class="seg">
        <button data-mod="receiving" class="${mod === "receiving" ? "active" : ""}">📥 Receiving</button>
        <button data-mod="movement" class="${mod === "movement" ? "active" : ""}">🔄 Transfers</button>
      </div>`;

    const filterSets = {
      receiving: [["pending", "To check"], ["partial", "Partly received"], ["confirmed", "Confirmed"], ["all", "All"]],
      movement: [["pending", "Pending"], ["preparing", "Preparing"], ["completed", "Completed"], ["all", "All"]],
    };
    const validKeys = filterSets[mod].map((x) => x[0]);
    if (!validKeys.includes(state.trackFilter)) state.trackFilter = "all";

    // Every record of the module. The status pills and the search both narrow
    // this list in the browser, so a search can say what another status holds.
    const table = mod === "receiving" ? "receiving_orders" : "store_movements";
    const all = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb
        .from(table).select("*").order("created_at", { ascending: false }).order("id").range(from, from + 999);
      if (error) { root.innerHTML = errorBox(error.message); return; }
      all.push(...(data || []));
      if (!data || data.length < 1000) break;
    }

    // ---- search ------------------------------------------------------------
    // Receiving: item, supplier, invoice / PO number, as on the Receiving page.
    // Transfers: item, site, or the people on the row. Item names (and the
    // invoices receivings were started from) are read once, on the first search.
    const noun = mod === "receiving" ? "receiving order" : "transfer";
    let extra = null, extraLoad = null;
    const loadExtra = () =>
      extraLoad ||
      (extraLoad = (async () => {
        let found = { lines: {}, invoices: {} };
        try {
          if (mod === "receiving") {
            const [lines, invoices] = await Promise.all([
              itemNamesBy("receiving_lines", "order_id"), linkedInvoices(all)]);
            found = { lines, invoices };
          } else {
            found = { lines: await itemNamesBy("movement_lines", "movement_id"), invoices: {} };
          }
        } catch (_) { /* search what is already on the page */ }
        extra = found;
      })());
    const linesOf = (x) => (extra && extra.lines[x.id]) || [];
    const invoiceOf = (r) => (extra && extra.invoices[r.payment_request_id]) || null;
    const moveShown = (m) =>
      [m.from_location, m.to_location, userName(m.created_by), userName(m.completed_by || m.assigned_to)];
    const hit = (x, ts) =>
      mod === "receiving"
        ? recvHit(x, invoiceOf(x), linesOf(x), ts)
        : hasAll([...moveShown(x), ...linesOf(x)].join("\n"), ts);
    const whyOf = (x, ts) =>
      mod === "receiving"
        ? recvWhy(x, invoiceOf(x), linesOf(x), ts)
        : matchWhy(moveShown(x), [...new Set(linesOf(x))].map((text) => ({ text })), ts);

    const pills = filterSets[mod]
      .map(([key, label]) => `<button class="filter-pill" data-filter="${key}">${label}</button>`)
      .join("");
    // the search box and the pills stay put; only the list under them is redrawn
    root.innerHTML = seg + `
      <div class="toolbar">${searchBoxHtml("track-search", state.trackSearch,
        mod === "receiving" ? "Search item, supplier or invoice no…" : "Search item, site or person…")}</div>
      <div class="toolbar">${pills}</div>
      <div id="track-body"></div>`;
    const body = $("#track-body");
    const setSearch = wireSearchBox("track-search", (text) => { state.trackSearch = text; draw(); });

    $$(".seg button", root).forEach((b) =>
      b.addEventListener("click", () => { state.trackModule = b.dataset.mod; renderTracking(); })
    );
    $$(".filter-pill", root).forEach((p) =>
      p.addEventListener("click", () => { state.trackFilter = p.dataset.filter; draw(); })
    );

    function draw() {
      const ts = termsOf(state.trackSearch);
      const searching = ts.length > 0;
      if (searching && !extra) loadExtra().then(() => { if (body.isConnected) draw(); });
      const hl = (v) => markTerms(v, ts);
      const f = state.trackFilter;
      $$(".filter-pill", root).forEach((p) => p.classList.toggle("active", p.dataset.filter === f));

      const found = searching ? all.filter((x) => hit(x, ts)) : all;
      const rows = f === "all" ? found : found.filter((x) => x.status === f);
      // matches the chosen status is hiding
      const elsewhere = searching ? found.length - rows.length : 0;

      let html = elsewhere && rows.length ? searchMore(elsewhere, noun) : "";
      if (!rows.length) {
        html += searching
          ? searchEmpty(state.trackSearch, noun, elsewhere, !extra)
          : '<div class="card panel empty"><div class="big">📦</div><h3>Nothing here</h3><p class="sub">No items in this filter.</p></div>';
      } else if (mod === "receiving") {
        html += `<div class="card table-wrap"><table>
          <thead><tr><th>Ref / PO</th><th>Supplier</th><th>Site</th><th>Checker</th><th>Status</th><th>Date</th><th></th></tr></thead>
          <tbody>${rows
            .map(
              (r) => `<tr data-id="${r.id}">
                <td>${hl(r.ref_number || "—")}</td>
                <td>${hl(r.supplier || "—")}${whyOf(r, ts)}</td>
                <td>${esc(r.location)}</td>
                <td>${esc(userName(r.assigned_to))}</td>
                <td>${recvBadge(r)}</td>
                <td>${fmtDate(r.confirmed_at || r.created_at)}</td>
                <td>${r.status !== "pending" ? `<button class="btn btn-ghost btn-sm row-print" data-id="${r.id}">🖨️</button>` : ""}</td>
              </tr>`
            )
            .join("")}</tbody></table></div>`;
      } else {
        html += `<div class="card table-wrap"><table>
          <thead><tr><th>Route</th><th>Requested by</th><th>Moved by</th><th>Status</th><th>Date</th><th></th></tr></thead>
          <tbody>${rows
            .map(
              (m) => `<tr data-id="${m.id}">
                <td><b>${hl(m.from_location)}</b> → <b>${hl(m.to_location)}</b>${whyOf(m, ts)}</td>
                <td>${hl(userName(m.created_by))}</td>
                <td>${hl(userName(m.completed_by || m.assigned_to))}</td>
                <td><span class="badge ${m.status}">${m.status}</span></td>
                <td>${fmtDate(m.completed_at || m.created_at)}</td>
                <td>${m.status === "completed" ? `<button class="btn btn-ghost btn-sm row-print" data-id="${m.id}">🖨️</button>` : ""}</td>
              </tr>`
            )
            .join("")}</tbody></table></div>`;
      }
      body.innerHTML = html;

      $$("[data-show-all]", body).forEach((b) =>
        b.addEventListener("click", (e) => { e.preventDefault(); state.trackFilter = "all"; draw(); })
      );
      $$("[data-clear-search]", body).forEach((b) => b.addEventListener("click", () => setSearch("")));
      // row click -> reuse the standard detail modals
      $$("tbody tr", body).forEach((tr) =>
        tr.addEventListener("click", (e) => {
          if (e.target.closest(".row-print")) return;
          const rec = rows.find((x) => x.id === tr.dataset.id);
          if (!rec) return;
          if (mod === "receiving") openReceivingDetail(rec);
          else openMovementDetail(rec);
        })
      );
      // one-click report from the list
      $$(".row-print", body).forEach((b) =>
        b.addEventListener("click", async (e) => {
          e.stopPropagation();
          const rec = rows.find((x) => x.id === b.dataset.id);
          if (!rec) return;
          if (mod === "receiving") {
            const { data: lines } = await sb.from("receiving_lines").select("*").eq("order_id", rec.id).order("position");
            printReceivingReport(rec, lines || []);
          } else {
            const { data: lines } = await sb.from("movement_lines").select("*").eq("movement_id", rec.id).order("position");
            printMovementReport(rec, lines || []);
          }
        })
      );
    }
    draw();
  }

  // ==========================================================================
  //  VIEW: ADMIN
  // ==========================================================================
  // What each Admin Approvals module can be sorted, searched and dated by.
  // Accessors take (row, nameMap) so the requester reads like a column of the
  // table even though the name lives in another one.
  const who = (r, n) => (n[r.requester_id] || "").toLowerCase();
  const num = (v) => (v == null || v === "" || Number.isNaN(Number(v)) ? -1 : Number(v));
  const ADMIN_COLS = {
    payment: {
      date: (r) => r.transaction_date || r.created_at || "",
      dateLabel: "Transfer date",
      placeholder: "Search title, payee, invoice no, item…",
      sorts: {
        requester: who,
        title: (r) => (r.title || "").toLowerCase(),
        payee: (r) => (r.payee_name || "").toLowerCase(),
        // sort by one currency so foreign and rupiah invoices can be compared
        amount: (r) => { const v = idrValue("payment", r); return v == null ? -1 : v; },
        date: (r) => r.transaction_date || r.created_at || "",
        status: (r) => r.status || "",
      },
      search: (r, n) => [
        n[r.requester_id], r.title, r.payee_name, r.ref_number, r.buyer, r.description, r.bank_name,
        ...(Array.isArray(r.items) ? r.items.map((i) => `${i.item_name} ${i.item_code || ""}`) : []),
      ].join(" "),
    },
    trip: {
      date: (r) => r.trip_date || r.created_at || "",
      dateLabel: "Trip date",
      placeholder: "Search purpose, claimant, vehicle…",
      sorts: {
        requester: who,
        purpose: (r) => (r.trip_purpose || "").toLowerCase(),
        vehicle: (r) => (r.vehicle_option || "").toLowerCase(),
        km: (r) => num(r.total_km),
        amount: (r) => num(r.amount),
        date: (r) => r.trip_date || r.created_at || "",
        status: (r) => r.status || "",
      },
      search: (r, n) => [
        n[r.requester_id], r.claimant_name, r.trip_purpose, r.vehicle_option,
        (r.claim_items || []).join(" "), r.claim_items_other,
      ].join(" "),
    },
    petty: {
      date: (r) => r.claim_date || r.created_at || "",
      dateLabel: "Claim date",
      placeholder: "Search title or claimant…",
      sorts: {
        requester: who,
        title: (r) => (r.title || "").toLowerCase(),
        date: (r) => r.claim_date || r.created_at || "",
        amount: (r) => num(r.total_amount),
        status: (r) => r.status || "",
      },
      search: (r, n) => [n[r.requester_id], r.title].join(" "),
    },
  };
  const DEFAULT_ADMIN_SORT = { key: "date", dir: "desc" };

  async function renderAdmin() {
    const root = $("#view-root");
    const mod = state.adminModule;
    const table = TYPES[mod].table;
    root.innerHTML = '<div class="loading">Loading…</div>';

    let query = sb.from(table).select("*").order("created_at", { ascending: false });
    if (state.adminFilter !== "all") query = query.eq("status", state.adminFilter);

    const { data, error } = await query;
    if (error) { root.innerHTML = errorBox(error.message); return; }

    // approved/all tabs: split into "not yet paid" + payment batches
    const showBatches = state.adminFilter === "approved" || state.adminFilter === "all";

    // Batches and names are read from everything fetched, not from what the
    // filters leave on screen, so the requester list stays complete and a
    // batch heading still knows who made the payment.
    const batchIds = [...new Set(data.filter((r) => r.paid_at).map((r) => r.batch_id).filter(Boolean))];
    const batchMap = {};
    if (batchIds.length) {
      const { data: batches } = await sb.from("disbursement_batches").select("*").in("id", batchIds);
      (batches || []).forEach((bt) => (batchMap[bt.id] = bt));
    }

    // fetch names: requesters + who paid + batch creators
    const ids = [
      ...new Set([
        ...data.map((r) => r.requester_id),
        ...data.map((r) => r.paid_by).filter(Boolean),
        ...Object.values(batchMap).map((bt) => bt.created_by),
      ]),
    ].filter(Boolean);
    const nameMap = {};
    if (ids.length) {
      const { data: profs } = await sb.from("profiles").select("id,full_name,email").in("id", ids);
      (profs || []).forEach((p) => (nameMap[p.id] = p.full_name || p.email));
    }

    // ---- search, requester and date filters, then the chosen sort ---------
    const cols = ADMIN_COLS[mod];
    const q = (state.adminSearch || "").trim().toLowerCase();
    const matches = (r) => {
      if (state.adminWho && r.requester_id !== state.adminWho) return false;
      const d = String(cols.date(r) || "").slice(0, 10);
      if (state.adminFrom && d < state.adminFrom) return false;
      if (state.adminTo && d > state.adminTo) return false;
      if (state.adminPaidFrom || state.adminPaidTo) {
        // the day the money moved: the transfer date on the item's payment
        // batch — the same date its payment section is headed with below
        const bt = batchMap[r.batch_id];
        const pd = r.paid_at ? (bt && bt.paid_date) || String((bt && bt.created_at) || r.paid_at).slice(0, 10) : "";
        if (!inPaidRange(pd, state.adminPaidFrom, state.adminPaidTo)) return false;
      }
      if (!q) return true;
      return cols.search(r, nameMap).toLowerCase().includes(q);
    };
    const shown = data.filter(matches);

    const sort = state.adminSort[mod] || DEFAULT_ADMIN_SORT;
    const sortVal = cols.sorts[sort.key] || cols.sorts.date;
    const sortDir = sort.dir === "asc" ? 1 : -1;
    shown.sort((a, b) => {
      const va = sortVal(a, nameMap), vb = sortVal(b, nameMap);
      if (va < vb) return -sortDir;
      if (va > vb) return sortDir;
      return 0;
    });

    const paidRows = showBatches ? shown.filter((r) => r.paid_at) : [];
    const unpaidRows = showBatches ? shown.filter((r) => !r.paid_at) : shown;

    const seg = `
      <div class="seg">
        <button data-mod="payment" class="${mod === "payment" ? "active" : ""}">💳 Payment Requests</button>
        <button data-mod="trip" class="${mod === "trip" ? "active" : ""}">🚗 Trip Reimbursements</button>
        <button data-mod="petty" class="${mod === "petty" ? "active" : ""}">🧾 Petty Cash</button>
      </div>`;

    const filters = ["pending", "approved", "rejected", "cancelled", "all"];
    const pills =
      filters
        .map(
          (f) =>
            `<button class="filter-pill ${f === state.adminFilter ? "active" : ""}" data-filter="${f}">${
              f[0].toUpperCase() + f.slice(1)
            }</button>`
        )
        .join("") +
      (mod === "payment"
        ? '<span class="spacer"></span>' +
          (googleSyncOn()
            ? '<button class="btn btn-ghost btn-sm" id="sync-google">☁️ Sync to Google Sheets</button> '
            : "") +
          '<button class="btn btn-ghost btn-sm" id="export-purchasing">⬇️ Export for GS Purchasing</button>'
        : "");

    const people = [...new Set(data.map((r) => r.requester_id).filter(Boolean))]
      .map((id) => [id, nameMap[id] || "—"])
      .sort((a, b) => a[1].localeCompare(b[1]));
    const narrowed = state.adminSearch || state.adminWho || state.adminFrom || state.adminTo ||
      state.adminPaidFrom || state.adminPaidTo;
    const filterBar = `
      <div class="toolbar filters">
        <input id="adm-search" placeholder="${esc(cols.placeholder)}" value="${esc(state.adminSearch || "")}"
               style="max-width:300px" />
        <select id="adm-who" title="Requester">
          <option value="">Everyone</option>
          ${people
            .map(([id, n]) => `<option value="${id}"${state.adminWho === id ? " selected" : ""}>${esc(n)}</option>`)
            .join("")}
        </select>
        <span class="range-pair"><label class="daterange">${esc(cols.dateLabel)} from
          <input type="date" id="adm-from" value="${esc(state.adminFrom || "")}" /></label>
        <label class="daterange">to
          <input type="date" id="adm-to" value="${esc(state.adminTo || "")}" /></label></span>
        <span class="range-pair"><label class="daterange" title="The transfer date of the payment — shows only paid items">Paid from
          <input type="date" id="adm-paid-from" value="${esc(state.adminPaidFrom || "")}" /></label>
        <label class="daterange">to
          <input type="date" id="adm-paid-to" value="${esc(state.adminPaidTo || "")}" /></label></span>
        ${
          narrowed
            ? `<span class="fx-hint">${shown.length} of ${data.length}</span>
               <button class="btn btn-ghost btn-sm" id="adm-clear">✕ Clear filters</button>`
            : ""
        }
      </div>`;

    const tableFn = mod === "trip" ? tripsTable : mod === "petty" ? pettyTable : requestsTable;
    const tOpts = { sort };
    let printable = {};

    let body;
    if (!shown.length) {
      body =
        '<div class="card panel empty"><div class="big">✅</div><h3>Nothing here</h3>' +
        `<p class="sub">${
          narrowed ? "No items match these filters." : `No ${state.adminFilter === "all" ? "" : state.adminFilter} items.`
        }</p></div>`;
    } else if (!showBatches) {
      body = tableFn(shown, true, nameMap, state.adminFilter === "pending", tOpts);
    } else {
      body = "";
      const printBtn = (key) =>
        `<span class="spacer"></span><button class="btn btn-ghost btn-sm print-sec" data-sec="${esc(key)}" title="Print this section">🖨️ Print</button>`;
      printable = {};
      if (unpaidRows.length) {
        printable.unpaid = { rows: unpaidRows, batch: null };
        body +=
          `<details class="batch-sec" open><summary class="section-h">⏳ Not yet paid (${unpaidRows.length})${printBtn("unpaid")}</summary>` +
          tableFn(unpaidRows, true, nameMap, false, tOpts) +
          `</details>`;
      }
      // group paid items into payment batches (fallback: identical paid_at = one payment)
      const batchGroups = {};
      paidRows.forEach((r) => {
        const k = r.batch_id || "t:" + r.paid_at;
        (batchGroups[k] = batchGroups[k] || []).push(r);
      });
      // A payment is dated by the day the money moved — the transfer date on
      // the batch — not by the moment somebody keyed the entry in.
      const dayOf = (k) =>
        batchMap[k]?.paid_date ||
        String(batchMap[k]?.created_at || batchGroups[k][0].paid_at || "").slice(0, 10);
      // two transfers on the same day keep the order they were entered in
      const seqOf = (k) => String(batchMap[k]?.created_at || batchGroups[k][0].paid_at || "");
      const keys = Object.keys(batchGroups).sort((a, b) => {
        if (dayOf(a) !== dayOf(b)) return dayOf(a) < dayOf(b) ? 1 : -1;
        return seqOf(a) < seqOf(b) ? 1 : -1;
      });
      for (const k of keys) {
        const rows = batchGroups[k];
        const payer = batchMap[k]?.created_by || rows[0].paid_by;
        const totals = {};
        rows.forEach((r) => {
          const cur = TYPES[mod].currency(r) || "IDR";
          totals[cur] = (totals[cur] || 0) + Number(TYPES[mod].amount(r) || 0);
        });
        const totalStr = Object.entries(totals).map(([c, v]) => money(v, c)).join(" + ");
        // who the money went to — far more scannable than a bank reference,
        // which is still on each row's detail if it's ever needed
        const payees = [
          ...new Set(
            rows.map((r) =>
              mod === "payment" ? r.payee_name || "—" : nameMap[r.requester_id] || "—"
            )
          ),
        ];
        const payeeStr =
          payees.slice(0, 2).join(", ") + (payees.length > 2 ? ` +${payees.length - 2} more` : "");

        printable[k] = { rows, batch: batchMap[k] || null, payer, day: dayOf(k) };
        body +=
          `<details class="batch-sec"><summary class="section-h paid">💸 ${fmtDate(dayOf(k))} · <b>${esc(payeeStr)}</b> · ${rows.length} item${rows.length === 1 ? "" : "s"} · <b>${totalStr}</b>${batchMap[k]?.fees ? ` + ${money(batchMap[k].fees, batchMap[k].currency || "IDR")} fees` : ""} · <span class="fx-hint">by ${esc(nameMap[payer] || "—")}</span>${printBtn(k)}</summary>` +
          tableFn(rows, true, nameMap, false, tOpts) +
          `</details>`;
      }
    }

    // Shows once a row is ticked: how many, what they come to, and the two
    // decisions. It sits after the list and sticks to the bottom of the window,
    // so the total stays in view however far down the ticking goes.
    const bulkBar = `
      <div id="bulk-bar" class="selbar hidden">
        <div>
          <div class="selbar-count" id="bulk-count"></div>
          <div class="selbar-total" id="bulk-total"></div>
        </div>
        <div class="selbar-actions">
          <button class="btn btn-success btn-sm" id="bulk-approve">✔ Approve selected</button>
          <button class="btn btn-danger btn-sm" id="bulk-reject">✕ Reject selected</button>
        </div>
      </div>`;

    root.innerHTML = seg + `<div class="toolbar">${pills}</div>` + filterBar + body + bulkBar;

    $$(".seg button").forEach((b) =>
      b.addEventListener("click", () => {
        state.adminModule = b.dataset.mod;
        renderAdmin();
      })
    );
    $$(".filter-pill").forEach((p) =>
      p.addEventListener("click", () => {
        state.adminFilter = p.dataset.filter;
        renderAdmin();
      })
    );
    // sorting: same column flips direction, a new one starts the way people
    // expect to read it — newest and largest first, names A–Z
    $$("th.sortable", root).forEach((h) =>
      h.addEventListener("click", () => {
        const key = h.dataset.sort;
        state.adminSort[mod] =
          sort.key === key
            ? { key, dir: sort.dir === "asc" ? "desc" : "asc" }
            : { key, dir: ["date", "amount", "km"].includes(key) ? "desc" : "asc" };
        renderAdmin();
      })
    );
    const search = $("#adm-search", root);
    let typing;
    search?.addEventListener("input", () => {
      clearTimeout(typing);
      typing = setTimeout(async () => {
        state.adminSearch = search.value;
        await renderAdmin();
        const again = $("#adm-search");
        if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
      }, 250);
    });
    const onFilter = (id, prop) =>
      $("#" + id, root)?.addEventListener("change", (e) => { state[prop] = e.target.value; renderAdmin(); });
    onFilter("adm-who", "adminWho");
    onFilter("adm-from", "adminFrom");
    onFilter("adm-to", "adminTo");
    const onPaid = (id, prop) =>
      $("#" + id, root)?.addEventListener("change", (e) => {
        state[prop] = e.target.value;
        // paid items sit under Approved — on any other tab a pay-date range would show nothing
        if (e.target.value && state.adminFilter !== "approved" && state.adminFilter !== "all") state.adminFilter = "approved";
        renderAdmin();
      });
    onPaid("adm-paid-from", "adminPaidFrom");
    onPaid("adm-paid-to", "adminPaidTo");
    $("#adm-clear", root)?.addEventListener("click", () => {
      state.adminSearch = state.adminWho = state.adminFrom = state.adminTo = "";
      state.adminPaidFrom = state.adminPaidTo = "";
      renderAdmin();
    });
    wireRowClicks(root, shown, true, nameMap, mod);
    // a button inside <summary> would also toggle the section — stop that
    $$(".print-sec", root).forEach((b) =>
      b.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const sec = printable[b.dataset.sec];
        if (sec) printApprovalSection(mod, sec, nameMap);
      })
    );

    // ---- multi-select approval ----
    const rowById = {};
    shown.forEach((r) => (rowById[r.id] = r));
    const updateBulk = () => {
      const picked = $$(".sel-row:checked", root).map((c) => rowById[c.dataset.id]).filter(Boolean);
      const n = picked.length;
      $("#bulk-bar").classList.toggle("hidden", n === 0);
      $("#bulk-count").textContent = `${n} selected`;
      // what the ticked items come to: one figure per currency, plus a rupiah
      // estimate of the lot when any of them is in a foreign currency
      const totals = {};
      let idr = 0, foreign = false, unknown = false;
      picked.forEach((r) => {
        const c = TYPES[mod].currency(r) || "IDR";
        totals[c] = (totals[c] || 0) + Number(TYPES[mod].amount(r) || 0);
        if (c !== "IDR") foreign = true;
        const v = idrValue(mod, r);
        if (v == null) unknown = true; else idr += v;
      });
      $("#bulk-total").innerHTML = n
        ? "Total " + Object.entries(totals).map(([c, v]) => esc(money(v, c))).join(" + ") +
          (foreign ? `<span class="fx-hint">≈ ${esc(money(idr, "IDR"))} est.${unknown ? " + unknown" : ""}</span>` : "")
        : "";
    };
    $$(".sel-row", root).forEach((c) => c.addEventListener("change", updateBulk));
    const selAll = $(".sel-all", root);
    if (selAll)
      selAll.addEventListener("change", () => {
        $$(".sel-row:not(:disabled)", root).forEach((c) => (c.checked = selAll.checked));
        updateBulk();
      });

    const bulkReview = async (status) => {
      const ids = $$(".sel-row:checked", root).map((c) => c.dataset.id);
      if (!ids.length) return;
      let note = null;
      if (status === "rejected") {
        note = prompt(`Rejecting ${ids.length} item(s) — note to the requesters (optional):`, "");
        if (note === null) return; // cancelled
      } else if (!confirm(`Approve ${ids.length} item(s)?`)) {
        return;
      }
      const { error } = await sb
        .from(table)
        .update({
          status,
          review_note: note || null,
          reviewed_by: state.user.id,
          reviewed_at: new Date().toISOString(),
        })
        .in("id", ids);
      if (error) { toast(friendlyError(error), "error"); return; }
      toast(`${ids.length} item(s) ${status} ${status === "approved" ? "✔" : ""}`, status === "approved" ? "ok" : "error");
      state.purchAll = null; state.expAll = null;
      if (mod === "payment") syncToGoogleSheet({ silent: true });
      renderAdmin();
    };
    $("#bulk-approve")?.addEventListener("click", () => bulkReview("approved"));
    $("#bulk-reject")?.addEventListener("click", () => bulkReview("rejected"));
    $("#export-purchasing")?.addEventListener("click", exportPurchasingCsv);
    $("#sync-google")?.addEventListener("click", () => syncToGoogleSheet());
  }

  // ==========================================================================
  //  Shared: request table + detail modal
  // ==========================================================================
  const selTh = '<th style="width:34px"><input type="checkbox" class="sel-all" title="Select all" /></th>';
  const selTd = (r) => `<td><input type="checkbox" class="sel-row" data-id="${r.id}" ${r.status === "pending" ? "" : "disabled"} /></td>`;

  // Header cells become clickable when the caller passes { sort } — Admin
  // Approvals does, the other screens get the plain headers they had.
  function thMaker(opts) {
    const sort = opts && opts.sort;
    return (key, label) => {
      if (!sort) return `<th>${label}</th>`;
      const on = sort.key === key;
      return `<th class="sortable${on ? " sorted" : ""}" data-sort="${key}">${label}<span class="sort-caret">${
        on ? (sort.dir === "asc" ? "▲" : "▼") : "↕"
      }</span></th>`;
    };
  }

  function requestsTable(rows, isAdmin, nameMap = {}, selectable = false, opts = {}) {
    const th = thMaker(opts);
    const head = `
      <tr>
        ${selectable ? selTh : ""}
        ${isAdmin ? th("requester", "Requester") : ""}
        ${th("title", "Title")}${th("payee", "Payee")}${th("amount", "Amount")}${th("date", "Date")}${th("status", "Status")}
      </tr>`;
    const trs = rows
      .map(
        (r) => `
        <tr data-id="${r.id}">
          ${selectable ? selTd(r) : ""}
          ${isAdmin ? `<td>${esc(nameMap[r.requester_id] || "—")}</td>` : ""}
          <td>${r.request_type === "supplier" ? '<span class="type-tag payment">Supplier</span> ' : ""}${esc(r.title)}</td>
          <td>${esc(r.payee_name)}</td>
          <td class="amount">${
            r.idr_actual
              // settled: the IDR that actually left the bank leads
              ? `${money(r.idr_actual, "IDR")}<div class="paytiny">${money(r.amount, r.currency)} paid</div>`
              // not settled: the original amount is the real figure
              : `${money(r.amount, r.currency)}${
                  r.idr_estimate ? `<div class="paytiny">≈ ${money(r.idr_estimate, "IDR")} est.</div>` : ""
                }`
          }</td>
          <td>${fmtDate(r.transaction_date || r.created_at)}</td>
          <td><span class="badge ${r.status}">${r.status}</span></td>
        </tr>`
      )
      .join("");
    return `<div class="card table-wrap"><table><thead>${head}</thead><tbody>${trs}</tbody></table></div>`;
  }

  function tripsTable(rows, isAdmin, nameMap = {}, selectable = false, opts = {}) {
    const th = thMaker(opts);
    const head = `
      <tr>
        ${selectable ? selTh : ""}
        ${isAdmin ? th("requester", "Requester") : ""}
        ${th("purpose", "Purpose")}${th("vehicle", "Vehicle")}${th("km", "Km")}${th("amount", "Amount")}${th("date", "Trip date")}${th("status", "Status")}
      </tr>`;
    const trs = rows
      .map(
        (r) => `
        <tr data-id="${r.id}">
          ${selectable ? selTd(r) : ""}
          ${isAdmin ? `<td>${esc(nameMap[r.requester_id] || "—")}</td>` : ""}
          <td>${esc(r.trip_purpose || "—")}</td>
          <td>${esc(r.vehicle_option || "—")}</td>
          <td class="amount">${r.total_km != null ? esc(r.total_km) : "—"}</td>
          <td class="amount">${r.amount != null ? money(r.amount, r.currency) : "—"}</td>
          <td>${fmtDate(r.trip_date || r.created_at)}</td>
          <td><span class="badge ${r.status}">${r.status}</span></td>
        </tr>`
      )
      .join("");
    return `<div class="card table-wrap"><table><thead>${head}</thead><tbody>${trs}</tbody></table></div>`;
  }

  function pettyTable(rows, isAdmin, nameMap = {}, selectable = false, opts = {}) {
    const th = thMaker(opts);
    const head = `
      <tr>
        ${selectable ? selTh : ""}
        ${isAdmin ? th("requester", "Requester") : ""}
        ${th("title", "Title")}${th("date", "Claim date")}${th("amount", "Grand total")}${th("status", "Status")}
      </tr>`;
    const trs = rows
      .map(
        (r) => `
        <tr data-id="${r.id}">
          ${selectable ? selTd(r) : ""}
          ${isAdmin ? `<td>${esc(nameMap[r.requester_id] || "—")}</td>` : ""}
          <td>${esc(r.title || "Petty cash reimbursement")}</td>
          <td>${fmtDate(r.claim_date || r.created_at)}</td>
          <td class="amount">${money(r.total_amount, r.currency)}</td>
          <td><span class="badge ${r.status}">${r.status}</span></td>
        </tr>`
      )
      .join("");
    return `<div class="card table-wrap"><table><thead>${head}</thead><tbody>${trs}</tbody></table></div>`;
  }

  function wireRowClicks(root, rows, isAdmin, nameMap = {}, type = "payment") {
    $$("tbody tr", root).forEach((tr) =>
      tr.addEventListener("click", (e) => {
        if (e.target.closest(".sel-row, .sel-all")) return; // checkbox clicks don't open the detail
        const r = rows.find((x) => x.id === tr.dataset.id);
        if (r) openDetail(r, isAdmin, nameMap, type);
      })
    );
  }

  // descriptor per record type
  const TYPES = {
    payment: {
      table: "payment_requests", label: "Payment", title: (r) => r.title,
      amount: (r) => r.amount, currency: (r) => r.currency,
    },
    trip: {
      table: "trip_reimbursements", label: "Trip", title: (r) => r.trip_purpose || "Trip reimbursement",
      amount: (r) => r.amount, currency: (r) => r.currency,
    },
    petty: {
      table: "petty_cash_claims", label: "Petty cash", title: (r) => r.title || "Petty cash reimbursement",
      amount: (r) => r.total_amount, currency: (r) => r.currency,
    },
  };

  // Value in IDR: what was actually paid if known, otherwise the estimate.
  // Returns null when a foreign amount has no IDR figure at all.
  function idrValue(type, r) {
    const cur = TYPES[type].currency(r) || "IDR";
    const amt = Number(TYPES[type].amount(r) || 0);
    if (cur === "IDR") return amt;
    if (r.idr_actual != null) return Number(r.idr_actual);
    if (r.idr_estimate != null) return Number(r.idr_estimate);
    return null;
  }
  const isEstimated = (type, r) =>
    (TYPES[type].currency(r) || "IDR") !== "IDR" && r.idr_actual == null;

  // How much of a request is still owed. Partial payments live in
  // payment_allocations; paid_amount is the running total kept by the database.
  const paidSoFar = (r) => Number(r.paid_amount || 0);
  function remainingOf(type, r) {
    const total = Number(TYPES[type].amount(r) || 0);
    const left = Math.round((total - paidSoFar(r)) * 100) / 100;
    return left > 0 ? left : 0;
  }
  const isPartiallyPaid = (r) => paidSoFar(r) > 0 && !r.paid_at;

  // Trip and petty cash claims can be part-paid once the database has the
  // claim_allocations table (setup-claim-part-payments.sql). Asked before a
  // payment is written, never after: until it is there a claim can only be
  // settled in full, as it always was. Only a yes is remembered, so the app
  // picks the table up as soon as the script has been run.
  const isClaimType = (type) => type === "trip" || type === "petty";
  async function claimPartPayReady() {
    if (state.claimPartPay) return true;
    try {
      const { error } = await sb.from("claim_allocations").select("id").limit(1);
      state.claimPartPay = !error;
    } catch (_e) { state.claimPartPay = false; }
    return state.claimPartPay;
  }
  // one row of claim_allocations
  const claimAllocRow = (batchId, type, id, amount) => ({
    batch_id: batchId, trip_id: type === "trip" ? id : null, petty_id: type === "petty" ? id : null, amount,
  });

  // ---- supplier credit notes ------------------------------------------------
  // A credit note is money a supplier owes us (goods returned, a price
  // corrected). It is used by paying that supplier less: the invoice is still
  // settled in full, part by transfer (payment_allocations) and part by the
  // note (credit_allocations) — the database adds the two up.
  // Needs setup-credit-notes.sql; until that has been run there simply are no
  // credit notes and everything pays as it always did.
  const creditLeft = (n) => Math.max(0, round2(Number(n.amount) - Number(n.used_amount || 0)));
  const creditName = (n) => (n && n.ref_number ? `Credit note ${n.ref_number}` : "Credit note");
  // Open notes with something left, oldest first; with all = true, every note.
  // null = the tables are not installed.
  async function loadCredits(all = false) {
    try {
      let q = sb.from("credit_notes").select("*").order("note_date", { ascending: true });
      if (!all) q = q.is("closed_at", null);
      const { data, error } = await q;
      state.creditOff = !!error;
      if (error) return null;
      return all ? data || [] : (data || []).filter((n) => creditLeft(n) > 0);
    } catch (_e) { return null; }
  }
  // May this note be used on this item? An invoice of the same supplier, in
  // the note's currency.
  const creditFits = (n, it) =>
    it.type === "payment" &&
    (it.r.currency || "IDR") === (n.currency || "IDR") &&
    sameSupplier(it.r.payee_name, n.payee_name);
  // Spread credit over what is being paid. allocs: [{ it, amount }] in form
  // order; uses: [{ note, amount }]. Each note goes to the first lines it fits
  // until it is used up, and a line never takes more credit than is being
  // settled on it. Returns the rows to save, the credit landing on each line,
  // and how much of each note found a place.
  function spreadCredit(allocs, uses) {
    const on = allocs.map(() => 0);
    const rows = [];
    const placed = new Map();
    uses.forEach((u) => {
      let left = Math.min(round2(u.amount), creditLeft(u.note));
      let put = 0;
      allocs.forEach((a, i) => {
        if (left <= 0 || !creditFits(u.note, a.it)) return;
        const room = round2(a.amount - on[i]);
        if (room <= 0) return;
        const take = Math.min(room, left);
        on[i] = round2(on[i] + take);
        left = round2(left - take);
        put = round2(put + take);
        rows.push({ credit_note_id: u.note.id, payment_request_id: a.it.r.id, amount: take });
      });
      placed.set(u.note.id, put);
    });
    return { rows, on, placed };
  }
  // What would come off a set of items if every open note were used as far as
  // it goes: the notes with their share, and the total off per currency.
  // taken ({ note id: amount }) is what earlier plans on the same page have
  // already claimed of each note — it is added to, so that a supplier paid
  // into two accounts is not promised the same credit twice.
  function creditPlan(items, notes, taken = null) {
    const allocs = items.map((it) => ({ it, amount: remainingOf(it.type, it.r) }));
    const uses = (notes || [])
      .filter((n) => items.some((it) => creditFits(n, it)))
      .map((n) => ({ note: n, amount: Math.max(0, round2(creditLeft(n) - ((taken && taken[n.id]) || 0))) }))
      .filter((u) => u.amount > 0);
    const { placed } = spreadCredit(allocs, uses);
    const list = uses.map((u) => ({ note: u.note, use: placed.get(u.note.id) || 0 })).filter((x) => x.use > 0);
    if (taken) list.forEach((x) => (taken[x.note.id] = round2((taken[x.note.id] || 0) + x.use)));
    const off = {};
    list.forEach((x) => {
      const c = x.note.currency || "IDR";
      off[c] = round2((off[c] || 0) + x.use);
    });
    return { list, off };
  }
  // "IDR 8,000,000 − credit note IDR 1,200,000 = transfer IDR 6,800,000"
  // totals: { currency: amount } before credit. "" when no credit applies.
  function creditNetText(totals, plan) {
    if (!plan || !plan.list.length) return "";
    const nets = Object.entries(totals).map(([c, v]) => [c, round2(v - (plan.off[c] || 0))]);
    const net = nets.map(([c, v]) => money(v, c)).join(" + ");
    const off = Object.entries(plan.off).map(([c, v]) => money(v, c)).join(" + ");
    const names = plan.list.map((x) => x.note.ref_number).filter(Boolean).join(", ");
    // covered: the notes pay for all of it, nothing leaves the bank
    return { net, off, names, covered: nets.every(([, v]) => v <= 0) };
  }

  // The account an item is finally paid into: the supplier's for a payment
  // request, the requester's own rekening for a reimbursement. Items with the
  // same key go to one payee; different keys are different payees.
  function payKeyOf(it) {
    const r = it.r || {};
    if (it.type !== "payment") return "self:" + r.requester_id;
    return r.bank_account_number
      ? "a:" + String(r.bank_account_number).replace(/\D+/g, "")
      : "p:" + String(r.payee_name || "").trim().toLowerCase();
  }
  const payeeCount = (items) => new Set(items.map(payKeyOf)).size;

  // IDR value of what is still OWED, not of the whole invoice. idrValue() is the
  // right figure for the purchasing book, but anything totalling money waiting
  // to be paid must take off the part already paid — otherwise a half-paid
  // invoice counts twice: once in the transfer already made, and again here.
  function idrOutstanding(type, r) {
    const full = idrValue(type, r);
    if (full == null) return null;
    const total = Number(TYPES[type].amount(r) || 0);
    if (!(total > 0)) return full;
    return Math.round(full * (remainingOf(type, r) / total) * 100) / 100;
  }

  async function openDetail(r, isAdmin, nameMap = {}, type = "payment", opts = {}) {
    const requester = nameMap[r.requester_id] || (r.requester_id === state.user.id ? "You" : "—");
    let rows, files;

    if (type === "trip") {
      rows = [
        ["Requester", requester],
        ["Claimant name", r.claimant_name],
        ["Date of trip", fmtDate(r.trip_date)],
        ["Vehicle", r.vehicle_option || "—"],
        ["Trip purpose", r.trip_purpose || "—"],
        ["Total km (round trip)", r.total_km != null ? r.total_km + " km" : "—"],
        ["Claim items", (r.claim_items || []).join(", ") + (r.claim_items_other ? " — " + r.claim_items_other : "") || "—"],
      ];
      if (r.trip_value != null || r.additional_fees != null) {
        const kmRate = r.total_km ? Math.round(Number(r.trip_value || 0) / Number(r.total_km)) : null;
        rows.push(
          ["Trip value", money(r.trip_value || 0, r.currency) + (kmRate ? ` (${r.total_km} km × ${money(kmRate, "IDR")}/km)` : "")],
          ["Additional fees", money(r.additional_fees || 0, r.currency)]
        );
      }
      rows.push(
        ["Total claimed", r.amount != null ? money(r.amount, r.currency) : "—"],
        ["Submitted", fmtDate(r.created_at)]
      );
      files = [
        ...fileLinks(r, "map_screenshot_path", "trip-files", "🗺️ View Google Map screenshot", "🗺️ Map screenshot"),
        ...fileLinks(r, "receipt_path", "trip-files", "📎 View trip receipt", "📎 Trip receipt"),
      ];
    } else if (type === "petty") {
      rows = [
        ["Requester", requester],
        ["Title", r.title || "—"],
        ["Claim date", fmtDate(r.claim_date)],
        ["Grand total", money(r.total_amount, r.currency)],
        ["Submitted", fmtDate(r.created_at)],
      ];
      files = [];
    } else {
      const isSupplier = r.request_type === "supplier";
      rows = [
        ["Requester", requester],
        ["Type", isSupplier ? "Supplier payment" : "Expenses payment"],
        [isSupplier ? "Supplier" : "Payee / Vendor", r.payee_name],
      ];
      if (r.ref_number) rows.push([isSupplier ? "PO / Invoice no" : "Invoice / receipt no", r.ref_number]);
      if (!opts.hidePrices) {
        if (r.idr_actual) {
          rows.push(["Amount paid (IDR)", money(r.idr_actual, "IDR") + (r.fx_rate_actual ? ` (1 ${r.currency} = ${Math.round(r.fx_rate_actual).toLocaleString()} IDR, excl. fees)` : "")]);
          rows.push(["Original amount", money(r.amount, r.currency)]);
        } else {
          rows.push(["Amount", money(r.amount, r.currency)]);
          if (r.idr_estimate) rows.push(["≈ IDR estimate", money(r.idr_estimate, "IDR") + (r.fx_rate ? ` (1 ${r.currency} ≈ ${Math.round(r.fx_rate).toLocaleString()} IDR)` : "")]);
        }
      }
      rows.push(
        ["Transfer date", fmtDate(r.transaction_date)],
        ["Bank name", r.bank_name || "—"],
        ["Account name", r.bank_account_name || "—"],
        ["Account number", r.bank_account_number || "—"],
        ["Submitted", fmtDate(r.created_at)],
      );
      if (r.description) rows.push(["Notes", r.description]);
      // The invoice is offered even where prices are hidden (receiving): the
      // checker needs it to compare the goods against, and anyone who can open
      // this purchase is its requester or already has view-all rights.
      files = fileLinks(r, "invoice_path", "invoices", "📎 View invoice / bill", "📎 Invoice / bill");
    }

    if (r.status !== "pending") {
      rows.push(["Reviewed", fmtDate(r.reviewed_at)]);
      if (r.review_note) rows.push(["Review note", r.review_note]);
    }
    if (r.status === "cancelled") {
      rows.push(["⊘ Payment cancelled", `${fmtDate(r.cancelled_at)} · by ${nameMap[r.cancelled_by] || "an administrator"}`]);
      if (r.cancel_reason) rows.push(["Reason", r.cancel_reason]);
    }
    if (r.paid_at) rows.push(["💸 Paid on", fmtDate(r.paid_at)]);

    const detailHtml = rows
      .map((x) => `<div class="detail-row"><span class="k">${esc(x[0])}</span><span class="v">${esc(x[1])}</span></div>`)
      .join("");

    const card = el(`
      <div>
        <div style="display:flex;justify-content:space-between;align-items:start;gap:12px">
          <div>
            <h3 style="margin:0 0 4px">${esc(TYPES[type].title(r))}</h3>
            <span class="badge ${r.status}">${r.status}</span>
          </div>
          <button class="btn btn-ghost btn-sm" data-close>✕</button>
        </div>
        <div style="margin-top:16px">${detailHtml}</div>
        <div id="lines-slot" style="margin-top:14px"></div>
        <div id="file-slot" class="chips" style="margin-top:14px"></div>
        <div id="detail-actions" class="modal-actions"></div>
        <p id="detail-msg" class="msg"></p>
      </div>`);

    openModal(card);

    // supplier payment: show the item lines from the request
    if (type === "payment" && Array.isArray(r.items) && r.items.length) {
      const ls = card.querySelector("#lines-slot");
      if (opts.hidePrices) {
        // receiving context: items and quantities only, no money
        const lineRows = r.items
          .map((it, i) => `<tr><td>${i + 1}</td><td>${esc(it.item_name)}</td><td class="amount">${esc(it.qty)}</td></tr>`)
          .join("");
        ls.innerHTML =
          '<div class="table-wrap"><table><thead><tr><th>#</th><th>Item</th><th>Qty</th></tr></thead><tbody>' +
          lineRows +
          "</tbody></table></div>";
      } else {
        const repriced = r.idr_actual && r.items.some((it) => it.idr_unit_price != null);
        const hasCode = r.items.some((it) => it.item_code && it.item_code !== "N/A");
        // only worth a column when charges actually moved the price
        const hasLanded = r.items.some(
          (it) => it.landed_unit_price != null && Number(it.landed_unit_price) !== Number(it.unit_price)
        );
        const lineRows = r.items
          .map((it, i) => {
            const qty = Number(it.qty) || 1;
            const codeCell = hasCode ? `<td class="paytiny">${esc(it.item_code && it.item_code !== "N/A" ? it.item_code : "—")}</td>` : "";
            // landed cost = unit price incl. its share of tax / shipping
            const landedCell = hasLanded
              ? `<td class="amount">${it.landed_unit_price != null ? money(it.landed_unit_price, r.currency) : "—"}</td>`
              : "";
            if (repriced && it.idr_unit_price != null) {
              return (
                `<tr><td>${i + 1}</td>${codeCell}<td>${esc(it.item_name)}</td><td class="amount">${esc(it.qty)}</td>` +
                `<td class="amount">${money(it.idr_unit_price, "IDR")}<div class="paytiny">${money(it.unit_price, r.currency)}</div></td>` +
                landedCell +
                `<td class="amount">${money(qty * it.idr_unit_price, "IDR")}<div class="paytiny">${money(qty * (Number(it.unit_price) || 0), r.currency)}</div></td></tr>`
              );
            }
            return (
              `<tr><td>${i + 1}</td>${codeCell}<td>${esc(it.item_name)}</td><td class="amount">${esc(it.qty)}</td>` +
              `<td class="amount">${money(it.unit_price, r.currency)}</td>` +
              landedCell +
              `<td class="amount">${money(qty * (Number(it.unit_price) || 0), r.currency)}</td></tr>`
            );
          })
          .join("");
        // label column spans everything between the "#" and the final total column
        const labelSpan = 3 + (hasCode ? 1 : 0) + (hasLanded ? 1 : 0);
        const chargeRows = (Array.isArray(r.charges) ? r.charges : [])
          .map((c) =>
            `<tr><td></td><td colspan="${labelSpan}" style="text-align:right;color:var(--muted)">${esc(c.name)}</td>` +
            (repriced && c.idr_amount != null
              ? `<td class="amount">${money(c.idr_amount, "IDR")}<div class="paytiny">${money(c.amount, r.currency)}</div></td>`
              : `<td class="amount">${money(c.amount, r.currency)}</td>`) +
            `</tr>`
          )
          .join("");
        const foot = (label, value, sub) =>
          `<tr><td></td><td colspan="${labelSpan}" style="text-align:right;font-weight:700">${label}</td>` +
          `<td class="amount" style="font-weight:700">${value}${sub ? `<div class="paytiny">${sub}</div>` : ""}</td></tr>`;
        ls.innerHTML =
          '<div class="table-wrap"><table><thead><tr><th>#</th>' +
          (hasCode ? "<th>Code</th>" : "") +
          "<th>Item</th><th>Qty</th><th>Unit price</th>" +
          (hasLanded ? '<th>Landed unit<div class="paytiny">incl. tax/shipping</div></th>' : "") +
          "<th>Total</th></tr></thead><tbody>" +
          lineRows +
          chargeRows +
          (repriced
            ? foot("Total paid (IDR, excl. fees)", money(r.idr_actual, "IDR"), money(r.amount, r.currency))
            : foot("Total", money(r.amount, r.currency)) +
              (r.idr_estimate ? foot("≈ IDR estimate", money(r.idr_estimate, "IDR")) : "")) +
          "</tbody></table></div>";
      }
    }

    // petty cash: load line items + per-line receipt links
    if (type === "petty") {
      const ls = card.querySelector("#lines-slot");
      ls.innerHTML = '<div class="loading" style="padding:14px">Loading items…</div>';
      const { data: lines, error } = await sb
        .from("petty_cash_lines")
        .select("*")
        .eq("claim_id", r.id)
        .order("position", { ascending: true });

      if (error) {
        ls.innerHTML = errorBox(error.message);
      } else {
        const lineRows = await Promise.all(
          (lines || []).map(async (ln, i) => {
            const pics = filesOf(ln, "picture_path");
            const links = [];
            for (const [k, p] of pics.entries()) {
              const { data } = await sb.storage.from("petty-cash").createSignedUrl(p, 120);
              if (data) links.push(`<a href="${data.signedUrl}" target="_blank" rel="noopener" title="${esc(fileLabel(p))}">📎 View${pics.length > 1 ? " " + (k + 1) : ""}</a>`);
            }
            const link = links.length ? links.join(" · ") : "—";
            return `<tr><td>${i + 1}</td><td>${esc(ln.keterangan)}</td><td class="amount">${money(
              ln.amount, r.currency
            )}</td><td>${link}</td></tr>`;
          })
        );
        ls.innerHTML =
          '<div class="table-wrap"><table><thead><tr><th>#</th><th>Keterangan</th><th>Total</th><th>Picture</th></tr></thead><tbody>' +
          lineRows.join("") +
          `<tr><td></td><td style="text-align:right;font-weight:700">Grand total</td><td class="amount" style="font-weight:700">${money(
            r.total_amount, r.currency
          )}</td><td></td></tr></tbody></table></div>`;
      }
    }

    // documents that live in Google Drive (historical imports)
    if (type === "payment") {
      const driveSlot = card.querySelector("#file-slot");
      // payment proofs show what was paid, so they stay out of the prices-hidden view
      const driveDocs = [
        ...(Array.isArray(r.drive_invoice_files) ? r.drive_invoice_files.map((d) => ({ ...d, icon: "📄" })) : []),
        ...(!opts.hidePrices && Array.isArray(r.drive_payment_files) ? r.drive_payment_files.map((d) => ({ ...d, icon: "🧾" })) : []),
      ];
      driveDocs.forEach((d) => {
        const label = d.name && d.name.length > 46 ? d.name.slice(0, 44) + "…" : d.name || "Document";
        driveSlot.append(
          el(`<a class="btn btn-ghost btn-sm" href="${esc(d.url)}" target="_blank" rel="noopener" title="${esc(d.name || "")}">${d.icon} ${esc(label)}</a>`)
        );
      });
    }

    // file links (signed URLs)
    const slot = card.querySelector("#file-slot");
    for (const f of files.filter((x) => x.path)) {
      const link = el('<span class="hint">Loading file…</span>');
      slot.append(link);
      const { data, error } = await sb.storage.from(f.bucket).createSignedUrl(f.path, 120);
      if (error) link.textContent = "(attachment unavailable) ";
      else link.replaceWith(
        el(`<a class="btn btn-ghost btn-sm" href="${data.signedUrl}" target="_blank" rel="noopener" title="${esc(f.title || "")}">${f.label}</a>`)
      );
    }

    let slipsInHistory = false; // history already links each transfer's slip
    // Payment history: every transfer applied to this invoice or claim
    const isClaim = isClaimType(type);
    let claimAllocs = null; // a claim's transfers; stays null while the claims table is not installed
    if ((isClaim || !opts.hidePrices) && (paidSoFar(r) > 0 || r.paid_at)) {
      const { data: allocs, error: allocErr } = await (isClaim
        ? sb.from("claim_allocations").select("amount,created_at,batch_id").eq(type === "trip" ? "trip_id" : "petty_id", r.id)
        : sb.from("payment_allocations").select("amount,created_at,batch_id").eq("payment_request_id", r.id)
      ).order("created_at");
      if (isClaim && !allocErr) claimAllocs = allocs || [];
      // credit notes used on this invoice settle it just as a transfer does
      let credits = [];
      if (!isClaim && !state.creditOff) {
        const { data: cr, error: crErr } = await sb
          .from("credit_allocations").select("amount,applied_date,created_at,credit_note_id")
          .eq("payment_request_id", r.id).order("created_at");
        if (crErr) state.creditOff = true;
        credits = cr || [];
        if (credits.length) {
          const { data: ns } = await sb
            .from("credit_notes").select("id,ref_number").in("id", [...new Set(credits.map((c) => c.credit_note_id))]);
          credits.forEach((c) => (c.note = (ns || []).find((n) => n.id === c.credit_note_id) || null));
        }
      }
      const cash = allocs || [];
      if (cash.length || credits.length) {
        const bIds = [...new Set(cash.map((a) => a.batch_id).filter(Boolean))];
        const bMap = {};
        if (bIds.length) {
          const { data: bts } = await sb.from("disbursement_batches").select("*").in("id", bIds);
          (bts || []).forEach((b) => (bMap[b.id] = b));
        }
        const paid = paidSoFar(r);
        const left = remainingOf(type, r);
        // a transfer keyed with the wrong date or amount is corrected here —
        // it is the record of the transfer, so nothing else should own it
        const fixable = can("approval");
        // one slip per transfer: an invoice paid in instalments has several
        const slipUrl = {}; // batch id → every slip's signed url
        await Promise.all(
          Object.values(bMap).filter((b) => filesOf(b, "proof_path").length).map(async (b) => {
            const urls = [];
            for (const p of filesOf(b, "proof_path")) {
              const { data: su } = await sb.storage.from("payment-proofs").createSignedUrl(p, 300);
              if (su) urls.push(su.signedUrl);
            }
            if (urls.length) slipUrl[b.id] = urls;
          })
        );
        const anySlip = Object.keys(slipUrl).length > 0;
        slipsInHistory = anySlip;
        const byCredit = credits.reduce((t, c) => t + Number(c.amount), 0);
        const creditRows = credits
          .map(
            (c, i) => `<tr><td>${cash.length + i + 1}</td><td>${esc(fmtDate(c.applied_date || c.created_at))}</td>
              <td>🧾 ${esc(creditName(c.note))}</td>
              <td class="amount">${money(c.amount, r.currency)}</td>${anySlip ? "<td>—</td>" : ""}${fixable ? "<td></td>" : ""}</tr>`
          )
          .join("");
        const rowsHtml = cash
          .map((a, i) => {
            const b = bMap[a.batch_id] || {};
            return `<tr><td>${i + 1}</td><td>${esc(fmtDate(b.paid_date || a.created_at))}</td>
              <td>${esc(b.bank_ref || "—")}</td>
              <td class="amount">${money(a.amount, r.currency)}</td>${
                anySlip
                  ? `<td>${
                      slipUrl[a.batch_id]
                        ? slipUrl[a.batch_id].map((u, k, all) => `<a href="${u}" target="_blank" rel="noopener">🧾 Slip${all.length > 1 ? " " + (k + 1) : ""}</a>`).join(" · ")
                        : "—"
                    }</td>`
                  : ""
              }${
                fixable
                  ? `<td class="row-edit">${
                      a.batch_id
                        ? `<button class="btn btn-ghost btn-sm" data-batch="${a.batch_id}" title="Correct this payment">✏️</button>`
                        : ""
                    }</td>`
                  : ""
              }</tr>`;
          })
          .join("");
        card.querySelector("#lines-slot").insertAdjacentHTML(
          "beforebegin",
          `<div style="margin-top:14px">
             <div class="check-progress">Payment history — ${money(paid, r.currency)} paid${
               byCredit > 0 ? `, ${money(byCredit, r.currency)} of it by credit note` : ""
             }${
               left > 0 ? `, <b style="color:var(--amber)">${money(left, r.currency)} outstanding</b>` : " (settled in full)"
             }</div>
             <div class="table-wrap"><table>
               <thead><tr><th>#</th><th>Date</th><th>Reference</th><th>Amount</th>${anySlip ? "<th>Slip</th>" : ""}${
                 fixable ? "<th></th>" : ""
               }</tr></thead>
               <tbody>${rowsHtml}${creditRows}</tbody></table></div>
           </div>`
        );
        $$("[data-batch]", card).forEach((b) =>
          b.addEventListener("click", () => openEditBatch(bMap[b.dataset.batch]))
        );
      }
    }

    // The payment entry (date, reference, transfer slip) for paid items —
    // shown to reviewers and to the person the request belongs to, who is the
    // one asking "has it been sent?". The database decides who may read it.
    if (r.batch_id && (isAdmin || r.requester_id === state.user.id)) {
      const { data: bt } = await sb.from("disbursement_batches").select("*").eq("id", r.batch_id).maybeSingle();
      if (bt) {
        const slot2 = card.querySelector("#file-slot");
        const bits = [];
        if (bt.paid_date) bits.push((r.paid_at ? "paid " : "part-paid — last transfer ") + fmtDate(bt.paid_date));
        // a transfer that also paid other items: its total is not this item's figure
        const coversMore =
          (bt.currency || "IDR") === (TYPES[type].currency(r) || "IDR") &&
          Number(bt.amount) > Number(TYPES[type].amount(r) || 0) + 1;
        if (bt.amount) bits.push(money(bt.amount, bt.currency || "IDR") + (coversMore ? " sent in total (also covers other items)" : ""));
        if (bt.fees) bits.push("+ " + money(bt.fees, bt.currency || "IDR") + " fees");
        if (bt.bank_ref) bits.push("ref " + bt.bank_ref);
        if (bits.length) slot2.append(el(`<span class="hint">💸 ${esc(bits.join(" · "))}</span>`));
        if (can("approval")) {
          const fix = el('<button class="btn btn-ghost btn-sm">✏️ Correct payment</button>');
          fix.addEventListener("click", () => openEditBatch(bt));
          slot2.append(fix);
        }
        // A claim settled before claims could be part-paid was stamped paid in
        // full whatever the transfer covered. This records what was really
        // sent and puts the rest back in Disburse.
        if (canAny(["approval", "disburse"]) && isClaim && r.paid_at && claimAllocs && !claimAllocs.length &&
            Number(TYPES[type].amount(r)) > 0) {
          const short = el('<button class="btn btn-ghost btn-sm" title="The transfer covered only part of this claim">↩︎ Not paid in full</button>');
          short.addEventListener("click", () => openClaimShortfall(type, r, bt));
          slot2.append(short);
        }
        const slips = slipsInHistory ? [] : filesOf(bt, "proof_path");
        for (const [k, p] of slips.entries()) {
          const { data: pu } = await sb.storage.from("payment-proofs").createSignedUrl(p, 120);
          if (pu) slot2.append(el(`<a class="btn btn-ghost btn-sm" href="${pu.signedUrl}" target="_blank" rel="noopener">${
            slips.length > 1 ? `🧾 Payment slip ${k + 1} of ${slips.length}` : "🧾 View payment slip"
          }</a>`));
        }
      }
    }

    const actions = card.querySelector("#detail-actions");

    // Admin: approve / reject (with optional note field shown up front)
    if (isAdmin && r.status === "pending") {
      const noteWrap = el(`
        <label style="display:block;margin:6px 0 12px">Note to requester (optional)
          <input id="detail-note-input" placeholder="Reason / comment" />
        </label>`);
      actions.before(noteWrap);

      const approve = el('<button class="btn btn-success">✔ Approve</button>');
      const reject = el('<button class="btn btn-danger">✕ Reject</button>');
      approve.addEventListener("click", () => reviewRequest(r, "approved", card, approve, reject, type));
      reject.addEventListener("click", () => reviewRequest(r, "rejected", card, approve, reject, type));
      actions.append(approve, reject);
    }

    // Reviewer: a cancelled item can go back into the queue
    if (isAdmin && r.status === "cancelled" && can("approval")) {
      const back = el('<button class="btn btn-ghost">↩︎ Restore to approved</button>');
      back.addEventListener("click", async () => {
        if (!confirm("Put this back into the payment queue as approved?")) return;
        const { error } = await sb
          .from(TYPES[type].table)
          .update({ status: "approved", cancelled_by: null, cancelled_at: null, cancel_reason: null })
          .eq("id", r.id);
        if (error) { toast(friendlyError(error), "error"); return; }
        state.purchAll = null; state.expAll = null;
        closeModal();
        toast("Restored — it is back in Disburse");
        route();
      });
      actions.append(back);
    }

    // Admin: input the payment for an approved & unpaid item
    if (isAdmin && r.status === "approved" && !r.paid_at && !opts.hidePrices) {
      const pay = el('<button class="btn btn-primary">💸 Input payment</button>');
      pay.addEventListener("click", () => openPaymentModal([{ type, r }]));
      actions.append(pay);
    }

    // Admin: set / correct the IDR value of a foreign-currency request.
    // Paid  -> the actual rupiah that left the bank.
    // Unpaid-> an estimate, pre-filled from today's live rate.
    if (isAdmin && type === "payment" && (r.currency || "IDR") !== "IDR" && !opts.hidePrices) {
      const label = r.paid_at
        ? r.idr_actual ? "Fix IDR repricing" : "Reprice to IDR"
        : r.idr_estimate ? "Update IDR estimate" : "Set IDR estimate";
      const rp = el(`<button class="btn btn-ghost">💱 ${label}</button>`);
      rp.addEventListener("click", async () => {
        let suggestion = r.paid_at ? r.idr_actual || "" : r.idr_estimate || "";
        if (!suggestion) {
          const live = await fetchIdrRate(r.currency);
          if (live) suggestion = Math.round(Number(r.amount) * live);
        }
        const val = prompt(
          r.paid_at
            ? `Actual IDR paid for ${money(r.amount, r.currency)} (excluding bank fees):`
            : `Estimated IDR value of ${money(r.amount, r.currency)}:`,
          suggestion
        );
        if (val == null) return;
        const idr = Number(String(val).replace(/[^\d.]/g, ""));
        if (!idr || idr <= 0) { toast("Enter a valid IDR amount", "error"); return; }
        rp.disabled = true;
        if (await repriceToIdr(r, idr)) {
          toast(`Repriced at 1 ${r.currency} = ${Math.round(idr / Number(r.amount)).toLocaleString()} IDR`);
          closeModal();
          route();
        } else rp.disabled = false;
      });
      actions.append(rp);
    }

    // Admin: correct the invoice itself — supplier, dates, totals, item lines
    if (isAdmin && type === "payment" && can("approval") && !opts.hidePrices) {
      const ed = el('<button class="btn btn-ghost">✏️ Edit invoice</button>');
      ed.addEventListener("click", () => openEditInvoice(r));
      actions.append(ed);
    }

    // Owner: delete own pending request
    if (!isAdmin && r.status === "pending" && r.requester_id === state.user.id) {
      const del = el('<button class="btn btn-danger">Delete</button>');
      del.addEventListener("click", async () => {
        if (!confirm("Delete this pending item?")) return;
        const { error } = await sb.from(TYPES[type].table).delete().eq("id", r.id);
        if (error) { toast(friendlyError(error), "error"); return; }
        closeModal();
        toast("Deleted");
        route();
      });
      actions.append(del);
    }
  }

  async function reviewRequest(r, status, card, approveBtn, rejectBtn, type = "payment") {
    const note = card.querySelector("#detail-note-input")?.value?.trim();
    if (approveBtn) approveBtn.disabled = true;
    if (rejectBtn) rejectBtn.disabled = true;

    const msg = card.querySelector("#detail-msg");
    msg.className = "msg";
    msg.textContent = status === "approved" ? "Approving…" : "Rejecting…";

    const { error } = await sb
      .from(TYPES[type].table)
      .update({
        status,
        review_note: note || null,
        reviewed_by: state.user.id,
        reviewed_at: new Date().toISOString(),
      })
      .eq("id", r.id);

    if (error) {
      msg.textContent = error.message;
      msg.className = "msg error";
      if (approveBtn) approveBtn.disabled = false;
      if (rejectBtn) rejectBtn.disabled = false;
      return;
    }
    closeModal();
    toast(status === "approved" ? "Approved ✔" : "Rejected", status === "approved" ? "ok" : "error");
    state.purchAll = null; state.expAll = null;
    if (type === "payment") syncToGoogleSheet({ silent: true });
    renderAdmin();
  }

  // ==========================================================================
  //  PAYMENT ENTRY — replaces instant "mark paid": input the payment details,
  //  attach the transfer proof, optionally AI-verify it, then save the batch.
  //  items: [{ type, r }]
  // ==========================================================================
  function openPaymentModal(items) {
    // pay what is still outstanding, not the original invoice value
    const totals = {};
    items.forEach((it) => {
      const cur = TYPES[it.type].currency(it.r) || "IDR";
      totals[cur] = (totals[cur] || 0) + remainingOf(it.type, it.r);
    });
    const curs = Object.keys(totals);
    const totalStr = Object.entries(totals).map(([c, v]) => money(v, c)).join(" + ");
    const singleCur = curs.length === 1 ? curs[0] : null;
    const today = new Date().toISOString().slice(0, 10);
    const curOptions = [...new Set(["IDR", ...curs, "USD", "SGD", "EUR"])];
    // One payment covering several payees: the money left as a single transfer
    // (usually to an account that pays each of them on), so the form names the
    // payee on every line and no single destination account is expected.
    const payees = payeeCount(items);
    const combined = payees > 1;
    const hasIdr = curs.includes("IDR");

    const card = el(`
      <div>
        <div style="display:flex;justify-content:space-between;align-items:start;gap:12px">
          <div>
            <h3 style="margin:0 0 4px">💸 Input payment</h3>
            <span class="hint">${items.length} item${items.length === 1 ? "" : "s"}${combined ? ` · ${payees} payees` : ""} · expected total <b>${totalStr}</b></span>
          </div>
          <button class="btn btn-ghost btn-sm" data-close>✕</button>
        </div>
        ${combined
          ? `<div class="combined-note">🔀 <b>Combined payment</b> — these items go to ${payees} different accounts. Record the one transfer that covered them all. Every item below is marked paid on that date and shares the receipts attached here.</div>`
          : ""}
        <div class="alloc-box">
          <div class="alloc-head"><span>Item</span><span>Outstanding</span><span>Paying now</span></div>
          ${items
            .map((it, i) => {
              const rem = remainingOf(it.type, it.r);
              const cur = TYPES[it.type].currency(it.r) || "IDR";
              const partial = isPartiallyPaid(it.r);
              const d = combined ? it.dest : null; // who this line is paid on to
              return `<div class="alloc-row">
                  <span>
                    ${esc(TYPES[it.type].title(it.r))}
                    ${d ? `<div class="paytiny">→ ${esc(d.label || "")}${d.acct ? ` · ${esc(d.bank || "Bank")} <span class="rek">${esc(d.acct)}</span>` : ""}</div>` : ""}
                    ${partial ? `<div class="paytiny">already paid ${money(paidSoFar(it.r), cur)} of ${money(TYPES[it.type].amount(it.r), cur)}</div>` : ""}
                  </span>
                  <span class="amount">${money(rem, cur)}</span>
                  <input type="number" class="alloc-amt" data-i="${i}" data-kind="${it.type}" data-full="${rem}" step="0.01" min="0" max="${rem}" value="${rem}" />
                </div>`;
            })
            .join("")}
          <p class="hint" style="margin:6px 2px 0">${
            items.every((it) => remainingOf(it.type, it.r) === 0)
              ? "Nothing outstanding — saving records a zero settlement and closes this off."
              : "Pay less than the outstanding amount to record a deposit or instalment — the item stays in Disburse for the balance."
          }</p>
          <p class="hint hidden" id="claim-lock-note" style="margin:6px 2px 0;color:var(--amber)">Trip and petty cash claims can only be paid in full until the database update is run (setup-claim-part-payments.sql).</p>
        </div>
        <div id="credit-slot"></div>
        <div class="form-grid" style="margin-top:16px">
          <label>Payment date
            <input name="paid_date" type="date" value="${today}" required />
          </label>
          <label>Amount transferred${singleCur ? "" : ` <span class="hint">(items are in ${esc(curs.join(" + "))} — type what was actually sent)</span>`}
            <input name="amount" type="number" step="0.01" min="0" value="${singleCur ? totals[singleCur] : ""}" required />
          </label>
          <label>Currency
            <select name="currency">${curOptions.map((c) => `<option ${c === (singleCur || "IDR") ? "selected" : ""}>${c}</option>`).join("")}</select>
          </label>
          <label>Bank reference no. <span class="hint">(optional)</span>
            <input name="bank_ref" placeholder="Transfer reference" />
          </label>
          <label>Transaction fee <span class="hint">(optional)</span>
            <input name="fees" type="number" step="0.01" min="0" placeholder="Remittance / admin fee" />
          </label>
          <label>Note <span class="hint">(optional)</span>
            <input name="note" placeholder="${combined ? "e.g. sent to the admin account, paid out from there" : "e.g. transferred via BCA mobile"}" />
          </label>
          ${curs.some((c) => c !== "IDR")
            ? `<label class="full">${hasIdr ? "Actual IDR paid for the foreign-currency items" : "Actual IDR paid"} — excluding bank fee <span class="hint">(reprices the foreign items into IDR)</span>
                 <input name="idr_paid" type="number" step="0.01" min="0" placeholder="${hasIdr ? "IDR debited for the foreign-currency items only, without fees" : "Total IDR debited for this payment, without fees"}" />
               </label>`
            : ""}
          <div class="full">
            <label>Transfer proof (bukti transfer)</label>
            <label class="file-drop">
              <input type="file" name="proof" multiple accept="image/*,.pdf" />
              <span id="proof-label">📎 Click to attach the transfer receipts</span>
            </label>
            <div class="file-list" id="proof-list"></div>
            <button type="button" class="btn btn-ghost btn-sm hidden" id="proof-verify" style="margin-top:8px">✨ Verify receipt against the fields</button>
            <div id="verify-box" class="verify-box hidden"></div>
          </div>
        </div>
        <div class="modal-actions">
          <button class="btn btn-primary" id="pay-save">💾 Save payment &amp; mark paid</button>
          <button class="btn btn-ghost" data-close>Cancel</button>
        </div>
        <p id="pay-msg" class="msg"></p>
      </div>`);

    openModal(card);

    const fileInput = card.querySelector("input[name=proof]");
    const verifyBtn = card.querySelector("#proof-verify");
    wireMultiFile(fileInput, card.querySelector("#proof-label"), card.querySelector("#proof-list"), "📎 Click to attach the transfer receipts", {
      onChange: (files) => {
        verifyBtn.classList.toggle("hidden", !files.length);
        verifyBtn.textContent = files.length > 1 ? "✨ Verify the first receipt against the fields" : "✨ Verify receipt against the fields";
      },
    });
    // keep "amount transferred" in step with what is being applied per invoice
    const amountInput = card.querySelector("input[name=amount]");
    const syncAllocTotal = () => {
      // credit notes: each takes what the lines being paid now have room for,
      // up to what was asked of it (data-want — what was typed, or all of it)
      const creditInputs = $$(".credit-amt", card);
      let credit = 0;
      if (creditInputs.length) {
        const amts = $$(".alloc-amt", card);
        const allocs = items.map((it, i) => ({ it, amount: amts[i] ? Number(amts[i].value) || 0 : 0 }));
        const uses = creditInputs
          .map((i) => ({ note: (card._credits || []).find((n) => n.id === i.dataset.id), amount: round2(i.dataset.want) }))
          .filter((u) => u.note);
        const { placed } = spreadCredit(allocs, uses);
        creditInputs.forEach((i) => {
          const p = placed.get(i.dataset.id) || 0;
          if (round2(i.value) !== p) i.value = p;
          credit += p;
        });
      }
      // lines in different currencies do not add up to one figure
      if (!singleCur) return;
      let sum = 0;
      $$(".alloc-amt", card).forEach((i) => (sum += Number(i.value) || 0));
      // what leaves the bank is what is settled less what the notes cover
      amountInput.value = Math.round((sum - credit) * 100) / 100;
    };
    $$(".alloc-amt", card).forEach((i) => i.addEventListener("input", syncAllocTotal));
    // Credit notes this supplier has open are offered here, used as far as
    // they go by default. Read fresh each time the form opens.
    loadCredits().then((notes) => {
      if (!notes || !card.isConnected) return;
      const fits = notes.filter((n) => items.some((it) => creditFits(n, it)));
      if (!fits.length) return;
      card._credits = fits;
      const want = {};
      creditPlan(items, fits).list.forEach((x) => (want[x.note.id] = x.use));
      card.querySelector("#credit-slot").innerHTML = `
        <div class="alloc-box credit-box">
          <div class="alloc-head"><span>Credit note</span><span>Available</span><span>Use now</span></div>
          ${fits
            .map((n) => {
              const about = [n.note_date ? fmtDate(n.note_date) : "", n.reason || ""].filter(Boolean).join(" · ");
              return `<div class="alloc-row">
                  <span>🧾 ${esc(creditName(n))} · ${esc(n.payee_name)}${about ? `<div class="paytiny">${esc(about)}</div>` : ""}</span>
                  <span class="amount">${money(creditLeft(n), n.currency)}</span>
                  <input type="number" class="credit-amt" data-id="${n.id}" data-want="${want[n.id] || 0}" step="0.01" min="0" max="${creditLeft(n)}" value="${want[n.id] || 0}" />
                </div>`;
            })
            .join("")}
          <p class="hint" style="margin:6px 2px 0">A credit note comes off what you transfer. The invoices above are still settled for the amounts shown — part by transfer, part by the note. Set “Use now” to 0 to keep a note for later.</p>
        </div>`;
      $$(".credit-amt", card).forEach((i) =>
        i.addEventListener("input", () => { i.dataset.want = i.value; syncAllocTotal(); })
      );
      syncAllocTotal();
    });
    // Without the claims table a claim cannot hold a balance: fix those lines
    // at the full amount, so nothing is typed that the save would ignore.
    if (items.some((it) => isClaimType(it.type)))
      claimPartPayReady().then((ready) => {
        if (ready || !card.isConnected) return;
        $$(".alloc-amt", card).filter((i) => isClaimType(i.dataset.kind)).forEach((i) => {
          i.value = i.dataset.full;
          i.readOnly = true;
          i.title = "Claims can only be paid in full until the database update is run";
        });
        card.querySelector("#claim-lock-note").classList.remove("hidden");
        syncAllocTotal();
      });

    verifyBtn.addEventListener("click", () => verifyPaymentProof(card, pickedFiles(fileInput)[0], items));
    card.querySelector("#pay-save").addEventListener("click", () => savePayment(card, items, pickedFiles(fileInput)));
  }

  async function verifyPaymentProof(card, file, items) {
    if (!file) return;
    const box = card.querySelector("#verify-box");
    const btn = card.querySelector("#proof-verify");
    btn.disabled = true;
    box.classList.remove("hidden");
    box.innerHTML = "✨ Reading the receipt…";

    try {
      const p = await readDocument(file, "payment_proof");

      // compare with the entered fields
      const enteredAmt = Number(card.querySelector("input[name=amount]").value) || 0;
      const enteredCur = card.querySelector("select[name=currency]").value;
      const enteredDate = card.querySelector("input[name=paid_date]").value;
      const checks = [];

      // fee-aware amount check: remittance receipts show principal + fees + total
      const rcur = p.currency || enteredCur;
      const near = (a, b) => b > 0 && (Math.abs(a - b) <= 1 || Math.abs(a - b) / b < 0.005);
      const principal = p.amount != null ? Number(p.amount) : null;
      const fees = p.fees != null ? Number(p.fees) : 0;
      const totalDebited =
        p.total_debited != null ? Number(p.total_debited) : principal != null && fees ? principal + fees : null;

      if (principal != null || totalDebited != null) {
        let ok = false;
        let line;
        if (principal != null && near(principal, enteredAmt)) {
          ok = true;
          line = `Amount on receipt: ${money(principal, rcur)}${fees ? ` (+ ${money(fees, rcur)} fees)` : ""} — matches`;
        } else if (totalDebited != null && near(totalDebited, enteredAmt)) {
          ok = true;
          line = `Total debited: ${money(totalDebited, rcur)}${principal != null ? ` (${money(principal, rcur)} + ${money(fees, rcur)} fees)` : ""} — matches your entered amount`;
        } else {
          line =
            `Amount on receipt: ${money(principal != null ? principal : totalDebited, rcur)}` +
            (fees ? ` + ${money(fees, rcur)} fees = ${money(totalDebited != null ? totalDebited : principal + fees, rcur)}` : "") +
            ` — you entered ${money(enteredAmt, enteredCur)}`;
        }
        checks.push([ok, line]);
        if (fees) {
          checks.push([true, `Fees on receipt: ${money(fees, rcur)}`]);
          const feeInput = card.querySelector("input[name=fees]");
          if (feeInput && !feeInput.value) feeInput.value = fees;
        }
      } else checks.push([null, "Amount: not readable on the receipt"]);

      if (p.currency) {
        const ok = String(p.currency).toUpperCase() === enteredCur;
        checks.push([ok, `Currency on receipt: ${p.currency}` + (ok ? "" : ` — you selected ${enteredCur}`)]);
      }

      if (p.date) {
        const ok = p.date === enteredDate;
        checks.push([ok, `Date on receipt: ${fmtDate(p.date)}` + (ok ? " — matches" : ` — you entered ${fmtDate(enteredDate)}`)]);
      } else checks.push([null, "Date: not readable on the receipt"]);

      // destination account vs the items' expected accounts. A combined payment
      // goes to an account that pays the payees on, so its receipt is not
      // expected to show any of theirs — that is noted, not counted as a mismatch.
      const expectedAccounts = [...new Set(items.map((it) => it.r.bank_account_number).filter(Boolean))];
      if (p.to_account) {
        const norm = (s) => String(s).replace(/\D+/g, "");
        const hit = expectedAccounts.some((a) => norm(a) === norm(p.to_account));
        const combined = payeeCount(items) > 1;
        const ok = combined ? (hit ? true : null) : expectedAccounts.length ? hit : null;
        const tail = combined
          ? hit ? " — one of the payees' accounts" : " — combined payment, not checked against the payees' accounts"
          : ok === false ? " — does not match the request's account" : ok ? " — matches" : "";
        checks.push([ok, `Destination: ${p.bank ? p.bank + " " : ""}${p.to_account}${p.to_name ? " (" + p.to_name + ")" : ""}` + tail]);
      }
      if (p.reference) {
        const refInput = card.querySelector("input[name=bank_ref]");
        if (!refInput.value.trim()) refInput.value = p.reference;
        checks.push([true, `Reference: ${p.reference}`]);
      }

      card._verification = { extracted: p, checks: checks.map(([ok, text]) => ({ ok, text })) };
      box.innerHTML = checks
        .map(([ok, text]) => `<div class="${ok === true ? "ok" : ok === false ? "bad" : "warn"}">${ok === true ? "✓" : ok === false ? "✗" : "•"} ${esc(text)}</div>`)
        .join("");
      const bad = checks.filter(([ok]) => ok === false).length;
      box.append(el(`<div style="margin-top:6px;font-weight:700" class="${bad ? "bad" : "ok"}">${bad ? bad + " mismatch(es) — please double-check before saving" : "Receipt matches the entered details ✓"}</div>`));
    } catch (err) {
      box.innerHTML = `<div class="bad">✗ ${esc(err.message || "Could not verify the receipt.")}</div>`;
    } finally {
      btn.disabled = false;
    }
  }

  // --------------------------------------------------------------------------
  //  Correct a payment that was keyed in wrong — most often the date, because
  //  the modal defaults to today and a transfer is often entered days later.
  //  The date on the transfer is the date the invoices it settled are paid on,
  //  so the database re-dates them all as soon as this is saved.
  // --------------------------------------------------------------------------
  function openEditBatch(bt) {
    if (!bt || !bt.id) { toast("This payment has no record to correct", "error"); return; }
    const card = el(`
      <div>
        <div style="display:flex;justify-content:space-between;align-items:start;gap:12px">
          <div>
            <h3 style="margin:0 0 4px">Correct payment</h3>
            <span class="paytiny">Recorded ${fmtDateTime(bt.created_at)}${
              bt.bank_ref ? " · ref " + esc(bt.bank_ref) : ""
            }</span>
          </div>
          <button class="btn btn-ghost btn-sm" data-close>✕</button>
        </div>
        <form id="bt-form" style="margin-top:14px">
          <div class="ed-grid">
            <label class="ed-f">Payment date
              <input name="paid_date" type="date" value="${esc(bt.paid_date || "")}" required /></label>
            <label class="ed-f">Currency
              <select name="currency">${SP_CURRENCIES.map(
                (c) => `<option${c === (bt.currency || "IDR") ? " selected" : ""}>${c}</option>`
              ).join("")}</select></label>
            <label class="ed-f">Amount transferred
              <input name="amount" type="number" step="0.01" min="0" value="${esc(bt.amount != null ? bt.amount : "")}" /></label>
            <label class="ed-f">Bank fees
              <input name="fees" type="number" step="0.01" min="0" value="${esc(bt.fees != null ? bt.fees : "")}" /></label>
            <label class="ed-f">Reference number
              <input name="bank_ref" value="${esc(bt.bank_ref || "")}" /></label>
            <label class="ed-f">Note
              <input name="note" value="${esc(bt.note || "")}" /></label>
          </div>
          <p class="hint" style="margin-top:12px">Changing the date re-dates every invoice, trip claim and petty cash claim this transfer settled. It does not change how much was applied to each one.</p>
          <div class="modal-actions">
            <button type="submit" class="btn btn-primary">Save payment</button>
            <button type="button" class="btn btn-ghost" data-close>Cancel</button>
          </div>
          <p id="bt-msg" class="msg"></p>
        </form>
      </div>`);

    openModal(card);

    card.querySelector("#bt-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const msg = card.querySelector("#bt-msg");
      const val = (n) => card.querySelector(`[name=${n}]`).value.trim();
      const paidDate = val("paid_date");
      if (!paidDate) { msg.textContent = "Enter the date the transfer was made."; msg.className = "msg error"; return; }
      const amount = val("amount") === "" ? null : Number(val("amount"));
      if (amount != null && (Number.isNaN(amount) || amount < 0)) {
        msg.textContent = "Enter a valid transferred amount."; msg.className = "msg error"; return;
      }
      const fees = val("fees") === "" ? null : Number(val("fees"));

      msg.className = "msg"; msg.textContent = "Saving…";
      const { error } = await sb
        .from("disbursement_batches")
        .update({
          paid_date: paidDate,
          currency: val("currency"),
          amount,
          fees,
          bank_ref: val("bank_ref") || null,
          note: val("note") || null,
        })
        .eq("id", bt.id);
      if (error) { msg.textContent = friendlyError(error); msg.className = "msg error"; return; }
      state.purchAll = null; state.expAll = null;
      closeModal();
      toast("Payment corrected — everything it settled is now dated " + fmtDate(paidDate));
      route();
    });
  }

  // --------------------------------------------------------------------------
  //  A claim marked paid in full although the transfer covered only part of
  //  it. Recording what was really sent is all it takes: the database then
  //  sees the claim is not covered, clears its paid date, and it is back in
  //  Disburse with the balance — still linked to the transfer it came from.
  // --------------------------------------------------------------------------
  function openClaimShortfall(type, r, bt) {
    const cur = TYPES[type].currency(r) || "IDR";
    const full = Number(TYPES[type].amount(r) || 0);
    const round2 = (v) => Math.round(v * 100) / 100;
    const card = el(`
      <div>
        <div style="display:flex;justify-content:space-between;align-items:start;gap:12px">
          <div>
            <h3 style="margin:0 0 4px">Not paid in full</h3>
            <span class="paytiny">${esc(TYPES[type].title(r))} · ${money(full, cur)}${
              bt && bt.paid_date ? " · transfer of " + esc(fmtDate(bt.paid_date)) : ""
            }</span>
          </div>
          <button class="btn btn-ghost btn-sm" data-close>✕</button>
        </div>
        <form id="cs-form" style="margin-top:14px">
          <label>How much of that transfer went to this claim
            <input name="paid" type="number" step="0.01" min="0" max="${full}" required />
          </label>
          <p class="hint" id="cs-left" style="margin-top:8px"></p>
          <div class="modal-actions">
            <button type="submit" class="btn btn-primary">Save — put the rest back in Disburse</button>
            <button type="button" class="btn btn-ghost" data-close>Cancel</button>
          </div>
          <p id="cs-msg" class="msg"></p>
        </form>
      </div>`);
    openModal(card);

    const input = card.querySelector("input[name=paid]");
    const left = card.querySelector("#cs-left");
    const show = () => {
      const v = Number(input.value);
      left.textContent =
        input.value === "" || Number.isNaN(v) ? "The rest of the claim goes back to Disburse as still to pay."
        : v >= full ? "That is the whole claim — nothing would be left to pay."
        : `${money(round2(full - v), cur)} will be back in Disburse as still to pay.`;
    };
    input.addEventListener("input", show);
    show();

    card.querySelector("#cs-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const msg = card.querySelector("#cs-msg");
      const v = round2(Number(input.value));
      if (input.value === "" || Number.isNaN(v) || v < 0 || v >= full) {
        msg.textContent = `Enter an amount below ${money(full, cur)}.`; msg.className = "msg error"; return;
      }
      msg.className = "msg"; msg.textContent = "Saving…";
      const { error } = await sb.from("claim_allocations").insert(claimAllocRow(r.batch_id, type, r.id, v));
      if (error) { msg.textContent = friendlyError(error); msg.className = "msg error"; return; }
      state.expAll = null;
      closeModal();
      toast(`${money(round2(full - v), cur)} is back in Disburse as still to pay`);
      route();
    });
  }

  // apply the realized IDR value (excl. fees) to one foreign-currency request
  // Paid items record what actually left the bank; unpaid ones only an estimate.
  async function repriceToIdr(r, idrPaid) {
    const rate = idrPaid / Number(r.amount);
    const patch = r.paid_at
      ? { idr_actual: Math.round(idrPaid * 100) / 100, fx_rate_actual: Math.round(rate * 1e6) / 1e6 }
      : { idr_estimate: Math.round(idrPaid * 100) / 100, fx_rate: Math.round(rate * 1e6) / 1e6 };
    if (Array.isArray(r.items) && r.items.length) {
      patch.items = r.items.map((li) => ({ ...li, idr_unit_price: Math.round(Number(li.unit_price) * rate) }));
    }
    if (Array.isArray(r.charges) && r.charges.length) {
      patch.charges = r.charges.map((c) => ({ ...c, idr_amount: Math.round(Number(c.amount) * rate) }));
    }
    if (!r.amount || Number(r.amount) <= 0) { toast("This request has no amount to convert", "error"); return false; }
    const { error } = await sb.from("payment_requests").update(patch).eq("id", r.id);
    if (error) { toast("Repricing failed: " + error.message, "error"); return false; }
    state.purchAll = null; state.expAll = null;
    return true;
  }

  async function savePayment(card, items, files) {
    const msg = card.querySelector("#pay-msg");
    const saveBtn = card.querySelector("#pay-save");
    const paidDate = card.querySelector("input[name=paid_date]").value;
    const amount = Number(card.querySelector("input[name=amount]").value);
    const currency = card.querySelector("select[name=currency]").value;
    const bankRef = card.querySelector("input[name=bank_ref]").value.trim();
    const feesVal = Number(card.querySelector("input[name=fees]").value) || 0;
    const note = card.querySelector("input[name=note]").value.trim();

    if (!paidDate) { msg.textContent = "Enter the payment date."; msg.className = "msg error"; return; }
    // zero is allowed: it settles a zero-value invoice (fully discounted,
    // cancelled charge, goods sent free). Negative never is.
    if (Number.isNaN(amount) || amount < 0) {
      msg.textContent = "Enter the transferred amount (0 is allowed to settle a zero-value invoice).";
      msg.className = "msg error";
      return;
    }
    const big = oversized(files);
    if (big) { msg.textContent = `"${big.name}" is over 10 MB.`; msg.className = "msg error"; return; }

    saveBtn.disabled = true;
    msg.className = "msg"; msg.textContent = "Saving payment…";

    try {
      // settled before anything is written: can a claim keep a balance yet?
      const claimPartPay = items.some((it) => isClaimType(it.type)) ? await claimPartPayReady() : false;
      // How much is being settled on each item now.
      const allocInputs = $$(".alloc-amt", card);
      const allocations = items
        .map((it, i) => ({
          it,
          // a claim that cannot hold a balance yet is always paid in full
          amount: isClaimType(it.type) && !claimPartPay ? remainingOf(it.type, it.r)
            : allocInputs[i] ? Number(allocInputs[i].value) || 0 : remainingOf(it.type, it.r),
        }))
        // keep zero rows when there is nothing left to pay — that is how a
        // zero-value invoice gets closed off
        .filter((a) => a.amount > 0 || remainingOf(a.it.type, a.it.r) === 0);
      if (!allocations.length) throw new Error("Enter how much is being paid against at least one item.");

      // Credit notes used in this payment, spread over that supplier's lines.
      // What a line gets from a note is not transferred; the rest of it is.
      const uses = $$(".credit-amt", card)
        .map((i) => ({ note: (card._credits || []).find((n) => n.id === i.dataset.id), amount: round2(i.value) }))
        .filter((u) => u.note && u.amount > 0);
      const spread = spreadCredit(allocations, uses);
      for (const u of uses) {
        if (Math.abs((spread.placed.get(u.note.id) || 0) - u.amount) > 0.01) {
          throw new Error(`${creditName(u.note)} cannot be used for ${money(u.amount, u.note.currency)} here — that is more than is being paid to that supplier now, or more than the note has left.`);
        }
      }
      if (uses.length) {
        // someone else may have used a note since this form was opened
        const { data: fresh, error: fErr } = await sb
          .from("credit_notes").select("id,amount,used_amount,closed_at").in("id", uses.map((u) => u.note.id));
        if (fErr) throw fErr;
        for (const u of uses) {
          const now = (fresh || []).find((n) => n.id === u.note.id);
          if (!now || now.closed_at || creditLeft(now) < u.amount - 0.01) {
            throw new Error(`${creditName(u.note)} no longer has ${money(u.amount, u.note.currency)} left — close this form and open it again.`);
          }
        }
      }
      allocations.forEach((al, i) => {
        al.credit = spread.on[i];
        al.cash = round2(al.amount - spread.on[i]);
      });

      const payments = allocations.filter((a) => a.it.type === "payment");
      const claims = allocations.filter((a) => a.it.type !== "payment");
      // What is written against the transfer is the cash part of each invoice.
      // A zero row still closes a zero-value invoice that no note covers.
      const cashRows = payments.filter((a) => a.cash > 0 || (a.credit === 0 && remainingOf(a.it.type, a.it.r) === 0));
      // nothing left the bank at all: the credit notes covered everything
      const creditOnly = spread.rows.length > 0 && !cashRows.length && !claims.length && !(amount > 0);

      // the slip goes up first: it is the step most likely to fail (a weak
      // connection), and failing here nothing has been written
      const proofPaths = creditOnly ? [] : await uploadAll("payment-proofs", files);

      // Credit notes next. It is the one step the database itself may refuse
      // (a note used up a moment ago), and refused here there is no transfer
      // record left behind with nothing against it.
      let creditIds = [];
      if (spread.rows.length) {
        const { data: made, error: crErr } = await sb
          .from("credit_allocations")
          .insert(spread.rows.map((x) => ({ ...x, applied_date: paidDate, applied_by: state.user.id })))
          .select("id");
        if (crErr) throw crErr;
        creditIds = (made || []).map((x) => x.id);
        card._creditApplied = true;
      }

      let batch = null;
      if (!creditOnly) {
        const { data: made, error: bErr } = await sb
          .from("disbursement_batches")
          .insert({
            created_by: state.user.id,
            paid_date: paidDate,
            amount,
            currency,
            bank_ref: bankRef || null,
            fees: feesVal || null,
            note: note || null,
            proof_path: proofPaths[0] || null,
            proof_paths: proofPaths.length ? proofPaths : null,
            verification: card._verification || null,
          })
          .select()
          .single();
        if (bErr) throw bErr;
        batch = made;
      }
      const batchId = batch ? batch.id : null;
      // tie the credit to the transfer it came off, so that correcting the
      // transfer's date later moves the credit with it. Its own date is
      // already right, so a failure here is not worth stopping for.
      if (batch && creditIds.length) {
        await sb.from("credit_allocations").update({ batch_id: batch.id }).in("id", creditIds);
      }

      // Record how much of this transfer went to each invoice. The database
      // adds transfers and credit notes up and marks an invoice paid only
      // when the two together cover it.
      if (cashRows.length) {
        const { error: aErr } = await sb.from("payment_allocations").insert(
          cashRows.map((a) => ({ batch_id: batchId, payment_request_id: a.it.r.id, amount: a.cash }))
        );
        if (aErr) throw aErr;
      }

      // Trip and petty cash claims: the same record of how much of this
      // transfer went to each one. The database marks a claim paid only when
      // it is fully covered, so a part-paid claim stays in Disburse with its
      // balance. Before the claims table exists they are stamped paid in full.
      if (claims.length && claimPartPay) {
        const { error: cErr } = await sb.from("claim_allocations").insert(
          claims.map((a) => claimAllocRow(batchId, a.it.type, a.it.r.id, a.amount))
        );
        if (cErr) throw cErr;
      }
      const stamp = claimPartPay
        ? { paid_by: state.user.id, batch_id: batchId }
        : { paid_at: new Date(paidDate + "T12:00:00").toISOString(), paid_by: state.user.id, batch_id: batchId };
      const byType = {};
      claims.forEach((a) => (byType[a.it.type] = byType[a.it.type] || []).push(a.it.r.id));
      for (const [type, ids] of Object.entries(byType)) {
        const { error: uErr } = await sb.from(TYPES[type].table).update(stamp).in("id", ids);
        if (uErr) throw uErr;
      }
      // keep paid_by / batch_id on the invoices for reporting. Settled by a
      // credit note alone there is no transfer to point at.
      if (payments.length) {
        const { error: mErr } = await sb
          .from("payment_requests")
          .update(batch ? { paid_by: state.user.id, batch_id: batch.id } : { paid_by: state.user.id })
          .in("id", payments.map((a) => a.it.r.id));
        if (mErr) throw mErr;
      }

      // reprice foreign-currency requests into IDR using the actual paid value
      try {
        const idrPaidInput = card.querySelector("input[name=idr_paid]");
        // rupiah that went to the foreign items: the figure typed for them, or,
        // on a rupiah transfer, what is left once the rupiah items in the same
        // payment have taken theirs
        const idrSide = allocations
          .filter((a) => (TYPES[a.it.type].currency(a.it.r) || "IDR") === "IDR")
          .reduce((s, a) => s + a.cash, 0);
        const idrPaid = (idrPaidInput ? Number(idrPaidInput.value) : 0) || (currency === "IDR" ? Math.max(0, amount - idrSide) : 0);
        const foreign = items.filter((it) => it.type === "payment" && (it.r.currency || "IDR") !== "IDR");
        const foreignCurs = [...new Set(foreign.map((it) => it.r.currency))];
        if (idrPaid > 0 && foreign.length && foreignCurs.length === 1) {
          // a credit note covers part of an invoice without any rupiah leaving,
          // so the rate is the rupiah paid over what was actually paid for
          const fCredit = allocations
            .filter((a) => a.it.type === "payment" && (a.it.r.currency || "IDR") !== "IDR")
            .reduce((s, a) => s + a.credit, 0);
          const fTotal = foreign.reduce((s, it) => s + Number(it.r.amount || 0), 0) - fCredit;
          if (fTotal > 0) {
            const rate = idrPaid / fTotal;
            for (const it of foreign) {
              await repriceToIdr(it.r, Number(it.r.amount) * rate);
            }
            toast(`Items repriced at 1 ${foreignCurs[0]} = ${Math.round(rate).toLocaleString()} IDR`);
          }
        }
      } catch (rpErr) {
        toast("Paid, but repricing failed: " + (rpErr.message || rpErr), "error");
      }

      // file the transfer proof(s) in Drive and refresh the sheet (best effort)
      const refs = items.map((it) => it.r.ref_number).filter(Boolean).join(", ");
      (batch ? files : []).forEach((file, i) => {
        const ext = file.name.includes(".") ? file.name.slice(file.name.lastIndexOf(".")) : "";
        const nth = i ? ` ${i + 1}` : "";
        syncFileToDrive(file, `${paidDate} - payment proof${nth}${refs ? " - " + safeName(refs) : ""}${bankRef ? " - " + safeName(bankRef) : ""}${ext}`);
      });
      state.purchAll = null; state.expAll = null; // purchasing book must reload
      syncToGoogleSheet({ silent: true });

      // an item paid short of what it owed is not "paid": say where the rest is
      const short = allocations.filter((a) => a.amount < remainingOf(a.it.type, a.it.r) - 0.01).length;
      closeModal();
      toast(short
        ? `Payment saved — ${short} item${short === 1 ? "" : "s"} part-paid, the balance stays in Disburse`
        : creditOnly ? "Settled with the credit note — nothing to transfer 🧾"
        : spread.rows.length ? "Payment saved — credit note applied, marked paid 💸"
        : "Payment saved — marked paid 💸");
      route();
    } catch (err) {
      msg.textContent = friendlyError(err);
      msg.className = "msg error";
      saveBtn.disabled = false;
      if (card._creditApplied) {
        // the note is already on the invoice: these figures are out of date
        msg.textContent += " — The credit note WAS applied, the transfer was not recorded. Close this form and open it again to pay what is left.";
        saveBtn.disabled = true;
        state.purchAll = null; state.expAll = null;
        route(); // the page behind must show the new balance
      }
    }
  }

  // ==========================================================================
  //  CREDIT NOTES (Disburse) — record a supplier's credit note, see where it
  //  was used, take a use back, close a note whose balance will not be used.
  //  ctx: { suppliers, currencies } from the items now waiting in Disburse.
  // ==========================================================================
  async function openCreditNotes(ctx = {}) {
    const mayEdit = canAny(["approval", "disburse"]);
    const card = el(`
      <div>
        <div style="display:flex;justify-content:space-between;align-items:start;gap:12px">
          <div>
            <h3 style="margin:0 0 4px">🧾 Supplier credit notes</h3>
            <span class="hint">Money a supplier owes us. It comes off the next transfer to that supplier.</span>
          </div>
          <button class="btn btn-ghost btn-sm" data-close>✕</button>
        </div>
        <div id="cn-body" style="margin-top:14px"><div class="loading">Loading…</div></div>
      </div>`);
    openModal(card);
    const body = card.querySelector("#cn-body");

    const notes = await loadCredits(true);
    if (!card.isConnected) return;
    if (notes === null) {
      body.innerHTML = '<p class="msg error" style="display:block">Credit notes need a database update that has not been run yet: setup-credit-notes.sql.</p>';
      return;
    }
    // after any change: this list again, and the Disburse page behind it
    const reload = (text) => {
      if (text) toast(text);
      state.purchAll = null; state.expAll = null;
      route();
      openCreditNotes(ctx);
    };

    const isOpen = (n) => !n.closed_at && creditLeft(n) > 0;
    const open = notes.filter(isOpen);
    const done = notes.filter((n) => !isOpen(n));
    const names = [...new Set([...(ctx.suppliers || []), ...notes.map((n) => n.payee_name)].filter(Boolean))].sort();
    const curs = [...new Set(["IDR", ...(ctx.currencies || []), ...SP_CURRENCIES])];
    const today = new Date().toISOString().slice(0, 10);

    const rowHtml = (n) => {
      const files = Array.isArray(n.attachment_paths) ? n.attachment_paths : [];
      const used = Number(n.used_amount || 0);
      const left = creditLeft(n);
      const about = [n.ref_number, n.note_date ? fmtDate(n.note_date) : "", n.reason].filter(Boolean).join(" · ");
      const standing = n.closed_at
        ? `closed${left > 0 ? ` with ${money(left, n.currency)} unused` : ""}${n.close_reason ? ` — ${esc(n.close_reason)}` : ""}`
        : left > 0 ? "" : "used up";
      return `<div class="cn-item${n.closed_at || left <= 0 ? " done" : ""}" data-id="${n.id}">
        <div class="cn-top">
          <div>
            <b>${esc(n.payee_name)}</b>
            ${about ? `<div class="paytiny">${esc(about)}</div>` : ""}
            ${standing ? `<div class="paytiny">${standing}</div>` : ""}
          </div>
          <div class="cn-left">
            <b>${money(n.closed_at ? 0 : left, n.currency)}</b> left
            <div class="paytiny">of ${money(n.amount, n.currency)}${used > 0 ? ` · ${money(used, n.currency)} used` : ""}</div>
          </div>
        </div>
        <div class="cn-act">
          ${files.map((p, i) => `<a class="btn btn-ghost btn-sm cn-file" data-path="${esc(p)}" target="_blank" rel="noopener" title="${esc(fileLabel(p))}">📎 Document${files.length > 1 ? " " + (i + 1) : ""}</a>`).join("")}
          ${used > 0 ? '<button class="btn btn-ghost btn-sm cn-uses" title="Which invoices it was used on">Used on…</button>' : ""}
          ${mayEdit && !n.closed_at && left > 0 ? '<button class="btn btn-ghost btn-sm cn-close" title="The rest will not come off a payment (refunded in cash, expired)">Close</button>' : ""}
          ${mayEdit && n.closed_at ? '<button class="btn btn-ghost btn-sm cn-reopen">↩︎ Reopen</button>' : ""}
          ${mayEdit && used === 0 ? '<button class="btn btn-ghost btn-sm cn-del" title="Entered by mistake">🗑 Delete</button>' : ""}
        </div>
        <div class="cn-uses-row hidden"></div>
      </div>`;
    };
    const table = (list) => `<div class="cn-list">${list.map(rowHtml).join("")}</div>`;

    body.innerHTML = `
      ${mayEdit
        ? `<button class="btn btn-primary btn-sm" id="cn-new">➕ New credit note</button>
           <form id="cn-form" class="hidden" style="margin-top:12px">
             <div class="form-grid">
               <label>Supplier
                 <input name="payee_name" list="cn-suppliers" required placeholder="As written on their invoices" autocomplete="off" />
                 <datalist id="cn-suppliers">${names.map((x) => `<option value="${esc(x)}"></option>`).join("")}</datalist>
               </label>
               <label>Credit note number
                 <input name="ref_number" placeholder="e.g. CN-2026-0042" />
               </label>
               <label>Date
                 <input name="note_date" type="date" value="${today}" />
               </label>
               <label>Amount
                 <input name="amount" type="number" step="0.01" min="0" required />
               </label>
               <label>Currency
                 <select name="currency">${curs.map((c) => `<option ${c === "IDR" ? "selected" : ""}>${c}</option>`).join("")}</select>
               </label>
               <label>What it is for <span class="hint">(optional)</span>
                 <input name="reason" placeholder="e.g. 2 drivers returned" />
               </label>
               <div class="full">
                 <label>The credit note document <span class="hint">(optional)</span></label>
                 <label class="file-drop">
                   <input type="file" name="attachment" multiple accept="image/*,.pdf" />
                   <span id="cn-file-label">📎 Click to attach the credit note</span>
                 </label>
                 <div class="file-list" id="cn-file-list"></div>
               </div>
             </div>
             <p class="hint" id="cn-match" style="margin:8px 0 0"></p>
             <div class="modal-actions">
               <button type="submit" class="btn btn-primary">💾 Save credit note</button>
               <button type="button" class="btn btn-ghost" id="cn-cancel">Cancel</button>
             </div>
             <p id="cn-msg" class="msg"></p>
           </form>`
        : ""}
      <div style="margin-top:16px">
        ${open.length
          ? table(open)
          : '<p class="sub" style="margin:0">No credit note is waiting to be used.</p>'}
      </div>
      ${done.length
        ? `<p class="sub" style="margin:14px 0 0"><a href="#" id="cn-show-done">Show the ${done.length} used up or closed</a></p>
           <div id="cn-done" class="hidden" style="margin-top:8px">${table(done)}</div>`
        : ""}`;

    // attachments open from a signed link
    $$(".cn-file", body).forEach(async (aEl) => {
      const { data } = await sb.storage.from("invoices").createSignedUrl(aEl.dataset.path, 600);
      if (data) aEl.href = data.signedUrl; else aEl.classList.add("hidden");
    });

    card.querySelector("#cn-show-done")?.addEventListener("click", (e) => {
      e.preventDefault();
      card.querySelector("#cn-done").classList.toggle("hidden");
    });

    // ---- where a note was used, and taking a use back ----
    $$(".cn-uses", body).forEach((b) =>
      b.addEventListener("click", async () => {
        const item = b.closest(".cn-item");
        const id = item.dataset.id;
        const n = notes.find((x) => x.id === id);
        const cell = item.querySelector(".cn-uses-row");
        if (!cell.classList.toggle("hidden")) {
          cell.innerHTML = '<span class="hint">Loading…</span>';
          const { data: used, error } = await sb
            .from("credit_allocations").select("*").eq("credit_note_id", id).order("created_at");
          if (error) { cell.innerHTML = errorBox(friendlyError(error)); return; }
          const reqIds = [...new Set((used || []).map((u) => u.payment_request_id))];
          const { data: reqs } = reqIds.length
            ? await sb.from("payment_requests").select("id,title,ref_number,payee_name").in("id", reqIds)
            : { data: [] };
          cell.innerHTML = (used || [])
            .map((u) => {
              const q = (reqs || []).find((x) => x.id === u.payment_request_id) || {};
              return `<div class="cn-use" data-use="${u.id}">
                <span>${esc(fmtDate(u.applied_date || u.created_at))} · ${esc(q.ref_number || q.title || "invoice")}${
                  q.ref_number && q.title ? ` <span class="paytiny">${esc(q.title)}</span>` : ""
                }</span>
                <span><b>${money(u.amount, n.currency)}</b>
                  ${mayEdit ? '<button class="btn btn-ghost btn-sm cn-unuse" title="Applied by mistake — take it back">↩︎ Take back</button>' : ""}</span>
              </div>`;
            })
            .join("") || '<span class="hint">Not used yet.</span>';
          $$(".cn-unuse", cell).forEach((ub) =>
            ub.addEventListener("click", async () => {
              const u = used.find((x) => x.id === ub.closest(".cn-use").dataset.use);
              if (!confirm(`Take ${money(u.amount, n.currency)} of this credit note back off the invoice?\n\nThe invoice goes back to Disburse with that amount still to pay, and the credit note gets it back.`)) return;
              ub.disabled = true;
              const { error: dErr } = await sb.from("credit_allocations").delete().eq("id", u.id);
              if (dErr) { toast(friendlyError(dErr), "error"); ub.disabled = false; return; }
              reload("Credit taken back — the invoice is in Disburse again");
            })
          );
        }
      })
    );

    if (!mayEdit) return;

    const act = (sel, fn) =>
      $$(sel, body).forEach((b) =>
        b.addEventListener("click", () => fn(notes.find((x) => x.id === b.closest(".cn-item").dataset.id), b))
      );
    act(".cn-del", async (n, b) => {
      if (!confirm(`Delete ${creditName(n)} of ${money(n.amount, n.currency)} from ${n.payee_name}?`)) return;
      b.disabled = true;
      const { error } = await sb.from("credit_notes").delete().eq("id", n.id);
      if (error) { toast(friendlyError(error), "error"); b.disabled = false; return; }
      reload("Credit note deleted");
    });
    act(".cn-close", async (n, b) => {
      const why = prompt(`Close ${creditName(n)} with ${money(creditLeft(n), n.currency)} unused?\n\nUse this when the rest will not come off a payment (the supplier refunded it, or it expired). Reason:`, "");
      if (why === null) return;
      b.disabled = true;
      const { error } = await sb.from("credit_notes").update({
        closed_at: new Date().toISOString(), closed_by: state.user.id, close_reason: why.trim() || null,
      }).eq("id", n.id);
      if (error) { toast(friendlyError(error), "error"); b.disabled = false; return; }
      reload("Credit note closed");
    });
    act(".cn-reopen", async (n, b) => {
      b.disabled = true;
      const { error } = await sb.from("credit_notes").update({ closed_at: null, closed_by: null, close_reason: null }).eq("id", n.id);
      if (error) { toast(friendlyError(error), "error"); b.disabled = false; return; }
      reload("Credit note reopened");
    });

    // ---- a new credit note ----
    const form = card.querySelector("#cn-form");
    const fmsg = card.querySelector("#cn-msg");
    const fi = form.querySelector("input[name=attachment]");
    wireMultiFile(fi, card.querySelector("#cn-file-label"), card.querySelector("#cn-file-list"), "📎 Click to attach the credit note");
    card.querySelector("#cn-new").addEventListener("click", () => {
      form.classList.remove("hidden");
      card.querySelector("#cn-new").classList.add("hidden");
      form.payee_name.focus();
    });
    card.querySelector("#cn-cancel").addEventListener("click", () => {
      form.classList.add("hidden");
      card.querySelector("#cn-new").classList.remove("hidden");
    });
    // the note is matched to invoices by supplier name: say what it will meet
    const matchHint = () => {
      const v = form.payee_name.value.trim();
      const hit = v && (ctx.suppliers || []).filter((x) => sameSupplier(x, v));
      card.querySelector("#cn-match").textContent = !v ? ""
        : hit.length ? `Will be offered when paying: ${hit.join(", ")}.`
        : "No approved invoice from this supplier is waiting in Disburse right now — the note is offered as soon as one is. The name must match the one on their invoices.";
    };
    form.payee_name.addEventListener("input", matchHint);

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const amount = round2(form.amount.value);
      if (!form.payee_name.value.trim()) { fmsg.textContent = "Enter the supplier."; fmsg.className = "msg error"; return; }
      if (!(amount > 0)) { fmsg.textContent = "Enter the amount of the credit note."; fmsg.className = "msg error"; return; }
      const files = pickedFiles(fi);
      const big = oversized(files);
      if (big) { fmsg.textContent = `"${big.name}" is over 10 MB.`; fmsg.className = "msg error"; return; }
      const btn = form.querySelector("button[type=submit]");
      btn.disabled = true; fmsg.className = "msg"; fmsg.textContent = "Saving…";
      try {
        const paths = await uploadAll("invoices", files, "cn");
        const { error } = await sb.from("credit_notes").insert({
          created_by: state.user.id,
          payee_name: form.payee_name.value.trim(),
          ref_number: form.ref_number.value.trim() || null,
          note_date: form.note_date.value || null,
          amount,
          currency: form.currency.value,
          reason: form.reason.value.trim() || null,
          attachment_paths: paths.length ? paths : null,
        });
        if (error) throw error;
        reload("Credit note saved 🧾");
      } catch (err) {
        fmsg.textContent = friendlyError(err); fmsg.className = "msg error";
        btn.disabled = false;
      }
    });
  }

  // ==========================================================================
  //  VIEW: DISBURSE (admin) — approved & unpaid items, grouped by user
  // ==========================================================================
  // Take an approved item out of the payment queue. It was approved, so this is
  // not a rejection — it is a decision after the fact (invoice voided, credited,
  // duplicate, paid some other way) and is recorded as its own status with who,
  // when and why. Money already sent on a part-paid item stays on record.
  async function cancelDisbursement(type, r) {
    const cur = TYPES[type].currency(r) || "IDR";
    const paid = paidSoFar(r);
    const reason = prompt(
      `Cancel the payment of ${money(remainingOf(type, r), cur)} for "${TYPES[type].title(r)}"?\n\n` +
      (paid > 0 ? `${money(paid, cur)} already sent on this item stays recorded.\n\n` : "") +
      "Reason (shown to the requester):",
      ""
    );
    if (reason === null) return;
    if (!reason.trim()) { toast("Give a reason — the requester will see it", "error"); return; }
    const { error } = await sb
      .from(TYPES[type].table)
      .update({
        status: "cancelled",
        cancelled_by: state.user.id,
        cancelled_at: new Date().toISOString(),
        cancel_reason: reason.trim(),
      })
      .eq("id", r.id);
    if (error) { toast(friendlyError(error), "error"); return; }
    state.purchAll = null;
    state.expAll = null;
    toast("Payment cancelled — the requester can see why");
    route();
  }

  // Total for a set of items: per-currency, plus an IDR equivalent when any
  // of them are foreign. Recomputed as the selection changes.
  function destTotalHtml(items) {
    const totals = {};
    let idr = 0, foreign = false, unknown = false;
    items.forEach((it) => {
      const c = TYPES[it.type].currency(it.r) || "IDR";
      totals[c] = (totals[c] || 0) + remainingOf(it.type, it.r);
      if (c !== "IDR") foreign = true;
      const v = idrOutstanding(it.type, it.r);
      if (v == null) unknown = true; else idr += v;
    });
    if (!items.length) return '<span class="fx-hint">nothing selected</span>';
    return (
      Object.entries(totals).map(([c, v]) => money(v, c)).join(" + ") +
      (foreign ? `<div class="fx-hint">≈ ${money(idr, "IDR")}${unknown ? " + unknown" : ""}</div>` : "")
    );
  }

  // --------------------------------------------------------------------------
  //  Payment order. Which supplier gets paid first is a decision, not a
  //  property of the data, so it is kept on this browser rather than in the
  //  database — the printed instruction sheet is what carries it to the team.
  //  Destinations that have never been ordered sit after the ones that have.
  // --------------------------------------------------------------------------
  const DIS_ORDER_KEY = "gs-disburse-order";
  function loadPayOrder() {
    try { return JSON.parse(localStorage.getItem(DIS_ORDER_KEY)) || {}; } catch (_e) { return {}; }
  }
  function savePayOrder(keys, live) {
    const rank = loadPayOrder();
    keys.forEach((k, i) => (rank[k] = i));
    // drop rankings for payees that are no longer waiting to be paid
    const alive = new Set(live);
    Object.keys(rank).forEach((k) => { if (!alive.has(k)) delete rank[k]; });
    try { localStorage.setItem(DIS_ORDER_KEY, JSON.stringify(rank)); } catch (_e) { /* private mode */ }
  }
  // stable sort by saved rank; anything unranked keeps its natural order, last
  function byPayOrder(keys, rank) {
    return keys
      .map((k, i) => ({ k, i, r: rank[k] != null ? rank[k] : Infinity }))
      .sort((a, b) => (a.r !== b.r ? a.r - b.r : a.i - b.i))
      .map((x) => x.k);
  }

  // Drag to reorder, driven by pointer events so a finger works the same as a
  // mouse — HTML5 drag-and-drop never fires on touch.
  function makeSortable(container, itemSel, onDrop) {
    container.addEventListener("pointerdown", (e) => {
      const handle = e.target.closest(".drag-handle");
      if (!handle || !container.contains(handle)) return;
      const item = handle.closest(itemSel);
      if (!item || item.parentElement !== container) return;
      e.preventDefault();
      item.classList.add("dragging");
      handle.setPointerCapture(e.pointerId);

      const move = (ev) => {
        const others = [...container.children].filter((c) => c.matches(itemSel) && c !== item);
        // drop above the first sibling whose middle the pointer has passed
        const before = others.find((sib) => {
          const box = sib.getBoundingClientRect();
          return ev.clientY < box.top + box.height / 2;
        });
        if (before) { if (before !== item.nextSibling) container.insertBefore(item, before); }
        else if (container.lastElementChild !== item) container.append(item);
      };
      const end = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", end);
        handle.removeEventListener("pointercancel", end);
        item.classList.remove("dragging");
        onDrop([...container.children].filter((c) => c.matches(itemSel)).map((c) => c.dataset.sortKey));
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", end);
      handle.addEventListener("pointercancel", end);
    });
  }

  async function renderDisburse() {
    const root = $("#view-root");
    root.innerHTML = '<div class="loading">Loading items to disburse…</div>';

    const pull = (table) =>
      sb.from(table).select("*").eq("status", "approved").is("paid_at", null).order("reviewed_at", { ascending: true });

    const [pay, trip, petty] = await Promise.all([
      pull("payment_requests"),
      pull("trip_reimbursements"),
      pull("petty_cash_claims"),
    ]);
    const firstErr = pay.error || trip.error || petty.error;
    if (firstErr) { root.innerHTML = errorBox(firstErr.message); return; }

    const items = [
      ...(pay.data || []).map((r) => ({ type: "payment", r })),
      ...(trip.data || []).map((r) => ({ type: "trip", r })),
      ...(petty.data || []).map((r) => ({ type: "petty", r })),
    ];

    // supplier credit notes with something left (null: not installed yet)
    const credits = await loadCredits();
    const creditTaken = {}; // what the payees listed so far have claimed of each note
    const creditBtn = `<button class="btn btn-ghost btn-sm" id="dis-credits" title="Credit notes from suppliers — taken off the next transfer to them">🧾 Credit notes${
      credits && credits.length ? ` (${credits.length})` : ""
    }</button>`;
    const wireCredits = () =>
      $("#dis-credits", root)?.addEventListener("click", () =>
        openCreditNotes({
          suppliers: [...new Set(items.filter((it) => it.type === "payment").map((it) => it.r.payee_name).filter(Boolean))],
          currencies: [...new Set(items.map((it) => TYPES[it.type].currency(it.r)).filter(Boolean))],
        })
      );

    if (!items.length) {
      root.innerHTML =
        '<div class="card panel empty"><div class="big">🎉</div><h3>All settled</h3>' +
        '<p class="sub">No approved items are waiting to be paid.</p>' + creditBtn + "</div>";
      wireCredits();
      return;
    }

    // fetch requester profiles (name + rekening)
    const ids = [...new Set(items.map((it) => it.r.requester_id))];
    const profMap = {};
    const { data: profs } = await sb
      .from("profiles")
      .select("id,full_name,email,bank_name,bank_account_number,bank_account_name")
      .in("id", ids);
    const nameMap = {};
    (profs || []).forEach((p) => {
      profMap[p.id] = p;
      nameMap[p.id] = p.full_name || p.email;
    });

    // group by requester
    const groups = {};
    items.forEach((it) => {
      (groups[it.r.requester_id] = groups[it.r.requester_id] || []).push(it);
    });

    const destList = []; // flat list of destination sub-groups, indexed by the Pay buttons
    const grandCount = items.length;
    let html = `
      <div class="toolbar" style="margin-bottom:18px">
        <span class="sub" style="margin:0">${grandCount} approved item${
          grandCount === 1 ? "" : "s"
        } across ${Object.keys(groups).length} employee${
          Object.keys(groups).length === 1 ? "" : "s"
        } awaiting payment.</span>
        <span class="spacer"></span>
        ${creditBtn}
        <button class="btn btn-ghost btn-sm" id="dis-sel-all" title="Tick every item on this page">☑️ Select all</button>
        <button class="btn btn-ghost btn-sm" id="print-all">🖨️ Print all pending payments</button>
      </div>
      <p class="hint" style="margin:-8px 0 14px">⠿ Drag a payee to set which one is paid first — the order carries into the printed instruction sheet.<br>☑️ Tick items from any payee to pay them together — one transfer recorded once, for a run that is sent to one account and paid out from there.</p>
      <div id="dis-groups">`;

    const payRank = loadPayOrder();
    const liveKeys = [];
    for (const uid of byPayOrder(Object.keys(groups), payRank)) {
      const p = profMap[uid] || {};
      const name = p.full_name || p.email || "Unknown user";
      const groupItems = groups[uid];

      // employee rekening (for trip / petty reimbursements)
      const hasRek = p.bank_account_number;
      const bankLine = hasRek
        ? `<div class="dg-bank">${esc(p.bank_name || "Bank")} · <span class="rek">${esc(
            p.bank_account_number
          )}</span>${p.bank_account_name ? " · " + esc(p.bank_account_name) : ""}</div>`
        : `<div class="dg-bank missing">⚠️ No rekening on file — ask ${esc(name)} to set it in My Settings</div>`;

      // per-currency subtotal (what you actually transfer), plus an IDR equivalent
      const totals = {};
      let gIdr = 0, gForeign = false, gUnknown = false;
      groupItems.forEach((it) => {
        const cur = TYPES[it.type].currency(it.r) || "IDR";
        const amt = remainingOf(it.type, it.r);
        totals[cur] = (totals[cur] || 0) + amt;
        if (cur !== "IDR") gForeign = true;
        const v = idrOutstanding(it.type, it.r);
        if (v == null) gUnknown = true; else gIdr += v;
      });
      const totalStr =
        Object.entries(totals).map(([c, v]) => money(v, c)).join(" + ") +
        (gForeign
          ? `<div class="fx-hint" style="font-weight:600">≈ ${money(gIdr, "IDR")} est.${gUnknown ? " + unknown" : ""}</div>`
          : "");

      // sub-group by destination account: supplier/payee for payment requests,
      // the employee's own rekening for reimbursements. One transfer per group.
      const dests = {};
      groupItems.forEach((it) => {
        const { type, r } = it;
        let key, label, bank, acct, holder;
        if (type === "payment") {
          if (r.bank_account_number) {
            key = "a:" + String(r.bank_account_number).replace(/\D+/g, "");
            bank = r.bank_name; acct = r.bank_account_number; holder = r.bank_account_name;
          } else {
            key = "p:" + String(r.payee_name || "").trim().toLowerCase();
          }
          label = "🏭 " + (r.payee_name || "Supplier");
        } else {
          key = "self";
          label = "🧾 Reimbursement to " + name;
          bank = p.bank_name; acct = p.bank_account_number; holder = p.bank_account_name;
        }
        if (!dests[key]) dests[key] = { label, bank, acct, holder, items: [] };
        dests[key].items.push(it);
        // the payment form names the payee on each line of a combined payment
        it.dest = { label: dests[key].label, bank: dests[key].bank, acct: dests[key].acct, holder: dests[key].holder };
      });

      const destHtml = byPayOrder(Object.keys(dests), payRank)
        .map((dk) => {
          const d = dests[dk];
          // credit notes this supplier has open, and what the transfer comes to
          const plan = creditPlan(d.items, credits || [], creditTaken);
          const dTotals = {};
          d.items.forEach((it) => {
            const c = TYPES[it.type].currency(it.r) || "IDR";
            dTotals[c] = (dTotals[c] || 0) + remainingOf(it.type, it.r);
          });
          const cn = creditNetText(dTotals, plan);
          const creditLine = cn
            ? `<div class="dest-credit">🧾 Credit note${plan.list.length === 1 ? "" : "s"}${cn.names ? " " + esc(cn.names) : ""}: <b>${cn.off}</b> comes off — ${cn.covered ? "<b>nothing left to transfer</b>" : `transfer <b>${cn.net}</b>`}</div>`
            : "";
          destList.push({ uid, items: d.items, label: d.label, bank: d.bank, acct: d.acct, holder: d.holder, credit: plan });
          const di = destList.length - 1;
          const destSortKey = "d:" + uid + "|" + dk;
          liveKeys.push(destSortKey);

          const dTotalStr = destTotalHtml(d.items);
          const acctLine = d.acct
            ? `${esc(d.bank || "Bank")} · <span class="rek">${esc(d.acct)}</span>${d.holder ? " · " + esc(d.holder) : ""}`
            : '<span class="missing">⚠️ no account on file</span>';

          const rowsHtml = d.items
            .map((it, i) => {
              const { type, r } = it;
              const cur = TYPES[type].currency(r) || "IDR";
              const partial = isPartiallyPaid(r);
              const amt = partial ? remainingOf(type, r) : TYPES[type].amount(r);
              const idrEq = idrOutstanding(type, r);
              return `
                <tr data-type="${type}" data-id="${r.id}">
                  <td><input type="checkbox" class="sel-dest" data-di="${di}" data-i="${i}"
                             style="width:17px;height:17px;accent-color:var(--green-600)" /></td>
                  <td><span class="type-tag ${type}">${TYPES[type].label}</span></td>
                  <td>${esc(TYPES[type].title(r))}${
                    partial
                      ? `<div class="paytiny">part-paid ${money(paidSoFar(r), cur)} of ${money(TYPES[type].amount(r), cur)}</div>`
                      : ""
                  }</td>
                  <td>${fmtDate(r.reviewed_at)}</td>
                  <td class="amount">${amt != null ? money(amt, cur) : "—"}${
                    cur !== "IDR"
                      ? `<div class="paytiny">${idrEq != null ? "≈ " + money(idrEq, "IDR") + " est." : "no IDR estimate"}</div>`
                      : ""
                  }</td>
                  <td style="white-space:nowrap">
                    <button class="btn btn-ghost btn-sm mark-paid" data-type="${type}" data-id="${r.id}">Pay this only</button>
                    <button class="btn btn-ghost btn-sm cancel-disb" data-type="${type}" data-id="${r.id}" title="Take this out of the payment queue">✕ Cancel</button>
                  </td>
                </tr>`;
            })
            .join("");

          return `
            <div class="dest-sec" data-di="${di}" data-sort-key="${esc(destSortKey)}">
              <div class="dest-head">
                <div class="drag-row">
                  <span class="drag-handle" title="Drag to change the payment order">⠿</span>
                  <div>
                    <div class="dest-name"><span class="pay-order"></span>${esc(d.label)}</div>
                    <div class="dest-bank">${acctLine}</div>
                    ${creditLine}
                  </div>
                </div>
                <div class="dest-actions">
                  <span class="dest-total" data-di="${di}">${dTotalStr}</span>
                  <button class="btn btn-success btn-sm pay-dest" data-di="${di}">💸 Pay (${d.items.length})</button>
                </div>
              </div>
              <div class="table-wrap">
                <table>
                  <thead><tr>
                    <th style="width:34px"><input type="checkbox" class="sel-dest-all" data-di="${di}"
                        title="Select all for this payee" style="width:17px;height:17px;accent-color:var(--green-600)" /></th>
                    <th>Type</th><th>Description</th><th>Approved</th><th>Amount</th><th></th></tr></thead>
                  <tbody>${rowsHtml}</tbody>
                </table>
              </div>
            </div>`;
        })
        .join("");

      html += `
        <div class="card panel disburse-group" data-sort-key="u:${uid}">
          <div class="dg-head">
            <div class="drag-row">
              <span class="drag-handle" title="Drag to change the payment order">⠿</span>
              <div>
                <div class="dg-user">${esc(name)}</div>
                ${bankLine}
              </div>
            </div>
            <div style="display:flex;flex-direction:column;align-items:flex-end;gap:8px">
              <div class="dg-total"><div class="lbl">To pay</div><div class="val">${totalStr}</div></div>
              <div style="display:flex;gap:8px">
                <button class="btn btn-ghost btn-sm print-group" data-uid="${uid}">🖨️ Print</button>
                ${
                  // one payment record = one transfer, so only offer "pay all"
                  // when everything for this person goes to the same account
                  Object.keys(dests).length === 1
                    ? `<button class="btn btn-success btn-sm mark-all-paid" data-uid="${uid}">💸 Pay all (${groupItems.length})</button>`
                    : `<span class="hint">${Object.keys(dests).length} accounts — pay each below, or tick items to pay them together</span>`
                }
              </div>
            </div>
          </div>
          ${destHtml}
        </div>`;
      liveKeys.push("u:" + uid);
    }
    html += "</div>";
    // shows once anything is ticked: pays the ticked items, whichever payees they belong to
    html += `
      <div id="dis-selbar" class="selbar hidden">
        <div>
          <div class="selbar-count" id="dis-sel-count"></div>
          <div class="selbar-total" id="dis-sel-total"></div>
        </div>
        <div class="selbar-actions">
          <button class="btn btn-ghost btn-sm" id="dis-sel-clear">Clear</button>
          <button class="btn btn-primary" id="dis-sel-pay">💸 Pay selected</button>
        </div>
      </div>`;

    root.innerHTML = html;

    // ---- payment order: drag to rearrange, numbered to match the print ----
    const renumber = () => {
      $$(".dest-sec", root).forEach((secEl, i) => {
        const badge = secEl.querySelector(".pay-order");
        if (badge) badge.textContent = i + 1;
      });
    };
    renumber();
    const rememberOrder = (keys) => { savePayOrder(keys, liveKeys); renumber(); };
    makeSortable($("#dis-groups", root), ".disburse-group", rememberOrder);
    $$(".disburse-group", root).forEach((cardEl) =>
      makeSortable(cardEl, ".dest-sec", rememberOrder)
    );
    // the printed sheet follows what is on screen, including a drag just made
    const orderedDests = () =>
      $$(".dest-sec", root).map((secEl) => destList[Number(secEl.dataset.di)]).filter(Boolean);

    // row click -> detail modal (ignore the pay button and the checkbox)
    $$("tbody tr", root).forEach((tr) => {
      tr.addEventListener("click", (e) => {
        if (e.target.closest(".mark-paid, .cancel-disb, .sel-dest")) return;
        const it = items.find((x) => x.type === tr.dataset.type && x.r.id === tr.dataset.id);
        if (it) openDetail(it.r, true, nameMap, it.type);
      });
    });
    // per-item payment entry
    $$(".cancel-disb", root).forEach((b) =>
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        const it = items.find((x) => x.type === b.dataset.type && x.r.id === b.dataset.id);
        if (it) cancelDisbursement(it.type, it.r);
      })
    );
    $$(".mark-paid", root).forEach((b) =>
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        const it = items.find((x) => x.type === b.dataset.type && x.r.id === b.dataset.id);
        if (it) openPaymentModal([it]);
      })
    );
    wireCredits();
    // one sheet for the whole payment run
    $("#print-all")?.addEventListener("click", () => printAllDisbursements(orderedDests(), profMap));

    // print buttons (one printable payout sheet per employee)
    $$(".print-group", root).forEach((b) =>
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        printDisbursement(profMap[b.dataset.uid] || {}, groups[b.dataset.uid] || [], credits || []);
      })
    );
    // pay ALL of one employee's items in one payment entry
    $$(".mark-all-paid", root).forEach((b) =>
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        const groupItems = groups[b.dataset.uid] || [];
        if (groupItems.length) openPaymentModal(groupItems);
      })
    );
    // ---- ticking invoices ----
    // Ticks inside one payee narrow that payee's own Pay button. Ticks may also
    // span payees: the bar at the bottom pays everything ticked as ONE payment
    // record — for a run where the money leaves in a single transfer to one
    // account and is paid on to each payee from there.
    const allPicked = () =>
      $$(".sel-dest", root)
        .filter((c) => c.checked)
        .map((c) => destList[Number(c.dataset.di)].items[Number(c.dataset.i)]);

    const refreshBar = () => {
      const picked = allPicked();
      $("#dis-selbar", root).classList.toggle("hidden", !picked.length);
      if (!picked.length) return;
      const n = payeeCount(picked);
      $("#dis-sel-count", root).textContent =
        `${picked.length} item${picked.length === 1 ? "" : "s"} selected` + (n > 1 ? ` · ${n} payees` : "");
      $("#dis-sel-total", root).innerHTML = destTotalHtml(picked);
      $("#dis-sel-pay", root).textContent = `💸 ${n > 1 ? "Pay together" : "Pay selected"} (${picked.length})`;
    };

    const selectedFor = (di) => {
      const d = destList[Number(di)];
      const picked = $$(`.sel-dest[data-di="${di}"]`, root)
        .filter((c) => c.checked)
        .map((c) => d.items[Number(c.dataset.i)]);
      return picked.length ? picked : null; // null = nothing ticked, means "all"
    };

    const refreshDest = (di) => {
      const d = destList[Number(di)];
      const picked = selectedFor(di);
      const shown = picked || d.items;
      const btn = $(`.pay-dest[data-di="${di}"]`, root);
      if (btn) btn.textContent = picked
        ? `💸 Pay selected (${picked.length} of ${d.items.length})`
        : `💸 Pay (${d.items.length})`;
      const tot = $(`.dest-total[data-di="${di}"]`, root);
      if (tot) tot.innerHTML = destTotalHtml(shown);
      const all = $(`.sel-dest-all[data-di="${di}"]`, root);
      if (all) {
        const boxes = $$(`.sel-dest[data-di="${di}"]`, root);
        const n = boxes.filter((c) => c.checked).length;
        all.checked = n === boxes.length && n > 0;
        all.indeterminate = n > 0 && n < boxes.length;
      }
      refreshBar();
    };
    // tick or untick everything on the page
    const tickAll = (on) => {
      $$(".sel-dest", root).forEach((c) => (c.checked = on));
      destList.forEach((_, di) => refreshDest(di));
    };
    $("#dis-sel-all", root)?.addEventListener("click", () => tickAll(true));
    $("#dis-sel-clear", root)?.addEventListener("click", () => tickAll(false));
    $("#dis-sel-pay", root)?.addEventListener("click", () => {
      const picked = allPicked();
      if (picked.length) openPaymentModal(picked);
    });

    $$(".sel-dest", root).forEach((c) =>
      c.addEventListener("click", (e) => { e.stopPropagation(); refreshDest(c.dataset.di); })
    );
    $$(".sel-dest-all", root).forEach((a) =>
      a.addEventListener("click", (e) => {
        e.stopPropagation();
        $$(`.sel-dest[data-di="${a.dataset.di}"]`, root).forEach((c) => (c.checked = a.checked));
        refreshDest(a.dataset.di);
      })
    );

    // pay one destination — the ticked invoices, or all of them if none ticked
    $$(".pay-dest", root).forEach((b) =>
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        const d = destList[Number(b.dataset.di)];
        const items = selectedFor(b.dataset.di) || (d && d.items);
        if (items && items.length) openPaymentModal(items);
      })
    );
  }

  // One sheet covering every pending payment, grouped by employee then by the
  // account the money goes to — one section per actual bank transfer.
  function printAllDisbursements(destList, profMap) {
    if (!destList.length) { toast("Nothing pending to print", "error"); return; }
    const company = cfg.COMPANY_NAME || "Company";
    const today = new Date().toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric" });
    const preparedBy = state.profile.full_name || state.profile.email || "";

    const grand = {};      // per-currency grand total
    let sections = "";
    let n = 0;

    // keep the on-screen order: employee, then their destinations
    const byUid = {};
    destList.forEach((d) => (byUid[d.uid] = byUid[d.uid] || []).push(d));

    Object.keys(byUid).forEach((uid) => {
      const p = profMap[uid] || {};
      const who = p.full_name || p.email || "Unknown user";
      byUid[uid].forEach((d) => {
        n += 1;
        const totals = {};
        d.items.forEach((it) => {
          const c = TYPES[it.type].currency(it.r) || "IDR";
          const a = remainingOf(it.type, it.r);
          totals[c] = (totals[c] || 0) + a;
          grand[c] = (grand[c] || 0) + a;
        });
        // a credit note comes off the transfer: the block shows what to send
        const cn = creditNetText(totals, d.credit);
        if (cn) Object.entries(d.credit.off).forEach(([c, v]) => (grand[c] = (grand[c] || 0) - v));
        const totalStr = cn ? cn.net : Object.entries(totals).map(([c, v]) => money(v, c)).join(" + ");
        const creditHtml = cn
          ? `<div class="credit">Invoices ${esc(Object.entries(totals).map(([c, v]) => money(v, c)).join(" + "))} less credit note${
              d.credit.list.length === 1 ? "" : "s"
            }${cn.names ? " " + esc(cn.names) : ""} ${esc(cn.off)} — <b>${cn.covered ? "nothing to transfer, the credit note covers it" : "transfer " + esc(cn.net)}</b></div>`
          : "";
        const rows = d.items
          .map(
            (it, i) => `<tr>
              <td>${i + 1}</td>
              <td>${esc(TYPES[it.type].label)}</td>
              <td>${esc(TYPES[it.type].title(it.r))}</td>
              <td>${esc(who)}</td>
              <td class="r">${
                TYPES[it.type].amount(it.r) != null
                  ? esc(money(remainingOf(it.type, it.r), TYPES[it.type].currency(it.r))) +
                    (isPartiallyPaid(it.r)
                      ? `<div class="part">part-paid — ${esc(money(paidSoFar(it.r), TYPES[it.type].currency(it.r)))} of ${esc(
                          money(TYPES[it.type].amount(it.r), TYPES[it.type].currency(it.r))
                        )} already sent</div>`
                      : "")
                  : "—"
              }</td>
            </tr>`
          )
          .join("");

        sections += `
          <div class="pay">
            <div class="payhead">
              <div>
                <div class="n">${n}. ${esc(d.label || who)}</div>
                <div class="acct">${
                  d.acct
                    ? `${esc(d.bank || "Bank")} — <b>${esc(d.acct)}</b>${d.holder ? " (" + esc(d.holder) + ")" : ""}`
                    : '<span style="color:#b42318">no account on file</span>'
                }</div>
                <div class="acct">for ${esc(who)}</div>
              </div>
              <div class="amt">${esc(totalStr)}</div>
            </div>
            <table>
              <thead><tr><th>#</th><th>Type</th><th>Description</th><th>Requested by</th><th class="r">Amount</th></tr></thead>
              <tbody>${rows}</tbody>
            </table>
            ${creditHtml}
          </div>`;
      });
    });

    const grandStr = Object.entries(grand).map(([c, v]) => money(v, c)).join("  +  ");

    const doc = `<!doctype html><html><head><meta charset="utf-8"><title>Pending payments — ${esc(today)}</title>
      <style>
        :root { color-scheme: light; }
        * { box-sizing: border-box; }
        html, body { background:#fff; }
        body { font-family:-apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif; color:#14211b; margin:32px; }
        .head { display:flex; justify-content:space-between; align-items:flex-start; border-bottom:3px solid #157347; padding-bottom:14px; margin-bottom:8px; }
        .company { font-size:22px; font-weight:800; color:#0f5132; }
        .doc-title { font-size:13px; letter-spacing:.08em; text-transform:uppercase; color:#5f6f68; margin-top:2px; }
        .meta { text-align:right; font-size:12px; color:#5f6f68; }
        .summary { font-size:13px; color:#35443c; margin:12px 0 18px; }
        .pay { border:1px solid #e2e8e4; border-radius:8px; margin-bottom:14px; page-break-inside:avoid; }
        .payhead { display:flex; justify-content:space-between; align-items:center; gap:16px; background:#f4f7f5; padding:10px 12px; border-bottom:1px solid #e2e8e4; }
        .payhead .n { font-weight:700; font-size:14px; }
        .payhead .acct { font-size:12px; color:#5f6f68; margin-top:2px; }
        .payhead .amt { font-weight:800; color:#0f5132; white-space:nowrap; font-variant-numeric:tabular-nums; }
        table { width:100%; border-collapse:collapse; font-size:12.5px; }
        th, td { text-align:left; padding:7px 10px; border-bottom:1px solid #eef2ef; }
        th { font-size:10px; text-transform:uppercase; letter-spacing:.04em; color:#5f6f68; }
        td.r, th.r { text-align:right; font-variant-numeric:tabular-nums; white-space:nowrap; }
        td .part { font-size:10px; color:#8a5a12; white-space:normal; margin-top:2px; }
        tbody tr:last-child td { border-bottom:0; }
        .credit { padding:8px 12px; font-size:12px; background:#fdf3e0; color:#6b4a0f; border-top:1px solid #eef2ef; border-radius:0 0 8px 8px; }
        .grand { display:flex; justify-content:space-between; align-items:baseline; border-top:3px solid #157347; margin-top:18px; padding-top:12px; font-size:16px; }
        .grand .v { font-size:20px; font-weight:800; color:#0f5132; font-variant-numeric:tabular-nums; }
        .note { margin-top:18px; font-size:12.5px; color:#35443c; }
        .sign { display:flex; gap:60px; margin-top:44px; font-size:12px; color:#5f6f68; }
        .sign .box { flex:1; }
        .sign .line { border-top:1px solid #9aa8a1; margin-top:44px; padding-top:6px; }
        .toolbar { margin-bottom:18px; }
        .btn { font:inherit; font-weight:600; background:#157347; color:#fff; border:0; border-radius:8px; padding:9px 16px; cursor:pointer; }
        @media print { .toolbar { display:none; } body { margin:0; } }
      </style></head><body>
      <div class="toolbar"><button class="btn" onclick="window.print()">🖨️ Print / Save as PDF</button></div>
      <div class="head">
        <div><div class="company">${esc(company)}</div><div class="doc-title">Pending Payments — Disbursement Instruction</div></div>
        <div class="meta">Date: ${esc(today)}<br>${n} transfer${n === 1 ? "" : "s"}</div>
      </div>
      <div class="summary">Each numbered block below is <b>one bank transfer</b> to the account shown. Please process them all and confirm once completed.</div>
      ${sections}
      <div class="grand"><span>Grand total across ${n} transfer${n === 1 ? "" : "s"}</span><span class="v">${esc(grandStr)}</span></div>
      <div class="note">Foreign-currency amounts are shown in the invoice currency — transfer that amount, not a rupiah conversion.</div>
      <div class="sign">
        <div class="box"><div class="line">Prepared by${preparedBy ? " — " + esc(preparedBy) : ""}</div></div>
        <div class="box"><div class="line">Transferred by</div></div>
      </div>
      <script>window.addEventListener('load',function(){setTimeout(function(){window.print();},250);});<\/script>
      </body></html>`;

    const w = window.open("", "_blank");
    if (!w) { toast("Allow pop-ups for this site to print", "error"); return; }
    w.document.open(); w.document.write(doc); w.document.close();
  }

  // Build a printable "Payment Disbursement Instruction" for one employee and
  // open the browser print dialog (where the user can "Save as PDF").
  function printDisbursement(p, groupItems, credits = []) {
    const name = p.full_name || p.email || "Unknown user";
    const today = new Date().toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric" });

    const totals = {};
    groupItems.forEach((it) => {
      const cur = TYPES[it.type].currency(it.r) || "IDR";
      totals[cur] = (totals[cur] || 0) + remainingOf(it.type, it.r);
    });
    // supplier credit notes come off what is transferred
    const plan = creditPlan(groupItems, credits);
    const cn = creditNetText(totals, plan);
    const grossStr = Object.entries(totals).map(([c, v]) => money(v, c)).join("  +  ");
    const totalStr = cn ? cn.net : grossStr;
    const creditHtml = cn
      ? `<div style="margin-top:12px;padding:8px 12px;font-size:12.5px;background:#fdf3e0;color:#6b4a0f;border-radius:8px;text-align:right">Items ${esc(grossStr)} less credit note${plan.list.length === 1 ? "" : "s"}: ${plan.list
          .map((x) => `${esc(creditName(x.note))} (${esc(x.note.payee_name)}) ${esc(money(x.use, x.note.currency))}`)
          .join(", ")}</div>`
      : "";

    const rekText = p.bank_account_number
      ? `${p.bank_name || "Bank"} — ${p.bank_account_number}${p.bank_account_name ? " (" + p.bank_account_name + ")" : ""}`
      : "No rekening on file";

    const rowsHtml = groupItems
      .map((it, i) => {
        const { type, r } = it;
        // what is still owed — a part-paid invoice must not print its full value
        const amt = TYPES[type].amount(r) != null ? remainingOf(type, r) : null;
        let payTo;
        if (type === "payment") {
          payTo = r.bank_account_number
            ? `${r.bank_name || ""} ${r.bank_account_number}${r.bank_account_name ? " (" + r.bank_account_name + ")" : ""}`.trim()
            : "Payee: " + (r.payee_name || "—");
        } else {
          payTo = p.bank_account_number ? `${p.bank_name || ""} ${p.bank_account_number}`.trim() : "(no rekening on file)";
        }
        return `<tr>
            <td>${i + 1}</td>
            <td>${esc(TYPES[type].label)}</td>
            <td>${esc(TYPES[type].title(r))}</td>
            <td>${esc(fmtDate(r.reviewed_at))}</td>
            <td class="r">${amt != null ? esc(money(amt, TYPES[type].currency(r))) : "—"}${
              isPartiallyPaid(r)
                ? `<div class="part">part-paid — ${esc(money(paidSoFar(r), TYPES[type].currency(r)))} of ${esc(money(TYPES[type].amount(r), TYPES[type].currency(r)))} already sent</div>`
                : ""
            }</td>
            <td>${esc(payTo)}</td>
          </tr>`;
      })
      .join("");

    const company = (cfg.COMPANY_NAME || "Company");
    const preparedBy = state.profile.full_name || state.profile.email || "";

    const doc = `<!doctype html><html><head><meta charset="utf-8"><title>Disbursement — ${esc(name)}</title>
      <style>
        :root { color-scheme: light; }
        * { box-sizing: border-box; }
        html, body { background: #ffffff; }
        body { font-family: -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif; color: #14211b; margin: 32px; }
        .head { display:flex; justify-content:space-between; align-items:flex-start; border-bottom:3px solid #157347; padding-bottom:14px; margin-bottom:20px; }
        .company { font-size:22px; font-weight:800; color:#0f5132; }
        .doc-title { font-size:13px; letter-spacing:.08em; text-transform:uppercase; color:#5f6f68; margin-top:2px; }
        .meta { text-align:right; font-size:12px; color:#5f6f68; }
        .who { background:#e8f5ee; border-radius:10px; padding:14px 16px; margin-bottom:18px; }
        .who .n { font-size:17px; font-weight:700; }
        .who .r { font-size:14px; margin-top:4px; }
        .who .r b { font-variant-numeric: tabular-nums; }
        table { width:100%; border-collapse:collapse; font-size:13px; margin-top:6px; }
        th, td { text-align:left; padding:9px 10px; border-bottom:1px solid #e2e8e4; vertical-align:top; }
        th { background:#f4f7f5; font-size:11px; text-transform:uppercase; letter-spacing:.04em; color:#5f6f68; }
        td.r, th.r { text-align:right; font-variant-numeric: tabular-nums; white-space:nowrap; }
        td .part { font-size:10px; color:#8a5a12; white-space:normal; margin-top:2px; }
        .total { display:flex; justify-content:flex-end; gap:24px; align-items:baseline; margin-top:16px; font-size:16px; }
        .total .val { font-size:20px; font-weight:800; color:#0f5132; font-variant-numeric: tabular-nums; }
        .note { margin-top:22px; font-size:12.5px; color:#35443c; }
        .sign { display:flex; gap:60px; margin-top:48px; font-size:12px; color:#5f6f68; }
        .sign .box { flex:1; }
        .sign .line { border-top:1px solid #9aa8a1; margin-top:44px; padding-top:6px; }
        .toolbar { margin-bottom:18px; }
        .btn { font:inherit; font-weight:600; background:#157347; color:#fff; border:0; border-radius:8px; padding:9px 16px; cursor:pointer; }
        @media print { .toolbar { display:none; } body { margin:0; } }
      </style></head><body>
      <div class="toolbar"><button class="btn" onclick="window.print()">🖨️ Print / Save as PDF</button></div>
      <div class="head">
        <div><div class="company">${esc(company)}</div><div class="doc-title">Payment Disbursement Instruction</div></div>
        <div class="meta">Date: ${esc(today)}<br>Ref: DISB-${new Date().getFullYear()}-${esc(
      (name || "XX").slice(0, 3).toUpperCase()
    )}</div>
      </div>
      <div class="who">
        <div class="n">${esc(name)}</div>
        <div class="r">Employee bank account (rekening): <b>${esc(rekText)}</b></div>
      </div>
      <table>
        <thead><tr><th>#</th><th>Type</th><th>Description</th><th>Approved</th><th class="r">Amount</th><th>Pay to account</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
      ${creditHtml}
      <div class="total"><span>Total to transfer</span><span class="val">${esc(totalStr)}</span></div>
      <div class="note">Please process the transfer(s) listed above to the indicated account(s) and confirm once completed.</div>
      <div class="sign">
        <div class="box"><div class="line">Prepared by${preparedBy ? " — " + esc(preparedBy) : ""}</div></div>
        <div class="box"><div class="line">Transferred by</div></div>
      </div>
      <script>window.addEventListener('load',function(){setTimeout(function(){window.print();},250);});<\/script>
      </body></html>`;

    const w = window.open("", "_blank");
    if (!w) { toast("Allow pop-ups for this site to print", "error"); return; }
    w.document.open();
    w.document.write(doc);
    w.document.close();
  }

  // --------------------------------------------------------------------------
  //  Admin Approvals: one printable sheet per section — a payment batch (the
  //  transfer and everything it settled) or the items approved but not yet
  //  paid. Same paper as the disbursement sheets so the team reads them alike.
  // --------------------------------------------------------------------------
  function printApprovalSection(mod, sec, nameMap) {
    const { rows, batch } = sec;
    const T = TYPES[mod];
    const company = cfg.COMPANY_NAME || "Company";
    const today = new Date().toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric" });
    const preparedBy = state.profile.full_name || state.profile.email || "";
    const isPaid = !!batch || rows.every((r) => r.paid_at);
    const docTitle = isPaid ? "Payment record" : "Approved — awaiting payment";
    const dateOf = (r) =>
      mod === "trip" ? r.trip_date || r.created_at : mod === "petty" ? r.claim_date || r.created_at : r.transaction_date || r.created_at;

    // per row: what is owed on an unpaid item, what the invoice was on a paid one
    const amountCell = (r) => {
      const cur = T.currency(r) || "IDR";
      if (!isPaid) {
        const owed = remainingOf(mod, r);
        return esc(money(owed, cur)) + (isPartiallyPaid(r)
          ? `<div class="part">part-paid — ${esc(money(paidSoFar(r), cur))} of ${esc(money(T.amount(r), cur))} already sent</div>` : "");
      }
      if (r.idr_actual) return `${esc(money(r.idr_actual, "IDR"))}<div class="part">${esc(money(T.amount(r), cur))}</div>`;
      return T.amount(r) != null ? esc(money(T.amount(r), cur)) : "—";
    };

    const cols =
      mod === "payment"
        ? ["Requester", "Description", "Payee", "Pay to account", "Date", "Amount"]
        : mod === "trip"
        ? ["Requester", "Purpose", "Vehicle", "Km", "Trip date", "Amount"]
        : ["Requester", "Title", "Claim date", "Amount"];
    const cells = (r) => {
      const who = esc(nameMap[r.requester_id] || "—");
      if (mod === "payment") {
        const acct = r.bank_account_number
          ? `${r.bank_name || ""} ${r.bank_account_number}${r.bank_account_name ? " (" + r.bank_account_name + ")" : ""}`.trim()
          : "—";
        return [who, esc(r.title || "—"), esc(r.payee_name || "—"), esc(acct), esc(fmtDate(dateOf(r))), amountCell(r)];
      }
      if (mod === "trip") {
        return [who, esc(r.trip_purpose || "—"), esc(r.vehicle_option || "—"), r.total_km != null ? esc(r.total_km) : "—", esc(fmtDate(dateOf(r))), amountCell(r)];
      }
      return [who, esc(r.title || "Petty cash reimbursement"), esc(fmtDate(dateOf(r))), amountCell(r)];
    };
    const rowsHtml = rows
      .map((r, i) => `<tr><td>${i + 1}</td>${cells(r).map((c, j) => `<td class="${j === cols.length - 1 ? "r" : ""}">${c}</td>`).join("")}</tr>`)
      .join("");

    // totals: per currency of what the rows come to; a batch also states what
    // the bank actually sent, which is the figure that matters on a payment record
    const totals = {};
    rows.forEach((r) => {
      const cur = T.currency(r) || "IDR";
      const v = isPaid ? (r.idr_actual ? null : Number(T.amount(r) || 0)) : remainingOf(mod, r);
      if (r.idr_actual && isPaid) totals.IDR = (totals.IDR || 0) + Number(r.idr_actual);
      else totals[cur] = (totals[cur] || 0) + (v || 0);
    });
    const totalStr = Object.entries(totals).map(([c, v]) => money(v, c)).join("  +  ");
    const sentStr = batch && batch.amount != null
      ? money(batch.amount, batch.currency || "IDR") + (batch.fees ? ` + ${money(batch.fees, batch.currency || "IDR")} fees` : "")
      : null;

    const metaBox = batch
      ? `<div class="who">
           <div class="n">Transfer on ${esc(fmtDate(batch.paid_date || sec.day))}${batch.bank_ref ? ` · ref ${esc(batch.bank_ref)}` : ""}</div>
           <div class="r">Paid by ${esc(nameMap[sec.payer] || "—")}${sentStr ? ` · amount sent <b>${esc(sentStr)}</b>` : ""}${batch.note ? ` · ${esc(batch.note)}` : ""}</div>
         </div>`
      : `<div class="who">
           <div class="n">${rows.length} ${esc(T.label.toLowerCase())} item${rows.length === 1 ? "" : "s"} approved, not yet paid</div>
           <div class="r">Amounts shown are what is still owed.</div>
         </div>`;

    const doc = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(docTitle)} — ${esc(T.label)}</title>
      <style>
        :root { color-scheme: light; }
        * { box-sizing: border-box; }
        html, body { background: #ffffff; }
        body { font-family: -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif; color: #14211b; margin: 32px; }
        .head { display:flex; justify-content:space-between; align-items:flex-start; border-bottom:3px solid #157347; padding-bottom:14px; margin-bottom:20px; }
        .company { font-size:22px; font-weight:800; color:#0f5132; }
        .doc-title { font-size:13px; letter-spacing:.08em; text-transform:uppercase; color:#5f6f68; margin-top:2px; }
        .meta { text-align:right; font-size:12px; color:#5f6f68; }
        .who { background:#e8f5ee; border-radius:10px; padding:14px 16px; margin-bottom:18px; }
        .who .n { font-size:17px; font-weight:700; }
        .who .r { font-size:14px; margin-top:4px; }
        table { width:100%; border-collapse:collapse; font-size:13px; margin-top:6px; }
        th, td { text-align:left; padding:9px 10px; border-bottom:1px solid #e2e8e4; vertical-align:top; }
        th { background:#f4f7f5; font-size:11px; text-transform:uppercase; letter-spacing:.04em; color:#5f6f68; }
        td.r, th.r { text-align:right; font-variant-numeric: tabular-nums; white-space:nowrap; }
        td .part { font-size:10px; color:#8a5a12; white-space:normal; margin-top:2px; }
        .total { display:flex; justify-content:flex-end; gap:24px; align-items:baseline; margin-top:16px; font-size:16px; }
        .total .val { font-size:20px; font-weight:800; color:#0f5132; font-variant-numeric: tabular-nums; }
        .sign { display:flex; gap:60px; margin-top:48px; font-size:12px; color:#5f6f68; }
        .sign .box { flex:1; }
        .sign .line { border-top:1px solid #9aa8a1; margin-top:44px; padding-top:6px; }
        .toolbar { margin-bottom:18px; }
        .btn { font:inherit; font-weight:600; background:#157347; color:#fff; border:0; border-radius:8px; padding:9px 16px; cursor:pointer; }
        @media print { .toolbar { display:none; } body { margin:0; } }
      </style></head><body>
      <div class="toolbar"><button class="btn" onclick="window.print()">🖨️ Print / Save as PDF</button></div>
      <div class="head">
        <div><div class="company">${esc(company)}</div><div class="doc-title">${esc(docTitle)} · ${esc(T.label)}</div></div>
        <div class="meta">Printed: ${esc(today)}</div>
      </div>
      ${metaBox}
      <table>
        <thead><tr><th>#</th>${cols.map((c, j) => `<th class="${j === cols.length - 1 ? "r" : ""}">${esc(c)}</th>`).join("")}</tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
      <div class="total"><span>${isPaid ? "Items settled" : "Total still to pay"}</span><span class="val">${esc(totalStr)}</span></div>
      <div class="sign">
        <div class="box"><div class="line">Prepared by${preparedBy ? " — " + esc(preparedBy) : ""}</div></div>
        <div class="box"><div class="line">${isPaid ? "Checked by" : "Approved for transfer by"}</div></div>
      </div>
      <script>window.addEventListener('load',function(){setTimeout(function(){window.print();},250);});<\/script>
      </body></html>`;

    const w = window.open("", "_blank");
    if (!w) { toast("Allow pop-ups for this site to print", "error"); return; }
    w.document.open();
    w.document.write(doc);
    w.document.close();
  }

  // ==========================================================================
  //  VIEW: NO ACCESS — a newly registered account, nothing granted yet
  // ==========================================================================
  function renderNoAccess() {
    $("#view-root").innerHTML = `
      <div class="card panel empty" style="max-width:560px;margin:0 auto">
        <div class="big">👋</div>
        <h3>Welcome, ${esc((state.profile.full_name || state.profile.email || "").split(" ")[0])}</h3>
        <p class="sub">Your account is created, but an administrator hasn't given you access to any
        features yet. Please ask them to enable what you need — then reload this page.</p>
        <p class="sub">In the meantime you can fill in your bank details so reimbursements are ready to be paid.</p>
        <button class="btn btn-primary" data-nav="#settings">⚙️ Open My Settings</button>
      </div>`;
  }

  // ==========================================================================
  //  VIEW: USERS & ACCESS (admin) — who can use which feature
  // ==========================================================================
  async function renderUsers() {
    const root = $("#view-root");
    root.innerHTML = '<div class="loading">Loading users…</div>';

    const { data, error } = await sb
      .from("profiles")
      .select("id,full_name,email,role,permissions")
      .order("full_name");
    if (error) { root.innerHTML = errorBox(error.message); return; }

    const rows = (data || [])
      .map((u) => {
        const perms = permsOf(u);
        const custom = Array.isArray(u.permissions);
        const isSelf = u.id === state.user.id;
        const cells = FEATURES.map(
          ([key]) =>
            `<td style="text-align:center"><input type="checkbox" class="perm" data-uid="${u.id}" data-feat="${key}" ${
              perms.includes(key) ? "checked" : ""
            } ${isSelf ? "disabled title='You cannot change your own access'" : ""} style="width:18px;height:18px;accent-color:var(--green-600)" /></td>`
        ).join("");
        return `<tr data-uid="${u.id}">
          <td>
            <div style="font-weight:600">${esc(u.full_name || "—")}${
              u.id === state.user.id ? ' <span class="type-tag">you</span>' : ""
            }</div>
            <div class="paytiny">${esc(u.email || "")}</div>
          </td>
          <td>
            <select class="role-sel" data-uid="${u.id}" ${u.id === state.user.id ? "disabled title='You cannot change your own role'" : ""}>
              <option value="employee" ${u.role !== "admin" ? "selected" : ""}>employee</option>
              <option value="admin" ${u.role === "admin" ? "selected" : ""}>admin</option>
            </select>
          </td>
          ${cells}
          <td class="paytiny" style="white-space:nowrap">
            <span data-state="${u.id}">${
              custom && perms.length === 0 ? '<b style="color:var(--red)">no access</b>' : custom ? "custom" : "role default"
            }</span>
            ${
              u.email
                ? `<button class="btn btn-ghost btn-sm send-reset" data-email="${esc(u.email)}" style="margin-left:6px" title="Email this person a link to choose a new password">🔑 Reset link</button>`
                : ""
            }
            ${
              isSelf
                ? ""
                : `<button class="btn btn-ghost btn-sm grant-default" data-uid="${u.id}" style="margin-left:6px">Employee set</button>
                   ${custom ? `<button class="btn btn-ghost btn-sm reset-default" data-uid="${u.id}">Role default</button>` : ""}`
            }
          </td>
        </tr>`;
      })
      .join("");

    root.innerHTML = `
      <div class="card panel" style="margin-bottom:14px">
        <h3 style="margin:0 0 4px">Feature access</h3>
        <p class="sub" style="margin:0">Tick what each person can open. Changes save immediately and are enforced by the
        database, not just the menus. A user left on <b>role default</b> gets the standard set for their role —
        employees get the four request features, admins get everything.</p>
      </div>
      <div class="card table-wrap"><table>
        <thead><tr>
          <th>User</th><th>Role</th>
          ${FEATURES.map(([, label]) => `<th style="text-align:center;font-size:10px">${label.replace(" ", "<br>")}</th>`).join("")}
          <th>Access</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
      <p id="users-msg" class="msg"></p>`;

    const msg = $("#users-msg");

    const savePerms = async (uid) => {
      const list = $$(`.perm[data-uid="${uid}"]`).filter((c) => c.checked).map((c) => c.dataset.feat);
      const { error: e } = await sb.from("profiles").update({ permissions: list }).eq("id", uid);
      if (e) { msg.textContent = e.message; msg.className = "msg error"; return; }
      const tag = $(`[data-state="${uid}"]`);
      if (tag) tag.textContent = "custom";
      msg.textContent = "Saved ✔";
      msg.className = "msg ok";
      if (uid === state.user.id) { await loadProfile(); showApp(); location.hash = "#users"; }
    };

    $$(".perm", root).forEach((c) => c.addEventListener("change", () => savePerms(c.dataset.uid)));

    // someone who forgot their password (or which email they used) asks an
    // admin: find them here and send the link to the address on file
    $$(".send-reset", root).forEach((b) =>
      b.addEventListener("click", async () => {
        const email = b.dataset.email;
        if (!confirm(`Send a password reset link to ${email}?`)) return;
        b.disabled = true;
        const problem = await sendResetLink(email);
        b.disabled = false;
        if (problem) { msg.textContent = problem; msg.className = "msg error"; return; }
        msg.textContent = `Reset link sent to ${email} ✔`;
        msg.className = "msg ok";
      })
    );

    // back to "everything their role allows"
    $$(".reset-default", root).forEach((b) =>
      b.addEventListener("click", async () => {
        const { error: e } = await sb.from("profiles").update({ permissions: null }).eq("id", b.dataset.uid);
        if (e) { msg.textContent = friendlyError(e); msg.className = "msg error"; return; }
        toast("Reset to role default ✔");
        renderUsers();
      })
    );

    // one click to give a new person the standard employee features
    $$(".grant-default", root).forEach((b) =>
      b.addEventListener("click", async () => {
        $$(`.perm[data-uid="${b.dataset.uid}"]`).forEach((c) => {
          c.checked = EMPLOYEE_DEFAULT.includes(c.dataset.feat);
        });
        await savePerms(b.dataset.uid);
      })
    );

    $$(".role-sel", root).forEach((s) =>
      s.addEventListener("change", async () => {
        const { error: e } = await sb.from("profiles").update({ role: s.value }).eq("id", s.dataset.uid);
        if (e) { msg.textContent = e.message; msg.className = "msg error"; return; }
        msg.textContent = `Role set to ${s.value} ✔`;
        msg.className = "msg ok";
      })
    );
  }

  // ==========================================================================
  //  VIEW: MY SETTINGS — bank account (rekening) + name
  // ==========================================================================
  function renderSettings() {
    const root = $("#view-root");
    const p = state.profile;
    root.innerHTML = `
      <form id="settings-form" class="card panel" style="max-width:640px">
        <h3>My Settings</h3>
        <p class="sub">Your bank account is where your trip &amp; petty-cash reimbursements are paid.</p>
        <div class="form-grid">
          <label class="full">Full name
            <input name="full_name" value="${esc(p.full_name || "")}" />
          </label>
          <label>Bank name
            <input name="bank_name" value="${esc(p.bank_name || "")}" placeholder="e.g. BCA" />
          </label>
          <label>Account number (rekening)
            <input name="bank_account_number" value="${esc(p.bank_account_number || "")}" placeholder="Your account number" />
          </label>
          <label class="full">Account holder name
            <input name="bank_account_name" value="${esc(p.bank_account_name || "")}" placeholder="Name on the account" />
          </label>
        </div>
        <div class="detail-row" style="border:0"><span class="k">Email</span><span class="v">${esc(p.email || "")}</span></div>
        <div class="detail-row" style="border:0"><span class="k">Role</span><span class="v" style="text-transform:capitalize">${esc(
          p.role || "employee"
        )}</span></div>
        <div class="modal-actions">
          <button type="submit" class="btn btn-primary">Save settings</button>
        </div>
        <p id="settings-msg" class="msg"></p>
      </form>`;

    $("#settings-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const form = e.target;
      const btn = form.querySelector("button[type=submit]");
      const msg = $("#settings-msg");
      btn.disabled = true;
      msg.className = "msg";
      msg.textContent = "Saving…";

      const patch = {
        full_name: form.full_name.value.trim(),
        bank_name: form.bank_name.value.trim() || null,
        bank_account_number: form.bank_account_number.value.trim() || null,
        bank_account_name: form.bank_account_name.value.trim() || null,
      };
      const { error } = await sb.from("profiles").update(patch).eq("id", state.user.id);
      btn.disabled = false;
      if (error) { msg.textContent = error.message; msg.className = "msg error"; return; }

      Object.assign(state.profile, patch);
      $("#user-name").textContent = state.profile.full_name || state.profile.email;
      $("#user-avatar").textContent = (state.profile.full_name || state.profile.email || "?").trim().charAt(0);
      msg.textContent = "Saved ✔";
      msg.className = "msg ok";
      toast("Settings saved ✔");
    });
  }

  function errorBox(text) {
    return `<div class="card panel"><p class="msg error">⚠️ ${esc(text)}</p></div>`;
  }

  // ==========================================================================
  //  Live access: pick up permission changes without the user reloading
  // ==========================================================================
  let accessSignature = null;
  async function refreshAccess() {
    if (!state.user || state.recovering) return;
    const { data, error } = await sb
      .from("profiles")
      .select("id,full_name,email,role,permissions,bank_name,bank_account_number,bank_account_name")
      .eq("id", state.user.id)
      .maybeSingle();
    if (error || !data) return;

    const sig = data.role + "|" + (Array.isArray(data.permissions) ? data.permissions.slice().sort().join(",") : "*");
    if (accessSignature === null) { accessSignature = sig; state.profile = data; return; }
    if (sig === accessSignature) return;

    // access actually changed — rebuild the menus around them
    const before = permsOf(state.profile).length;
    accessSignature = sig;
    state.profile = data;
    const after = permsOf(state.profile).length;
    showApp();
    toast(after > before ? "Your access was updated ✔" : "Your access was changed by an administrator");
  }

  function watchAccess() {
    setInterval(refreshAccess, 60000);              // steady background check
    window.addEventListener("focus", refreshAccess); // and the moment they return to the tab
    document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshAccess(); });
  }

  // ---- Boot ----------------------------------------------------------------
  (async function boot() {
    const { data } = await sb.auth.getSession();
    await handleSession(data.session);
    // an expired or reused link comes back with an error instead of tokens
    if (authLinkError && !data.session) {
      history.replaceState(null, "", location.pathname);
      showAuthPanel("forgot");
      setAuthMsg("That reset link has expired or was already used — request a new one below.", "error");
    }
    watchAccess();
  })();
})();
