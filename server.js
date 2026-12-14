const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const Database = require("better-sqlite3");

const app = express();
const db = new Database("game.db");

// Secret key used to sign login tokens. Change this text to your own long random text.
const JWT_SECRET = process.env.JWT_SECRET || "change-this-to-a-long-random-text-12345";
const PORT = process.env.PORT || 3000;

// ---------- GAME SETTINGS (you can change these numbers) ----------
const REGEN_PER_SEC = 2;          // energy refilled every second
const MAX_LEVEL = 10;             // maximum level of each upgrade
const OFFLINE_CAP_HOURS = 3;      // Auto Miner works for up to 3 hours while you are away
const MINER_PER_LEVEL = 120;      // coins per hour for each Auto Miner level
const VAULT_RATE_PER_HOUR = 0.005; // vault interest: 0.5% per hour
const VAULT_CAP_HOURS = 24;       // interest is paid for up to 24 hours between visits
const VAULT_MIN = 100;            // smallest deposit

// ---------- DATABASE ----------
db.exec(`
    CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        balance INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
`);

// Add the new columns if they do not exist yet (keeps your old accounts working)
const haveColumns = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
const newColumns = {
    question: "TEXT",
    answer_hash: "TEXT",
    energy: "REAL NOT NULL DEFAULT 500",
    energy_at: "INTEGER",
    tap_level: "INTEGER NOT NULL DEFAULT 1",
    energy_level: "INTEGER NOT NULL DEFAULT 1",
    miner_level: "INTEGER NOT NULL DEFAULT 0",
    passive_at: "INTEGER",
    streak: "INTEGER NOT NULL DEFAULT 0",
    last_daily: "TEXT",
    vault: "INTEGER NOT NULL DEFAULT 0",
    vault_at: "INTEGER",
    total_earned: "INTEGER NOT NULL DEFAULT 0"
};
for (const [name, definition] of Object.entries(newColumns)) {
    if (!haveColumns.includes(name)) {
        db.exec(`ALTER TABLE users ADD COLUMN ${name} ${definition}`);
    }
}
db.exec("UPDATE users SET total_earned = balance WHERE total_earned = 0 AND balance > 0");

app.use(express.json());
app.use(express.static("public"));

// ---------- HELPERS ----------
const maxEnergyOf = u => 500 + (u.energy_level - 1) * 250;
const minerRate = u => u.miner_level * MINER_PER_LEVEL;
const tapCost = lvl => 100 * lvl * lvl;
const energyCost = lvl => 150 * lvl * lvl;
const minerCost = lvl => 300 * (lvl + 1) * (lvl + 1);

const todayStr = () => new Date().toISOString().slice(0, 10);
const yesterdayStr = () => new Date(Date.now() - 86400000).toISOString().slice(0, 10);
const norm = s => String(s || "").trim().toLowerCase();
const validUsername = u => typeof u === "string" && /^[A-Za-z0-9_]{3,20}$/.test(u);

function vaultPending(u, now) {
    if (u.vault <= 0 || !u.vault_at) return 0;
    const hours = Math.min((now - u.vault_at) / 3600000, VAULT_CAP_HOURS);
    return Math.floor(u.vault * VAULT_RATE_PER_HOUR * hours);
}

// Loads a user and updates energy refill + Auto Miner income up to this moment
function refresh(id) {
    const u = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    if (!u) return null;
    const now = Date.now();

    const max = maxEnergyOf(u);
    const lastEnergy = u.energy_at || now;
    u.energy = Math.min(max, u.energy + ((now - lastEnergy) / 1000) * REGEN_PER_SEC);
    u.energy_at = now;

    const rate = minerRate(u);
    if (!u.passive_at || rate === 0) {
        u.passive_at = now;
    } else {
        const hours = Math.min((now - u.passive_at) / 3600000, OFFLINE_CAP_HOURS);
        const gain = Math.floor(rate * hours);
        if (gain > 0) {
            u.balance += gain;
            u.total_earned += gain;
            u.passive_at = now;
        }
    }

    db.prepare(
        "UPDATE users SET energy = ?, energy_at = ?, balance = ?, total_earned = ?, passive_at = ? WHERE id = ?"
    ).run(u.energy, u.energy_at, u.balance, u.total_earned, u.passive_at, u.id);
    return u;
}

function dailyInfo(u) {
    const today = todayStr();
    const claimedToday = u.last_daily === today;
    const alive = claimedToday || u.last_daily === yesterdayStr();
    const shownStreak = alive ? u.streak : 0;
    const nextStreak = claimedToday ? u.streak : (u.last_daily === yesterdayStr() ? u.streak + 1 : 1);
    return {
        streak: shownStreak,
        available: !claimedToday,
        reward: 100 * Math.min(nextStreak, 7)
    };
}

// What the browser is allowed to see about a user
function stateOf(u) {
    const daily = dailyInfo(u);
    return {
        username: u.username,
        balance: u.balance,
        energy: Math.floor(u.energy),
        maxEnergy: maxEnergyOf(u),
        regenPerSec: REGEN_PER_SEC,
        tapLevel: u.tap_level,
        energyLevel: u.energy_level,
        minerLevel: u.miner_level,
        tapPower: u.tap_level,
        passivePerHour: minerRate(u),
        maxLevel: MAX_LEVEL,
        costs: {
            tap: u.tap_level >= MAX_LEVEL ? null : tapCost(u.tap_level),
            energy: u.energy_level >= MAX_LEVEL ? null : energyCost(u.energy_level),
            miner: u.miner_level >= MAX_LEVEL ? null : minerCost(u.miner_level)
        },
        streak: daily.streak,
        dailyAvailable: daily.available,
        dailyReward: daily.reward,
        vault: u.vault,
        vaultPending: vaultPending(u, Date.now()),
        vaultMin: VAULT_MIN,
        hasRecovery: !!u.question
    };
}

// Guard: checks the login token before allowing access
function requireLogin(req, res, next) {
    const header = req.headers.authorization || "";
    const token = header.replace("Bearer ", "");
    try {
        const data = jwt.verify(token, JWT_SECRET);
        const exists = db.prepare("SELECT id FROM users WHERE id = ?").get(data.id);
        if (!exists) return res.status(401).json({ error: "Please log in" });
        req.user = data;
        next();
    } catch (err) {
        res.status(401).json({ error: "Please log in" });
    }
}

// Limits password-reset guessing: 5 tries per 15 minutes for each username
const resetTries = new Map();
function tooManyTries(key) {
    const now = Date.now();
    const r = resetTries.get(key);
    if (!r || r.until < now) {
        resetTries.set(key, { count: 0, until: now + 15 * 60000 });
        return false;
    }
    return r.count >= 5;
}
function addTry(key) {
    const r = resetTries.get(key);
    if (r) r.count++;
}

// ---------- ROUTES ----------
app.get("/api/hello", (req, res) => {
    res.json({ message: "Server is working" });
});

// REGISTER (now with a recovery question)
app.post("/api/register", (req, res) => {
    const { username, password, question, answer } = req.body || {};

    if (!validUsername(username)) {
        return res.status(400).json({ error: "Username must be 3-20 letters, numbers or _" });
    }
    if (typeof password !== "string" || password.length < 6) {
        return res.status(400).json({ error: "Password must be at least 6 characters" });
    }
    if (typeof question !== "string" || question.trim().length < 3 || question.length > 120) {
        return res.status(400).json({ error: "Please choose a recovery question" });
    }
    if (norm(answer).length < 2) {
        return res.status(400).json({ error: "Please write an answer to the recovery question" });
    }

    const existing = db.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE").get(username);
    if (existing) {
        return res.status(409).json({ error: "Username already taken" });
    }

    const now = Date.now();
    db.prepare(
        "INSERT INTO users (username, password_hash, question, answer_hash, energy_at, passive_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(
        username,
        bcrypt.hashSync(password, 10),
        question.trim(),
        bcrypt.hashSync(norm(answer), 10),
        now,
        now
    );

    res.json({ message: "Account created" });
});

// LOGIN
app.post("/api/login", (req, res) => {
    const { username, password } = req.body || {};
    if (!username || !password) {
        return res.status(400).json({ error: "Username and password are required" });
    }

    const user = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(String(username));
    if (!user || !bcrypt.compareSync(String(password), user.password_hash)) {
        return res.status(401).json({ error: "Wrong username or password" });
    }

    const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET, { expiresIn: "7d" });
    res.json({ message: "Login successful", token, state: stateOf(refresh(user.id)) });
});

// FORGOT PASSWORD, step 1: get the recovery question
app.post("/api/forgot/question", (req, res) => {
    const { username } = req.body || {};
    const user = db.prepare("SELECT question FROM users WHERE username = ? COLLATE NOCASE").get(String(username || ""));
    if (!user || !user.question) {
        return res.status(404).json({ error: "No recovery question found for this username" });
    }
    res.json({ question: user.question });
});

// FORGOT PASSWORD, step 2: answer the question and set a new password
app.post("/api/forgot/reset", (req, res) => {
    const { username, answer, newPassword } = req.body || {};
    const key = norm(username);

    if (tooManyTries(key)) {
        return res.status(429).json({ error: "Too many wrong tries. Please wait 15 minutes." });
    }
    if (typeof newPassword !== "string" || newPassword.length < 6) {
        return res.status(400).json({ error: "New password must be at least 6 characters" });
    }

    const user = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(String(username || ""));
    if (!user || !user.answer_hash || !bcrypt.compareSync(norm(answer), user.answer_hash)) {
        addTry(key);
        return res.status(403).json({ error: "Wrong answer" });
    }

    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(bcrypt.hashSync(newPassword, 10), user.id);
    resetTries.delete(key);
    res.json({ message: "Password changed. You can log in now." });
});

// Set or change the recovery question (for old accounts too)
app.post("/api/recovery", requireLogin, (req, res) => {
    const { password, question, answer } = req.body || {};
    const user = db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);

    if (!bcrypt.compareSync(String(password || ""), user.password_hash)) {
        return res.status(403).json({ error: "Wrong password" });
    }
    if (typeof question !== "string" || question.trim().length < 3 || question.length > 120) {
        return res.status(400).json({ error: "Please choose a recovery question" });
    }
    if (norm(answer).length < 2) {
        return res.status(400).json({ error: "Please write an answer" });
    }

    db.prepare("UPDATE users SET question = ?, answer_hash = ? WHERE id = ?")
        .run(question.trim(), bcrypt.hashSync(norm(answer), 10), user.id);
    res.json({ message: "Recovery question saved", state: stateOf(refresh(user.id)) });
});

// ME: full game state of the logged-in user
app.get("/api/me", requireLogin, (req, res) => {
    res.json(stateOf(refresh(req.user.id)));
});

// SYNC: add new taps to the balance (with anti-cheat limits)
const lastSync = new Map();
app.post("/api/sync", requireLogin, (req, res) => {
    const body = req.body || {};
    let taps = Math.floor(Number(body.taps));
    let earned = Math.floor(Number(body.earned));

    if (!Number.isFinite(taps) || !Number.isFinite(earned) || taps < 0 || earned < 0) {
        return res.status(400).json({ error: "Invalid data" });
    }

    const u = refresh(req.user.id);

    // Limit 1: nobody can tap more than 20 times per second
    const now = Date.now();
    const last = lastSync.get(u.id) || now - 3000;
    const seconds = Math.min(Math.max((now - last) / 1000, 1), 10);
    taps = Math.min(taps, Math.ceil(seconds * 20) + 5);

    // Limit 2: taps cost energy
    taps = Math.min(taps, Math.floor(u.energy) + 5);

    // Limit 3: biggest combo is x5, so points cannot be above taps x tap power x 5
    earned = Math.min(earned, taps * u.tap_level * 5);

    lastSync.set(u.id, now);

    const newEnergy = Math.max(0, u.energy - taps);
    db.prepare(
        "UPDATE users SET balance = balance + ?, total_earned = total_earned + ?, energy = ? WHERE id = ?"
    ).run(earned, earned, newEnergy, u.id);

    res.json(stateOf(refresh(u.id)));
});

// UPGRADE: buy a better level for coins
app.post("/api/upgrade", requireLogin, (req, res) => {
    const type = (req.body || {}).type;
    const options = {
        tap: { col: "tap_level", cost: tapCost },
        energy: { col: "energy_level", cost: energyCost },
        miner: { col: "miner_level", cost: minerCost }
    };
    const opt = options[type];
    if (!opt) return res.status(400).json({ error: "Unknown upgrade" });

    const u = refresh(req.user.id);
    const level = u[opt.col];
    if (level >= MAX_LEVEL) return res.status(400).json({ error: "Already at maximum level" });

    const cost = opt.cost(level);
    if (u.balance < cost) return res.status(400).json({ error: "Not enough coins" });

    db.prepare(`UPDATE users SET balance = balance - ?, ${opt.col} = ${opt.col} + 1 WHERE id = ?`).run(cost, u.id);
    res.json(stateOf(refresh(u.id)));
});

// DAILY REWARD
app.post("/api/daily", requireLogin, (req, res) => {
    const u = refresh(req.user.id);
    const info = dailyInfo(u);
    if (!info.available) return res.status(400).json({ error: "You already claimed today. Come back tomorrow!" });

    const newStreak = u.last_daily === yesterdayStr() ? u.streak + 1 : 1;
    const reward = 100 * Math.min(newStreak, 7);

    db.prepare(
        "UPDATE users SET balance = balance + ?, total_earned = total_earned + ?, streak = ?, last_daily = ? WHERE id = ?"
    ).run(reward, reward, newStreak, todayStr(), u.id);

    res.json({ reward, state: stateOf(refresh(u.id)) });
});

// VAULT: deposit coins and earn interest
app.post("/api/vault/deposit", requireLogin, (req, res) => {
    const amount = Math.floor(Number((req.body || {}).amount));
    const u = refresh(req.user.id);

    if (!Number.isFinite(amount) || amount < VAULT_MIN) {
        return res.status(400).json({ error: `Minimum deposit is ${VAULT_MIN} coins` });
    }
    if (amount > u.balance) return res.status(400).json({ error: "Not enough coins" });

    const now = Date.now();
    const interest = vaultPending(u, now);
    db.prepare(
        "UPDATE users SET balance = balance - ?, vault = vault + ? + ?, vault_at = ?, total_earned = total_earned + ? WHERE id = ?"
    ).run(amount, amount, interest, now, interest, u.id);

    res.json(stateOf(refresh(u.id)));
});

app.post("/api/vault/withdraw", requireLogin, (req, res) => {
    const u = refresh(req.user.id);
    if (u.vault <= 0) return res.status(400).json({ error: "Your vault is empty" });

    const interest = vaultPending(u, Date.now());
    const total = u.vault + interest;
    db.prepare(
        "UPDATE users SET balance = balance + ?, vault = 0, vault_at = NULL, total_earned = total_earned + ? WHERE id = ?"
    ).run(total, interest, u.id);

    res.json({ withdrawn: total, interest, state: stateOf(refresh(u.id)) });
});

// LEADERBOARD: top 10 players by total coins earned
app.get("/api/leaderboard", requireLogin, (req, res) => {
    const top = db.prepare(
        "SELECT username, total_earned AS score FROM users ORDER BY total_earned DESC, id ASC LIMIT 10"
    ).all();
    const me = db.prepare("SELECT total_earned AS score FROM users WHERE id = ?").get(req.user.id);
    const better = db.prepare("SELECT COUNT(*) AS n FROM users WHERE total_earned > ?").get(me.score).n;
    res.json({ top, me: { rank: better + 1, score: me.score } });
});

app.listen(PORT, () => {
    console.log(`Running on http://localhost:${PORT}`);
});