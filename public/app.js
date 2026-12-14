// =====================================================
//  TAP COIN - app.js  (login + game, all in one file)
// =====================================================

const $ = (id) => document.getElementById(id);
const fmt = (n) => Number(n).toLocaleString("en-US");

const QUESTIONS = [
    "What is the name of your first school?",
    "What is your mother's first name?",
    "What was the name of your first pet?",
    "In which city were you born?",
    "What is your favorite food?"
];

// ---------- game data ----------
let token = localStorage.getItem("token");
let S = null;               // game state sent by the server
let balance = 0;            // what we show (server balance + taps not yet sent)
let energy = 0;
let tapTimes = [];
let pendingTaps = 0;        // taps not yet sent to the server
let pendingEarned = 0;
let syncing = false;
const WINDOW_MS = 2000;

// ---------- small helpers ----------
function toast(text, bad) {
    const t = $("toast");
    t.textContent = text;
    t.className = "toast show" + (bad ? " bad" : "");
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { t.className = "toast"; }, 2400);
}

function authMsg(text, bad) {
    const el = $("authMsg");
    el.textContent = text;
    el.style.color = bad ? "#ff6b6b" : "#7CFC9A";
}

// Talk to the server. Throws an Error with a readable message.
async function api(path, method = "GET", body) {
    const headers = {};
    if (body) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = "Bearer " + token;

    let res;
    try {
        res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    } catch (e) {
        throw new Error("Cannot reach the server");
    }
    let data = {};
    try { data = await res.json(); } catch (e) { /* no json */ }

    if (res.status === 401 && token && !path.startsWith("/api/login")) {
        logoutLocal();
        throw new Error("Please log in again");
    }
    if (!res.ok) throw new Error(data.error || "Something went wrong");
    return data;
}

// Disable a button while its action is running
async function busy(btn, action) {
    btn.disabled = true;
    try { await action(); } finally { btn.disabled = false; }
}

// ---------- fill the question lists ----------
["regQuestion", "recQuestion"].forEach((id) => {
    QUESTIONS.forEach((q) => {
        const opt = document.createElement("option");
        opt.value = q;
        opt.textContent = q;
        $(id).appendChild(opt);
    });
});

// show / hide password
document.querySelectorAll(".eye").forEach((btn) => {
    btn.addEventListener("click", () => {
        const input = $(btn.dataset.target);
        input.type = input.type === "password" ? "text" : "password";
    });
});

// =====================================================
//  AUTH SCREENS
// =====================================================
function showPanel(name) {
    ["Login", "Register", "Forgot"].forEach((p) => $("panel" + p).classList.add("hidden"));
    $("panel" + name).classList.remove("hidden");
    authMsg("", false);
}

$("goRegister").addEventListener("click", (e) => { e.preventDefault(); showPanel("Register"); });
$("goForgot").addEventListener("click", (e) => {
    e.preventDefault();
    showPanel("Forgot");
    $("forgotStep1").classList.remove("hidden");
    $("forgotStep2").classList.add("hidden");
    $("forgotUser").value = $("loginUser").value;
});
document.querySelectorAll(".backLogin").forEach((a) => {
    a.addEventListener("click", (e) => { e.preventDefault(); showPanel("Login"); });
});

$("loginBtn").addEventListener("click", () => busy($("loginBtn"), async () => {
    try {
        const data = await api("/api/login", "POST", {
            username: $("loginUser").value.trim(),
            password: $("loginPass").value
        });
        token = data.token;
        localStorage.setItem("token", token);
        $("loginPass").value = "";
        enterApp(data.state);
    } catch (e) {
        authMsg(e.message, true);
    }
}));

$("registerBtn").addEventListener("click", () => busy($("registerBtn"), async () => {
    try {
        const username = $("regUser").value.trim();
        await api("/api/register", "POST", {
            username,
            password: $("regPass").value,
            question: $("regQuestion").value,
            answer: $("regAnswer").value
        });
        $("regPass").value = "";
        $("regAnswer").value = "";
        $("loginUser").value = username;
        showPanel("Login");
        authMsg("Account created! Please log in.", false);
    } catch (e) {
        authMsg(e.message, true);
    }
}));

$("forgotFindBtn").addEventListener("click", () => busy($("forgotFindBtn"), async () => {
    try {
        const data = await api("/api/forgot/question", "POST", { username: $("forgotUser").value.trim() });
        $("forgotQuestion").textContent = data.question;
        $("forgotStep1").classList.add("hidden");
        $("forgotStep2").classList.remove("hidden");
        authMsg("", false);
    } catch (e) {
        authMsg(e.message, true);
    }
}));

$("forgotResetBtn").addEventListener("click", () => busy($("forgotResetBtn"), async () => {
    try {
        const username = $("forgotUser").value.trim();
        await api("/api/forgot/reset", "POST", {
            username,
            answer: $("forgotAnswer").value,
            newPassword: $("forgotNew").value
        });
        $("forgotAnswer").value = "";
        $("forgotNew").value = "";
        $("loginUser").value = username;
        showPanel("Login");
        authMsg("Password changed! You can log in now.", false);
    } catch (e) {
        authMsg(e.message, true);
    }
}));

// =====================================================
//  ENTER / LEAVE THE GAME
// =====================================================
function enterApp(state) {
    $("authScreen").classList.add("hidden");
    $("app").classList.remove("hidden");
    pendingTaps = 0;
    pendingEarned = 0;
    tapTimes = [];
    applyState(state);
    switchTab("tap");
}

function logoutLocal() {
    token = null;
    S = null;
    localStorage.removeItem("token");
    $("app").classList.add("hidden");
    $("authScreen").classList.remove("hidden");
    showPanel("Login");
}

$("logoutBtn").addEventListener("click", async () => {
    await flush();
    logoutLocal();
});

// =====================================================
//  STATE + SCREENS
// =====================================================
function applyState(st) {
    S = st;
    balance = st.balance + pendingEarned;
    energy = Math.max(0, st.energy - pendingTaps);
    renderStatic();
    renderLive();
}

// Parts that change only when the server sends new data
function renderStatic() {
    if (!S) return;
    $("userLabel").textContent = S.username;
    $("avatar").textContent = S.username.charAt(0).toUpperCase();
    $("perHour").textContent = "+" + fmt(S.passivePerHour) + " / hour";
    renderBoost();
    renderRewards();
    renderProfile();
}

// Parts that change all the time (every tap / every 200 ms)
function getMultiplier(tapsPerSecond) {
    if (tapsPerSecond >= 8) return 5;
    if (tapsPerSecond >= 5) return 3;
    if (tapsPerSecond >= 3) return 2;
    return 1;
}

function getTapsPerSecond() {
    const now = Date.now();
    tapTimes = tapTimes.filter((t) => now - t < WINDOW_MS);
    return tapTimes.length / (WINDOW_MS / 1000);
}

function renderLive() {
    if (!S) return;
    const tps = getTapsPerSecond();
    const mult = getMultiplier(tps);

    $("balance").textContent = fmt(balance);
    $("chipBalance").textContent = fmt(balance);

    const badge = $("multiplier");
    badge.textContent = "x" + mult;
    badge.className = "comboBadge" + (mult >= 5 ? " fire" : mult >= 2 ? " hot" : "");
    $("speed").textContent = tps.toFixed(1) + " taps/sec";
    $("comboBar").style.width = Math.min((tps / 10) * 100, 100) + "%";

    $("energyText").textContent = Math.floor(energy) + " / " + S.maxEnergy;
    $("energyBar").style.width = Math.min((energy / S.maxEnergy) * 100, 100) + "%";
}

// ---------- BOOST ----------
function renderBoost() {
    const list = $("boostList");
    const items = [
        { key: "tap", icon: "👆", name: "Multitap", desc: "+1 coin on every tap. Now: " + S.tapPower + " per tap", lvl: S.tapLevel, cost: S.costs.tap },
        { key: "energy", icon: "🔋", name: "Energy limit", desc: "+250 maximum energy. Now: " + S.maxEnergy, lvl: S.energyLevel, cost: S.costs.energy },
        { key: "miner", icon: "⛏️", name: "Auto miner", desc: "+120 coins per hour, even when you are away (up to 3 hours). Now: " + S.passivePerHour + "/hour", lvl: S.minerLevel, cost: S.costs.miner }
    ];

    list.innerHTML = "";
    items.forEach((it) => {
        const card = document.createElement("div");
        card.className = "card upgrade";

        const icon = document.createElement("div");
        icon.className = "cardIcon";
        icon.textContent = it.icon;

        const info = document.createElement("div");
        info.className = "info";
        info.innerHTML = '<div class="cardTitle"></div><div class="cardSub"></div><div class="lvl"></div>';
        info.children[0].textContent = it.name;
        info.children[1].textContent = it.desc;
        info.children[2].textContent = "Level " + it.lvl + " / " + S.maxLevel;

        const btn = document.createElement("button");
        btn.className = "buyBtn";
        if (it.cost === null) {
            btn.textContent = "MAX";
            btn.classList.add("max");
            btn.disabled = true;
        } else {
            btn.textContent = "🪙 " + fmt(it.cost);
            btn.disabled = balance < it.cost;
            btn.addEventListener("click", () => busy(btn, async () => {
                try {
                    await flush();
                    applyState(await api("/api/upgrade", "POST", { type: it.key }));
                    toast(it.name + " upgraded!");
                } catch (e) { toast(e.message, true); }
            }));
        }

        card.append(icon, info, btn);
        list.appendChild(card);
    });
}

// ---------- REWARDS ----------
function renderRewards() {
    const dots = $("dailyDots");
    dots.innerHTML = "";
    for (let i = 1; i <= 7; i++) {
        const d = document.createElement("div");
        d.className = "dot" + (i <= Math.min(S.streak, 7) ? " on" : "");
        d.textContent = i;
        dots.appendChild(d);
    }
    $("dailySub").textContent = S.dailyAvailable
        ? "Today's reward: " + fmt(S.dailyReward) + " coins. Come every day for bigger rewards!"
        : "Claimed today. Come back tomorrow! Streak: " + S.streak + " day(s)";
    $("dailyBtn").disabled = !S.dailyAvailable;
    $("dailyBtn").textContent = S.dailyAvailable ? "Claim " + fmt(S.dailyReward) + " coins" : "Come back tomorrow";

    $("vaultAmount").textContent = "🪙 " + fmt(S.vault);
    $("vaultInterest").textContent = "+" + fmt(S.vaultPending);
    $("vaultWithdraw").disabled = S.vault <= 0;
}

$("dailyBtn").addEventListener("click", () => busy($("dailyBtn"), async () => {
    try {
        await flush();
        const data = await api("/api/daily", "POST", {});
        applyState(data.state);
        toast("+" + fmt(data.reward) + " coins! 🎁");
    } catch (e) { toast(e.message, true); }
}));

$("vaultMax").addEventListener("click", () => { $("vaultInput").value = Math.floor(balance); });

$("vaultDeposit").addEventListener("click", () => busy($("vaultDeposit"), async () => {
    try {
        await flush();
        applyState(await api("/api/vault/deposit", "POST", { amount: Number($("vaultInput").value) }));
        $("vaultInput").value = "";
        toast("Deposited into your vault 🏦");
    } catch (e) { toast(e.message, true); }
}));

$("vaultWithdraw").addEventListener("click", () => busy($("vaultWithdraw"), async () => {
    try {
        await flush();
        const data = await api("/api/vault/withdraw", "POST", {});
        applyState(data.state);
        toast("Withdrew " + fmt(data.withdrawn) + " coins (interest +" + fmt(data.interest) + ")");
    } catch (e) { toast(e.message, true); }
}));

// ---------- RANKING ----------
async function loadRank() {
    try {
        const data = await api("/api/leaderboard");
        $("myRank").textContent = "Your rank: #" + data.me.rank + "  •  " + fmt(data.me.score) + " coins earned";

        const list = $("rankList");
        list.innerHTML = "";
        const medals = ["🥇", "🥈", "🥉"];
        data.top.forEach((p, i) => {
            const row = document.createElement("div");
            row.className = "rankRow" + (S && p.username === S.username ? " me" : "");
            const num = document.createElement("div");
            num.className = "rankNum";
            num.textContent = medals[i] || "#" + (i + 1);
            const name = document.createElement("div");
            name.className = "rankName";
            name.textContent = p.username;
            const score = document.createElement("div");
            score.className = "rankScore";
            score.textContent = fmt(p.score);
            row.append(num, name, score);
            list.appendChild(row);
        });
    } catch (e) { toast(e.message, true); }
}

// ---------- PROFILE ----------
function renderProfile() {
    const grid = $("levelGrid");
    grid.innerHTML = "";
    [["Multitap", S.tapLevel], ["Energy", S.energyLevel], ["Miner", S.minerLevel]].forEach(([label, lvl]) => {
        const box = document.createElement("div");
        box.className = "stat";
        const b = document.createElement("b");
        b.textContent = lvl;
        const s = document.createElement("span");
        s.textContent = label;
        box.append(b, s);
        grid.appendChild(box);
    });
    $("recoveryStatus").textContent = S.hasRecovery
        ? "✅ Set. You can reset your password if you forget it. You can change it here."
        : "⚠️ Not set yet. Set one now, so you can reset your password if you forget it.";
}

$("recSave").addEventListener("click", () => busy($("recSave"), async () => {
    try {
        const data = await api("/api/recovery", "POST", {
            password: $("recPass").value,
            question: $("recQuestion").value,
            answer: $("recAnswer").value
        });
        $("recPass").value = "";
        $("recAnswer").value = "";
        applyState(data.state);
        toast("Recovery question saved ✅");
    } catch (e) { toast(e.message, true); }
}));

// =====================================================
//  TABS
// =====================================================
function switchTab(name) {
    document.querySelectorAll(".view").forEach((v) => v.classList.add("hidden"));
    $("view-" + name).classList.remove("hidden");
    document.querySelectorAll(".navBtn").forEach((b) => {
        b.classList.toggle("active", b.dataset.tab === name);
    });
    if (name === "rank") flush().then(loadRank);
    if (name === "boost" || name === "rewards" || name === "profile") refreshState();
}

document.querySelectorAll(".navBtn").forEach((b) => {
    b.addEventListener("click", () => switchTab(b.dataset.tab));
});

// =====================================================
//  TAPPING
// =====================================================
const coin = $("coin");

function showFloating(x, y, text) {
    const el = document.createElement("div");
    el.className = "floating";
    el.textContent = text;
    el.style.left = (x - 14) + "px";
    el.style.top = (y - 30) + "px";
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 800);
}

// the coin leans toward the place you tapped
function tilt(e) {
    const r = coin.getBoundingClientRect();
    const dx = (e.clientX - (r.left + r.width / 2)) / (r.width / 2);
    const dy = (e.clientY - (r.top + r.height / 2)) / (r.height / 2);
    coin.style.transform = "rotateX(" + (-dy * 18) + "deg) rotateY(" + (dx * 18) + "deg) scale(0.96)";
}
function untilt() { coin.style.transform = ""; }

coin.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    if (!S) return;

    if (energy < 1) {
        coin.classList.add("shake");
        setTimeout(() => coin.classList.remove("shake"), 300);
        toast("No energy. Wait a little or buy Energy limit in Boost.", true);
        return;
    }

    tapTimes.push(Date.now());
    const mult = getMultiplier(getTapsPerSecond());
    const points = S.tapPower * mult;

    balance += points;
    energy -= 1;
    pendingTaps += 1;
    pendingEarned += points;

    showFloating(e.clientX, e.clientY, "+" + points);
    tilt(e);
    if (navigator.vibrate) navigator.vibrate(8);
    renderLive();
});
["pointerup", "pointerleave", "pointercancel"].forEach((ev) => coin.addEventListener(ev, untilt));

// =====================================================
//  TALKING TO THE SERVER
// =====================================================

// Send new taps to the server
async function syncToServer() {
    if (!token || syncing || pendingTaps === 0) return;
    syncing = true;
    const taps = pendingTaps;
    const earned = pendingEarned;
    try {
        const st = await api("/api/sync", "POST", { taps, earned });
        pendingTaps -= taps;      // remove only what was sent
        pendingEarned -= earned;  // (new taps may have happened meanwhile)
        applyState(st);
    } catch (e) {
        // no connection: keep the pending taps and try again later
    } finally {
        syncing = false;
    }
}

// Make sure all taps are sent (used before buying something)
async function flush() {
    while (syncing) await new Promise((r) => setTimeout(r, 50));
    await syncToServer();
}

async function refreshState() {
    if (!token) return;
    try {
        await flush();
        applyState(await api("/api/me"));
    } catch (e) { /* ignore */ }
}

let tick = 0;
setInterval(() => {
    // energy refills a little every 200 ms
    if (S) energy = Math.min(S.maxEnergy, energy + S.regenPerSec * 0.2);
    renderLive();
}, 200);

setInterval(() => {
    tick++;
    if (pendingTaps > 0) syncToServer();
    else if (tick % 10 === 0) refreshState();   // every 30 s, so Auto miner income appears
}, 3000);

document.addEventListener("visibilitychange", () => {
    if (document.hidden) syncToServer();
});

// =====================================================
//  START: if a saved login is still valid, skip the login screen
// =====================================================
(async function start() {
    showPanel("Login");
    if (!token) return;
    try {
        enterApp(await api("/api/me"));
    } catch (e) {
        // not logged in: stay on the login screen
    }
})();