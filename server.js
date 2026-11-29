const express = require("express");
const path = require("path");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || "change-this-secret-in-render";
const ADMIN_PHONE = (process.env.ADMIN_PHONE || "").trim();

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && !process.env.DATABASE_URL.includes("localhost")
    ? { rejectUnauthorized: false }
    : false
});

function getSchedule(override = "auto") {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Harare",
    weekday: "long",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const todayKey = `${map.year}-${map.month}-${map.day}`;
  let dayLabel = map.weekday;
  let isWeekend = dayLabel === "Saturday" || dayLabel === "Sunday";

  if (override === "weekday") { isWeekend = false; dayLabel = "Weekday Mode (Admin)"; }
  if (override === "weekend") { isWeekend = true; dayLabel = "Weekend Mode (Admin)"; }

  return {
    todayKey,
    dayLabel,
    isWeekend,
    adsOpen: !isWeekend,
    surveysOpen: isWeekend,
    withdrawalsOpen: !isWeekend
  };
}

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY DEFAULT 1,
      site_name TEXT DEFAULT 'AurumWatch',
      trc20_address TEXT DEFAULT 'TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE',
      min_withdraw NUMERIC(12,2) DEFAULT 3.00,
      weekend_survey_reward NUMERIC(12,2) DEFAULT 1.50,
      ref_l1 NUMERIC(5,2) DEFAULT 8,
      ref_l2 NUMERIC(5,2) DEFAULT 3,
      ref_l3 NUMERIC(5,2) DEFAULT 2,
      internship_hours INTEGER DEFAULT 48,
      schedule_override TEXT DEFAULT 'auto'
    );

    CREATE TABLE IF NOT EXISTS vip_tiers (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      badge TEXT NOT NULL,
      cost NUMERIC(12,2) NOT NULL,
      daily_earn NUMERIC(12,2) NOT NULL,
      ads_per_day INTEGER NOT NULL,
      duration_days INTEGER NOT NULL,
      is_internship BOOLEAN DEFAULT FALSE
    );

    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT DEFAULT 'user',
      ref_code TEXT UNIQUE NOT NULL,
      referred_by_id INTEGER REFERENCES users(id),
      cash_wallet NUMERIC(12,4) DEFAULT 0,
      bonus_wallet NUMERIC(12,4) DEFAULT 0,
      promoter_salary NUMERIC(12,4) DEFAULT 0,
      active_level_id INTEGER DEFAULT 1,
      trc20_saved_wallet TEXT DEFAULT '',
      last_task_date TEXT DEFAULT '',
      ads_watched_today INTEGER DEFAULT 0,
      surveys_answered_today INTEGER DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id SERIAL PRIMARY KEY,
      ref_id TEXT NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      amount NUMERIC(12,4) NOT NULL,
      status TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS deposits (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      amount NUMERIC(12,2) NOT NULL,
      txid TEXT UNIQUE NOT NULL,
      status TEXT DEFAULT 'Pending',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS withdrawals (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      trc20_address TEXT NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      status TEXT DEFAULT 'Pending',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await pool.query(`INSERT INTO settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);

  const tiers = [
    [1, "Internship (Free Trial)", "2-DAY TRIAL", 0, 0.40, 2, 2, true],
    [2, "Level 2 • Bronze", "POPULAR START", 5, 0.80, 2, 360, false],
    [3, "Level 3 • Silver", "VIP TIER", 10, 1.60, 4, 360, false],
    [4, "Level 4 • Gold", "VIP TIER", 20, 3.50, 8, 360, false],
    [5, "Level 5 • Platinum", "VIP TIER", 40, 7.20, 16, 360, false],
    [6, "Level 6 • Diamond", "VIP TIER", 80, 15.00, 32, 360, false],
    [7, "Level 7 • Crown Elite", "MAX EARNER", 160, 30.00, 64, 360, false]
  ];
  for (const t of tiers) {
    await pool.query(
      `INSERT INTO vip_tiers (id, name, badge, cost, daily_earn, ads_per_day, duration_days, is_internship)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING`,
      t
    );
  }
}

async function getSettings() {
  const { rows } = await pool.query(`SELECT * FROM settings WHERE id = 1`);
  return rows[0];
}

function isInternshipExpired(user, settings) {
  if (Number(user.active_level_id) !== 1) return false;
  const elapsed = Date.now() - new Date(user.created_at).getTime();
  return elapsed >= Number(settings.internship_hours) * 3600 * 1000;
}

async function auth(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: "Please log in" });

    const payload = jwt.verify(token, JWT_SECRET);
    const settings = await getSettings();
    const sched = getSchedule(settings.schedule_override);

    const { rows } = await pool.query(`SELECT * FROM users WHERE id = $1`, [payload.id]);
    if (!rows.length) return res.status(401).json({ error: "Account not found" });

    let user = rows[0];
    if (user.last_task_date !== sched.todayKey) {
      const updated = await pool.query(
        `UPDATE users SET last_task_date = $1, ads_watched_today = 0, surveys_answered_today = 0 WHERE id = $2 RETURNING *`,
        [sched.todayKey, user.id]
      );
      user = updated.rows[0];
    }

    req.user = user;
    req.settings = settings;
    req.sched = sched;
    next();
  } catch {
    res.status(401).json({ error: "Session expired, please log in again" });
  }
}

function adminOnly(req, res, next) {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Admin access required" });
  next();
}

// ==========================================
// AUTH ROUTES (REGISTER & LOGIN)
// ==========================================
app.post("/api/register", async (req, res) => {
  try {
    const name = String(req.body.name || "").trim();
    const phone = String(req.body.phone || "").trim();
    const password = String(req.body.password || "");
    const refInput = String(req.body.refCode || "").trim();

    if (name.length < 2) return res.status(400).json({ error: "Enter your full name" });
    if (phone.length < 7) return res.status(400).json({ error: "Enter a valid phone number" });
    if (password.length < 6) return res.status(400).json({ error: "Password must be at least 6 characters" });

    const existing = await pool.query(`SELECT id FROM users WHERE phone = $1`, [phone]);
    if (existing.rows.length) return res.status(400).json({ error: "Phone number already registered" });

    let referredById = null;
    if (refInput) {
      const refRes = await pool.query(`SELECT id FROM users WHERE LOWER(ref_code) = LOWER($1)`, [refInput]);
      if (refRes.rows.length) referredById = refRes.rows[0].id;
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const newRefCode = "AU" + crypto.randomBytes(3).toString("hex").toUpperCase();
    const role = ADMIN_PHONE && phone === ADMIN_PHONE ? "admin" : "user";
    const sched = getSchedule("auto");

    const { rows } = await pool.query(
      `INSERT INTO users (name, phone, password_hash, role, ref_code, referred_by_id, last_task_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [name, phone, passwordHash, role, newRefCode, referredById, sched.todayKey]
    );

    const token = jwt.sign({ id: rows[0].id }, JWT_SECRET, { expiresIn: "30d" });
    res.json({ token });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Registration failed" });
  }
});

app.post("/api/login", async (req, res) => {
  try {
    const phone = String(req.body.phone || "").trim();
    const password = String(req.body.password || "");
    const { rows } = await pool.query(`SELECT * FROM users WHERE phone = $1`, [phone]);
    if (!rows.length) return res.status(400).json({ error: "Invalid phone or password" });

    const ok = await bcrypt.compare(password, rows[0].password_hash);
    if (!ok) return res.status(400).json({ error: "Invalid phone or password" });

    if (ADMIN_PHONE && phone === ADMIN_PHONE && rows[0].role !== "admin") {
      await pool.query(`UPDATE users SET role = 'admin' WHERE id = $1`, [rows[0].id]);
    }

    const token = jwt.sign({ id: rows[0].id }, JWT_SECRET, { expiresIn: "30d" });
    res.json({ token });
  } catch {
    res.status(500).json({ error: "Login failed" });
  }
});

// ==========================================
// APP DATA & USER ACTIONS
// ==========================================
app.get("/api/me", auth, async (req, res) => {
  const u = req.user;
  const s = req.settings;
  const levelsRes = await pool.query(`SELECT * FROM vip_tiers ORDER BY id ASC`);
  const txRes = await pool.query(
    `SELECT ref_id, type, amount::float, status, to_char(created_at, 'Mon DD HH24:MI') as date
     FROM transactions WHERE user_id = $1 ORDER BY id DESC LIMIT 30`,
    [u.id]
  );
  const refsRes = await pool.query(
    `SELECT u.name, u.phone, 'L1' as level,
            COALESCE((SELECT SUM(amount) FROM deposits d WHERE d.user_id = u.id AND d.status = 'Approved'), 0)::float as deposit
     FROM users u WHERE u.referred_by_id = $1 ORDER BY u.id DESC`,
    [u.id]
  );
  const lbRes = await pool.query(
    `SELECT u.name as user, v.name as tier, (u.cash_wallet + u.bonus_wallet)::float as earned
     FROM users u JOIN vip_tiers v ON u.active_level_id = v.id
     ORDER BY earned DESC LIMIT 5`
  );

  res.json({
    user: {
      id: u.id,
      name: u.name,
      phone: u.phone,
      role: u.role,
      refCode: u.ref_code,
      cashWallet: Number(u.cash_wallet),
      bonusWallet: Number(u.bonus_wallet),
      promoterSalary: Number(u.promoter_salary),
      activeLevelId: Number(u.active_level_id),
      trc20SavedWallet: u.trc20_saved_wallet || "",
      adsWatchedToday: u.ads_watched_today,
      surveysAnsweredToday: u.surveys_answered_today,
      createdAt: new Date(u.created_at).getTime(),
      internshipExpired: isInternshipExpired(u, s)
    },
    settings: {
      siteName: s.site_name,
      trc20Address: s.trc20_address,
      minWithdraw: Number(s.min_withdraw),
      weekendSurveyReward: Number(s.weekend_survey_reward),
      refL1: Number(s.ref_l1),
      refL2: Number(s.ref_l2),
      refL3: Number(s.ref_l3),
      internshipDurationHours: s.internship_hours,
      scheduleOverride: s.schedule_override
    },
    schedule: req.sched,
    levels: levelsRes.rows.map(l => ({
      id: l.id,
      name: l.name,
      badge: l.badge,
      cost: Number(l.cost),
      dailyEarn: Number(l.daily_earn),
      adsPerDay: l.ads_per_day,
      durationDays: l.duration_days,
      isInternship: l.is_internship
    })),
    transactions: txRes.rows,
    referrals: refsRes.rows.map(r => ({ ...r, commission: +(r.deposit * (Number(s.ref_l1) / 100)).toFixed(2) })),
    leaderboard: lbRes.rows.map((r, i) => ({ rank: i + 1, ...r }))
  });
});

app.post("/api/profile", auth, async (req, res) => {
  const name = String(req.body.name || "").trim();
  if (name.length < 2) return res.status(400).json({ error: "Name too short" });
  await pool.query(`UPDATE users SET name = $1 WHERE id = $2`, [name, req.user.id]);
  res.json({ ok: true });
});

app.post("/api/tasks/ad", auth, async (req, res) => {
  if (req.sched.isWeekend) return res.status(400).json({ error: "Video ads run Monday–Friday only" });
  if (isInternshipExpired(req.user, req.settings)) return res.status(400).json({ error: "Internship expired, upgrade to VIP" });

  const lvlRes = await pool.query(`SELECT * FROM vip_tiers WHERE id = $1`, [req.user.active_level_id]);
  const lvl = lvlRes.rows[0];
  if (req.user.ads_watched_today >= lvl.ads_per_day) return res.status(400).json({ error: "Daily ads already completed" });

  const reward = Math.round((Number(lvl.daily_earn) / lvl.ads_per_day) * 10000) / 10000;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const upd = await client.query(
      `UPDATE users SET cash_wallet = cash_wallet + $1, ads_watched_today = ads_watched_today + 1
       WHERE id = $2 AND ads_watched_today < $3 RETURNING id`,
      [reward, req.user.id, lvl.ads_per_day]
    );
    if (!upd.rows.length) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Daily limit reached" }); }
    await client.query(
      `INSERT INTO transactions (ref_id, user_id, type, amount, status) VALUES ($1,$2,$3,$4,'Credited')`,
      ["AD-" + Math.floor(1000 + Math.random() * 9000), req.user.id, "Video Ad Reward (Mon–Fri)", reward]
    );
    await client.query("COMMIT");
    res.json({ reward });
  } catch {
    await client.query("ROLLBACK");
    res.status(500).json({ error: "Failed to credit ad" });
  } finally {
    client.release();
  }
});

app.post("/api/tasks/survey", auth, async (req, res) => {
  if (!req.sched.surveysOpen) return res.status(400).json({ error: "Surveys are open Saturday & Sunday only" });
  if (isInternshipExpired(req.user, req.settings)) return res.status(400).json({ error: "Internship expired, upgrade to VIP" });
  if (req.user.surveys_answered_today >= 3) return res.status(400).json({ error: "Weekend survey already completed today" });

  const reward = Number(req.settings.weekend_survey_reward);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const upd = await client.query(
      `UPDATE users SET bonus_wallet = bonus_wallet + $1, surveys_answered_today = 3
       WHERE id = $2 AND surveys_answered_today < 3 RETURNING id`,
      [reward, req.user.id]
    );
    if (!upd.rows.length) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Already completed" }); }
    await client.query(
      `INSERT INTO transactions (ref_id, user_id, type, amount, status) VALUES ($1,$2,$3,$4,'Credited')`,
      ["SRV-" + Math.floor(1000 + Math.random() * 9000), req.user.id, "Weekend Survey Bonus (Sat–Sun)", reward]
    );
    await client.query("COMMIT");
    res.json({ reward });
  } catch {
    await client.query("ROLLBACK");
    res.status(500).json({ error: "Failed to save survey" });
  } finally {
    client.release();
  }
});

app.post("/api/vip/upgrade", auth, async (req, res) => {
  const levelId = parseInt(req.body.levelId, 10);
  if (levelId <= req.user.active_level_id) return res.status(400).json({ error: "Cannot downgrade or re-buy current tier" });

  const lvlRes = await pool.query(`SELECT * FROM vip_tiers WHERE id = $1`, [levelId]);
  if (!lvlRes.rows.length) return res.status(404).json({ error: "Tier not found" });
  const target = lvlRes.rows[0];

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const upd = await client.query(
      `UPDATE users SET cash_wallet = cash_wallet - $1, active_level_id = $2
       WHERE id = $3 AND cash_wallet >= $1 AND active_level_id < $2 RETURNING id`,
      [target.cost, target.id, req.user.id]
    );
    if (!upd.rows.length) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Insufficient Cash Wallet balance" });
    }
    await client.query(
      `INSERT INTO transactions (ref_id, user_id, type, amount, status) VALUES ($1,$2,$3,$4,'Active')`,
      ["VIP-" + Math.floor(1000 + Math.random() * 9000), req.user.id, `Unlocked ${target.name}`, -Number(target.cost)]
    );
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch {
    await client.query("ROLLBACK");
    res.status(500).json({ error: "Upgrade failed" });
  } finally {
    client.release();
  }
});

app.post("/api/deposits", auth, async (req, res) => {
  const amount = parseFloat(req.body.amount);
  const txid = String(req.body.txid || "").trim();
  if (!amount || amount <= 0) return res.status(400).json({ error: "Enter a valid USDT amount" });
  if (txid.length < 8) return res.status(400).json({ error: "Paste your valid TRC20 TXID hash" });

  try {
    await pool.query(`INSERT INTO deposits (user_id, amount, txid) VALUES ($1,$2,$3)`, [req.user.id, amount, txid]);
    await pool.query(
      `INSERT INTO transactions (ref_id, user_id, type, amount, status) VALUES ($1,$2,'Deposit (USDT TRC20)',$3,'Pending Review')`,
      [txid.slice(0, 12), req.user.id, amount]
    );
    res.json({ ok: true });
  } catch {
    res.status(400).json({ error: "This TXID has already been submitted" });
  }
});

app.post("/api/withdrawals", auth, async (req, res) => {
  if (!req.sched.withdrawalsOpen) return res.status(400).json({ error: "Withdrawals are processed Monday–Friday only" });
  const address = String(req.body.address || "").trim();
  const amount = parseFloat(req.body.amount);
  const minW = Number(req.settings.min_withdraw);

  if (!address.startsWith("T") || address.length < 25) return res.status(400).json({ error: "Enter a valid TRC20 address starting with T" });
  if (!amount || amount < minW) return res.status(400).json({ error: `Minimum withdrawal is $${minW.toFixed(2)}` });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const upd = await client.query(
      `UPDATE users SET cash_wallet = cash_wallet - $1, trc20_saved_wallet = $2
       WHERE id = $3 AND cash_wallet >= $1 RETURNING id`,
      [amount, address, req.user.id]
    );
    if (!upd.rows.length) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Insufficient Cash Wallet balance" });
    }
    await client.query(`INSERT INTO withdrawals (user_id, trc20_address, amount) VALUES ($1,$2,$3)`, [req.user.id, address, amount]);
    await client.query(
      `INSERT INTO transactions (ref_id, user_id, type, amount, status) VALUES ($1,$2,$3,$4,'Pending Payout')`,
      ["WD-" + Math.floor(1000 + Math.random() * 9000), req.user.id, `Withdraw ${address.slice(0, 6)}...${address.slice(-4)}`, -amount]
    );
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch {
    await client.query("ROLLBACK");
    res.status(500).json({ error: "Withdrawal failed" });
  } finally {
    client.release();
  }
});

// ==========================================
// ADMIN ROUTES (SERVER-PROTECTED)
// ==========================================
app.get("/api/admin/overview", auth, adminOnly, async (req, res) => {
  const deps = await pool.query(
    `SELECT d.id, d.amount::float, d.txid, d.status, u.name, u.phone
     FROM deposits d JOIN users u ON d.user_id = u.id ORDER BY d.id DESC LIMIT 25`
  );
  const wds = await pool.query(
    `SELECT w.id, w.amount::float, w.trc20_address, w.status, u.name, u.phone
     FROM withdrawals w JOIN users u ON w.user_id = u.id ORDER BY w.id DESC LIMIT 25`
  );
  const usersCount = await pool.query(`SELECT COUNT(*)::int as total FROM users`);
  res.json({ deposits: deps.rows, withdrawals: wds.rows, totalUsers: usersCount.rows[0].total });
});

app.post("/api/admin/settings", auth, adminOnly, async (req, res) => {
  const { scheduleOverride, trc20Address, weekendSurveyReward, internshipDurationHours, refL1, levels } = req.body;
  await pool.query(
    `UPDATE settings SET schedule_override=$1, trc20_address=$2, weekend_survey_reward=$3, internship_hours=$4, ref_l1=$5 WHERE id=1`,
    [scheduleOverride, trc20Address, weekendSurveyReward, internshipDurationHours, refL1]
  );
  if (Array.isArray(levels)) {
    for (const l of levels) {
      await pool.query(
        `UPDATE vip_tiers SET name=$1, cost=$2, daily_earn=$3, ads_per_day=$4 WHERE id=$5`,
        [l.name, l.cost, l.dailyEarn, l.adsPerDay, l.id]
      );
    }
  }
  res.json({ ok: true });
});

app.post("/api/admin/deposits/:id", auth, adminOnly, async (req, res) => {
  const action = req.body.action; // 'approve' | 'reject'
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const depRes = await client.query(
      `UPDATE deposits SET status = $1 WHERE id = $2 AND status = 'Pending' RETURNING *`,
      [action === "approve" ? "Approved" : "Rejected", req.params.id]
    );
    if (!depRes.rows.length) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Already processed" }); }
    const dep = depRes.rows[0];

    if (action === "approve") {
      await client.query(`UPDATE users SET cash_wallet = cash_wallet + $1 WHERE id = $2`, [dep.amount, dep.user_id]);
      await client.query(
        `INSERT INTO transactions (ref_id, user_id, type, amount, status) VALUES ($1,$2,'Deposit Approved',$3,'Approved')`,
        [dep.txid.slice(0, 12), dep.user_id, dep.amount]
      );

      // Pay L1, L2, L3 commissions on approved deposit
      const rates = [Number(req.settings.ref_l1), Number(req.settings.ref_l2), Number(req.settings.ref_l3)];
      let currentUserId = dep.user_id;
      for (let i = 0; i < 3; i++) {
        const uRes = await client.query(`SELECT referred_by_id FROM users WHERE id = $1`, [currentUserId]);
        const uplineId = uRes.rows[0]?.referred_by_id;
        if (!uplineId) break;
        const comm = Math.round(Number(dep.amount) * (rates[i] / 100) * 100) / 100;
        if (comm > 0) {
          await client.query(`UPDATE users SET cash_wallet = cash_wallet + $1, promoter_salary = promoter_salary + $1 WHERE id = $2`, [comm, uplineId]);
          await client.query(
            `INSERT INTO transactions (ref_id, user_id, type, amount, status) VALUES ($1,$2,$3,$4,'Credited')`,
            ["REF-" + dep.id, uplineId, `L${i + 1} Referral Commission`, comm]
          );
        }
        currentUserId = uplineId;
      }
    }
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch {
    await client.query("ROLLBACK");
    res.status(500).json({ error: "Action failed" });
  } finally {
    client.release();
  }
});

app.post("/api/admin/withdrawals/:id", auth, adminOnly, async (req, res) => {
  const action = req.body.action; // 'paid' | 'reject'
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const wdRes = await client.query(
      `UPDATE withdrawals SET status = $1 WHERE id = $2 AND status = 'Pending' RETURNING *`,
      [action === "paid" ? "Paid" : "Rejected", req.params.id]
    );
    if (!wdRes.rows.length) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Already processed" }); }
    const wd = wdRes.rows[0];

    if (action === "reject") {
      await client.query(`UPDATE users SET cash_wallet = cash_wallet + $1 WHERE id = $2`, [wd.amount, wd.user_id]);
      await client.query(
        `INSERT INTO transactions (ref_id, user_id, type, amount, status) VALUES ($1,$2,'Withdrawal Refunded',$3,'Refunded')`,
        ["RF-" + wd.id, wd.user_id, wd.amount]
      );
    }
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch {
    await client.query("ROLLBACK");
    res.status(500).json({ error: "Action failed" });
  } finally {
    client.release();
  }
});

app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

initDb()
  .then(() => app.listen(PORT, () => console.log(`AurumWatch running on port ${PORT}`)))
  .catch(err => {
    console.error("Database init error:", err);
    process.exit(1);
  });
