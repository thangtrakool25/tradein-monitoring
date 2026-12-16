require("dotenv").config();

const express = require("express");
const fs = require("fs");
const path = require("path");
const cron = require("node-cron");
const crypto = require("crypto");

const app = express();

app.use(express.json({
  limit: "25mb",
  verify: (req, res, buf) => { req.rawBody = buf; }
}));
app.use(express.static(path.join(__dirname, "public")));

const DATA_FILE = path.join(__dirname, "tradein-data.json");
const HISTORY_FILE = path.join(__dirname, "notification-history.json");
const MONTHLY_REPORTS_FILE = path.join(__dirname, "monthly-reports.json");

const SLA = { KTS: 15, ADD: 15, COMPASIA: 10 };

// ช่วงอายุสินค้า โดยคำนวณจาก age_inStock เท่านั้น
const AGE_BUCKETS = [
  { key: "1-15", label: "1-15 Day", min: 1, max: 15 },
  { key: "16-20", label: "16-20 Day", min: 16, max: 20 },
  { key: "21-30", label: "21-30 Day", min: 21, max: 30 },
  { key: "31-40", label: "31-40 Day", min: 31, max: 40 },
  { key: "41-50", label: "41-50 Day", min: 41, max: 50 },
  { key: "51-60", label: "51-60 Day", min: 51, max: 60 },
  { key: "over-60", label: ">60 Day", min: 61, max: Infinity }
];

function readData() {
  if (!fs.existsSync(DATA_FILE)) return { items: [], importedAt: null };
  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    return { items: Array.isArray(data.items) ? data.items : [], importedAt: data.importedAt || null };
  } catch (error) {
    console.error("Cannot read trade-in data:", error.message);
    return { items: [], importedAt: null };
  }
}

function elapsedDays(importedAt) {
  if (!importedAt) return 0;
  const imported = new Date(importedAt);
  if (Number.isNaN(imported.getTime())) return 0;
  return Math.max(0, Math.floor((Date.now() - imported.getTime()) / 86400000));
}

function currentItems(data) {
  const elapsed = elapsedDays(data.importedAt);
  return (data.items || []).map(item => {
    const supplier = String(item.supplier || "");
    const sla = SLA[supplier.toUpperCase()] || null;
    const age = Number.isFinite(Number(item.age)) && item.age !== "" && item.age != null
      ? Number(item.age) + elapsed
      : null;
    const rawAgeInStock = item.ageInStock ?? item.age_inStock ?? item.age_instock;
    const ageInStock = rawAgeInStock !== "" && rawAgeInStock != null && Number.isFinite(Number(rawAgeInStock))
      ? Number(rawAgeInStock) + elapsed
      : null;
    const rawAgeOfInv = item.ageOfInv ?? item.age_ofINV ?? item.age_ofInv;
    const ageOfInv = rawAgeOfInv !== "" && rawAgeOfInv != null && Number.isFinite(Number(rawAgeOfInv))
      ? Number(rawAgeOfInv) + elapsed
      : null;
    const state = item.state === "returned"
      ? "returned"
      : !sla || age == null
        ? "unknown"
        : age > sla
          ? "late"
          : age >= sla - 3
            ? "near"
            : "normal";

    return {
      ...item,
      noINV: String(item.noINV || ""),
      product_sn: String(item.product_sn || item.serial || ""),
      age,
      ageInStock,
      ageOfInv,
      sla,
      over: age != null && sla != null ? Math.max(0, age - sla) : null,
      state
    };
  });
}

function getAgeBucket(age) {
  if (!Number.isFinite(Number(age))) return null;
  return AGE_BUCKETS.find(bucket => Number(age) >= bucket.min && Number(age) <= bucket.max) || null;
}

// LINE webhook: รับ Group ID
app.post("/callback", (req, res) => {
  const signature = req.headers["x-line-signature"];
  const secret = process.env.LINE_CHANNEL_SECRET;
  if (!signature || !secret || !req.rawBody) return res.status(401).send("Unauthorized");

  const hash = crypto.createHmac("sha256", secret).update(req.rawBody).digest("base64");
  const hashBuffer = Buffer.from(hash);
  const signatureBuffer = Buffer.from(signature);
  if (hashBuffer.length !== signatureBuffer.length || !crypto.timingSafeEqual(hashBuffer, signatureBuffer)) {
    return res.status(401).send("Invalid signature");
  }

  for (const event of (req.body.events || [])) {
    if (event.source?.type === "group") console.log("LINE GROUP ID:", event.source.groupId);
    if (event.source?.type === "room") console.log("LINE ROOM ID:", event.source.roomId);
  }
  res.status(200).send("OK");
});

function groupItems(items) {
  const grouped = {};
  for (const item of items) {
    const key = `${item.supplier} / ${item.branch}`;
    if (!grouped[key]) grouped[key] = { count: 0, state: item.state, maxOver: 0 };
    grouped[key].count++;
    grouped[key].maxOver = Math.max(grouped[key].maxOver, item.over || 0);
    if (item.state === "late") grouped[key].state = "late";
  }
  return Object.entries(grouped).map(([name, value]) =>
    `• ${name}: ${value.count} รายการ${value.state === "late" ? ` (เกินสูงสุด ${value.maxOver} วัน)` : " (ใกล้ครบกำหนด)"}`
  );
}

function saveNotificationHistory(record) {
  let history = [];
  if (fs.existsSync(HISTORY_FILE)) {
    try { history = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8")); } catch (_) { history = []; }
  }
  history.unshift(record);
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(history.slice(0, 200), null, 2));
}

async function pushLine(items, heading) {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  const to = process.env.LINE_TO_ID;
  if (!token || !to) return { sent: false, configured: false };
  if (!items.length) return { sent: false, configured: true };

  const lines = groupItems(items);
  const message = `${heading}\nพบ ${items.length} รายการ\n${lines.join("\n")}\n\nกรุณาตรวจสอบ Trade-In Monitoring`;
  const response = await fetch("https://api.line.me/v2/bot/message/push", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ to, messages: [{ type: "text", text: message.slice(0, 4900) }] })
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`LINE API ${response.status}: ${body}`);

  saveNotificationHistory({ createdAt: new Date().toISOString(), heading, count: items.length, details: lines });
  return { sent: true, configured: true };
}

// API: ข้อมูล Trade-In และอายุที่อัปเดตตามวัน
app.get("/api/data", (req, res) => {
  const data = readData();
  res.json({ items: currentItems(data), importedAt: data.importedAt });
});

// API: Pivot summary แยก age_inStock และสาขา โดยนับ product_sn
app.get("/api/report/pivot", (req, res) => {
  const data = readData();
  const items = currentItems(data).filter(item => item.state !== "returned" && item.product_sn.trim());
  const branches = [...new Set(items.map(item => String(item.branch || "ไม่ระบุสาข").trim() || "ไม่ระบุสาข"))].sort((a, b) => a.localeCompare(b, "th"));

  const buckets = AGE_BUCKETS.map(bucket => {
    const bucketItems = items.filter(item => getAgeBucket(item.ageInStock)?.key === bucket.key);
    const branchCounts = branches.map(branch => ({
      branch,
      count: bucketItems.filter(item => (String(item.branch || "ไม่ระบุสาข").trim() || "ไม่ระบุสาข") === branch).length
    })).filter(row => row.count > 0);
    return { key: bucket.key, label: bucket.label, count: bucketItems.length, branches: branchCounts };
  });

  res.json({
    buckets,
    branches,
    total: items.length,
    unclassified: items.filter(item => !getAgeBucket(item.ageInStock)).length,
    importedAt: data.importedAt
  });
});

// API: รายละเอียดเมื่อคลิกจำนวนใน Pivot Table
app.get("/api/report/details", (req, res) => {
  const { bucket, branch } = req.query;
  if (!bucket || !branch) return res.status(400).json({ error: "กรุณาระบุ bucket และ branch" });
  const data = readData();
  const items = currentItems(data).filter(item => {
    if (item.state === "returned" || !String(item.product_sn || "").trim()) return false;
    const itemBranch = String(item.branch || "ไม่ระบุสาข").trim() || "ไม่ระบุสาข";
    return getAgeBucket(item.ageInStock)?.key === bucket && (branch === "__ALL__" || itemBranch === branch);
  }).map(item => ({
    noINV: item.noINV || "-",
    product_sn: item.product_sn,
    branch: item.branch || "ไม่ระบุสาข",
    supplier: item.supplier || "-",
    ageInStock: item.ageInStock,
    ageOfInv: item.ageOfInv,
    age: item.age,
    date: item.date || null
  }));
  res.json({ items, count: items.length, bucket, branch });
});

// รายงานสิ้นเดือน: บันทึกผลคำนวณแยกตามเดือน โดยใช้ age_inStock
function readMonthlyReports() {
  try {
    if (!fs.existsSync(MONTHLY_REPORTS_FILE)) return [];
    const value = JSON.parse(fs.readFileSync(MONTHLY_REPORTS_FILE, "utf8"));
    return Array.isArray(value) ? value : [];
  } catch (error) {
    console.error("Cannot read monthly reports:", error.message);
    return [];
  }
}

function writeMonthlyReports(reports) {
  fs.writeFileSync(MONTHLY_REPORTS_FILE, JSON.stringify(reports, null, 2), "utf8");
}

app.get("/api/monthly-reports", (req, res) => {
  const reports = readMonthlyReports().map(report => ({
    month: report.month,
    sourceFile: report.sourceFile,
    createdAt: report.createdAt,
    total: report.total,
    unclassified: report.unclassified,
    branchCount: (report.branches || []).length
  })).sort((a, b) => b.month.localeCompare(a.month));
  res.json(reports);
});

app.get("/api/monthly-reports/:month", (req, res) => {
  const report = readMonthlyReports().find(item => item.month === req.params.month);
  if (!report) return res.status(404).json({ error: "ไม่พบรายงานของเดือนนี้" });
  res.json(report);
});

app.post("/api/monthly-reports", (req, res) => {
  const { month, sourceFile, items } = req.body || {};
  if (!/^\d{4}-\d{2}$/.test(String(month || ""))) {
    return res.status(400).json({ error: "กรุณาระบุเดือนในรูปแบบ YYYY-MM" });
  }
  if (!Array.isArray(items) || !items.length) {
    return res.status(400).json({ error: "ไม่พบข้อมูลสินค้าในไฟล์" });
  }

  const cleanItems = items.map(item => ({
    branch: String(item.branch || item.branchName || item.branchCode || "ไม่ระบุสาข").trim() || "ไม่ระบุสาข",
    branchCode: String(item.branchCode || "").trim(),
    product_sn: String(item.product_sn || item.serial || "").trim(),
    noINV: String(item.noINV || "").trim(),
    supplier: String(item.supplier || "").trim(),
    ageInStock: item.ageInStock !== "" && item.ageInStock != null && Number.isFinite(Number(item.ageInStock))
      ? Number(item.ageInStock) : null,
    returned: item.returned === true
  })).filter(item => !item.returned);

  const buckets = AGE_BUCKETS.map(bucket => ({
    key: bucket.key,
    label: bucket.label,
    count: 0,
    branches: []
  }));
  const branchMap = new Map();
  let unclassified = 0;

  for (const item of cleanItems) {
    // หนึ่งแถวในไฟล์แทนสินค้า 1 ชิ้น; ไม่ใช้ age_ofINV ในทุกกรณี
    const bucket = getAgeBucket(item.ageInStock);
    if (!bucket) { unclassified++; continue; }
    const target = buckets.find(row => row.key === bucket.key);
    target.count++;
    if (!branchMap.has(item.branch)) {
      branchMap.set(item.branch, { branch: item.branch, branchCode: item.branchCode, total: 0, buckets: {} });
      for (const b of AGE_BUCKETS) branchMap.get(item.branch).buckets[b.key] = 0;
    }
    const branchRow = branchMap.get(item.branch);
    branchRow.total++;
    branchRow.buckets[bucket.key]++;
    const branchBucket = target.branches.find(row => row.branch === item.branch);
    if (branchBucket) branchBucket.count++;
    else target.branches.push({ branch: item.branch, count: 1 });
  }

  const report = {
    month,
    sourceFile: String(sourceFile || "").slice(0, 250),
    createdAt: new Date().toISOString(),
    total: cleanItems.length,
    classified: cleanItems.length - unclassified,
    unclassified,
    buckets,
    branches: [...branchMap.values()].sort((a, b) => a.branch.localeCompare(b.branch, "th")),
    // เก็บรายการต้นทางไว้เพื่อให้สามารถตรวจสอบ/ดาวน์โหลดรายละเอียดได้ภายหลัง
    items: cleanItems
  };

  const reports = readMonthlyReports();
  const existingIndex = reports.findIndex(item => item.month === month);
  if (existingIndex >= 0) reports[existingIndex] = report;
  else reports.push(report);
  writeMonthlyReports(reports);
  res.json({ saved: true, report });
});

// API: นำเข้า Excel
app.post("/api/import", async (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  if (!items.length) return res.status(400).json({ error: "No items" });

  const data = { items, importedAt: new Date().toISOString() };
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
  const candidates = items.filter(item => item.state === "near" || item.state === "late");

  try {
    const result = await pushLine(candidates, "🚨 TRADE-IN SLA ALERT");
    res.json({ saved: true, alertsSent: result.sent, lineConfigured: result.configured, alertCount: candidates.length });
  } catch (error) {
    res.status(502).json({ saved: true, alertsSent: false, lineConfigured: true, error: error.message });
  }
});

app.post("/api/line-alert", async (req, res) => {
  try {
    const result = await pushLine(Array.isArray(req.body.items) ? req.body.items : [], "🚨 TRADE-IN SLA ALERT");
    res.json(result);
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

app.get("/api/notifications", (req, res) => {
  try {
    if (!fs.existsSync(HISTORY_FILE)) return res.json([]);
    return res.json(JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8")));
  } catch (_) {
    return res.status(500).json({ error: "Cannot read notification history" });
  }
});

// แจ้งเตือนประจำวัน 08:00 น. เวลาไทย
cron.schedule("0 8 * * *", async () => {
  try {
    const items = currentItems(readData()).filter(item => item.state === "near" || item.state === "late");
    if (items.length) await pushLine(items, "📊 TRADE-IN DAILY SLA REMINDER");
  } catch (error) {
    console.error("Daily Trade-In alert failed:", error.message);
  }
}, { timezone: "Asia/Bangkok" });


// ======================================
// DOA Apple: เก็บ Snapshot รายเดือนเพื่อเทียบ Serial Number
// ======================================
const DOA_STORAGE_DIR = process.env.DATA_DIR || __dirname;
fs.mkdirSync(DOA_STORAGE_DIR, { recursive: true });
const DOA_HISTORY_FILE = path.join(DOA_STORAGE_DIR, "doa-monthly-history.json");

function readDoaHistory() {
  try {
    if (!fs.existsSync(DOA_HISTORY_FILE)) return [];
    const value = JSON.parse(fs.readFileSync(DOA_HISTORY_FILE, "utf8"));
    return Array.isArray(value) ? value : [];
  } catch (error) {
    console.error("Cannot read DOA history:", error.message);
    return [];
  }
}

function writeDoaHistory(history) {
  const tempFile = `${DOA_HISTORY_FILE}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(history, null, 2), "utf8");
  fs.renameSync(tempFile, DOA_HISTORY_FILE);
}

app.get("/api/doa/history", (req, res) => {
  const history = readDoaHistory()
    .map(item => ({ month: item.month, sourceFile: item.sourceFile, savedAt: item.savedAt, count: (item.items || []).length }))
    .sort((a, b) => a.month.localeCompare(b.month));
  res.json(history);
});

app.get("/api/doa/snapshot/:month", (req, res) => {
  const month = String(req.params.month || "");
  if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: "รูปแบบเดือนต้องเป็น YYYY-MM" });
  const snapshot = readDoaHistory().find(item => item.month === month);
  if (!snapshot) return res.status(404).json({ error: "ยังไม่มีข้อมูล DOA ของเดือนนี้" });
  res.json(snapshot);
});

app.post("/api/doa/snapshot", (req, res) => {
  const body = req.body || {};
  const month = String(body.month || "");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: "กรุณาระบุเดือนในรูปแบบ YYYY-MM" });
  if (!Array.isArray(body.items)) return res.status(400).json({ error: "รูปแบบรายการ DOA ไม่ถูกต้อง" });
  if (body.items.length > 10000) return res.status(413).json({ error: "จำนวนรายการ DOA มากเกินกว่าที่ระบบรองรับในครั้งเดียว" });

  const allowedGroups = new Set(["Apple main product", "Apple Accy", "HUAWEI", "Third Party Accy"]);
  const cleanItems = body.items.map(item => ({
    group: String(item.group || "").trim(),
    sourceGroup: String(item.sourceGroup || item.group || "").trim(),
    serial: String(item.serial || "").trim().toUpperCase(),
    cost: Number.isFinite(Number(item.cost)) ? Number(item.cost) : 0,
    category: String(item.category || "").trim(),
    subcategory: String(item.subcategory || "").trim(),
    status: String(item.status || "").trim(),
    statusCode: String(item.statusCode || "").trim()
  })).filter(item => allowedGroups.has(item.group) && item.serial);

  // อนุญาต Snapshot ที่ไม่มีรายการได้ เพื่อให้ระบบบันทึกยอดคงเหลือเป็นศูนย์และคำนวณรายการลดลงในเดือนถัดไป
  // เก็บหนึ่งรายการต่อหนึ่งกลุ่มสินค้าและ Serial Number ป้องกันการนับซ้ำ
  const unique = new Map();
  for (const item of cleanItems) {
    const key = `${item.group}::${item.serial}`;
    if (!unique.has(key)) unique.set(key, item);
  }
  const snapshot = {
    month,
    sourceFile: String(body.sourceFile || "").slice(0, 250),
    rowCount: Number(body.rowCount) || cleanItems.length,
    savedAt: new Date().toISOString(),
    items: [...unique.values()]
  };
  const history = readDoaHistory();
  const index = history.findIndex(item => item.month === month);
  if (index >= 0) history[index] = snapshot;
  else history.push(snapshot);
  history.sort((a, b) => a.month.localeCompare(b.month));
  writeDoaHistory(history);
  res.json({ saved: true, month, count: snapshot.items.length, snapshot });
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`Trade-In Monitoring running on port ${port}`));
