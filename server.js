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
  const items = currentItems(data).filter(item => item.state !== "returned" && String(item.product_sn || "").trim());
  // แสดงรหัสสาขาแบบย่อใน Pivot Report; ถ้าไม่มีรหัสจึงใช้ชื่อสาขาเดิม
  const getBranchDisplay = item => String(item.code || item.branch || "ไม่ระบุสาข").trim() || "ไม่ระบุสาข";
  const branches = [...new Set(items.map(getBranchDisplay))].sort((a, b) => a.localeCompare(b, "th"));

  const buckets = AGE_BUCKETS.map(bucket => {
    const bucketItems = items.filter(item => getAgeBucket(item.ageInStock)?.key === bucket.key);
    const branchCounts = branches.map(branch => ({
      branch,
      count: bucketItems.filter(item => getBranchDisplay(item) === branch).length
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
    const itemBranch = String(item.code || item.branch || "ไม่ระบุสาข").trim() || "ไม่ระบุสาข";
    return getAgeBucket(item.ageInStock)?.key === bucket && (branch === "__ALL__" || itemBranch === branch);
  }).map(item => ({
    noINV: item.noINV || "-",
    product_sn: item.product_sn,
    branch: item.code || item.branch || "ไม่ระบุสาข",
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
    // ใช้รหัสสาขาเป็น key และชื่อที่แสดง เพื่อไม่ให้สาขาเดียวกันแยกเป็นหลายแถว
    const branchDisplay = item.branchCode || item.branch || "ไม่ระบุสาข";
    const branchKey = String(branchDisplay).trim().toUpperCase();
    if (!branchMap.has(branchKey)) {
      branchMap.set(branchKey, {
        branch: branchDisplay,
        branchCode: item.branchCode,
        branchName: item.branch,
        total: 0,
        buckets: {}
      });
      for (const b of AGE_BUCKETS) branchMap.get(branchKey).buckets[b.key] = 0;
    }
    const branchRow = branchMap.get(branchKey);
    branchRow.total++;
    branchRow.buckets[bucket.key]++;
    const branchBucket = target.branches.find(row => (row.branchCode || row.branch) === branchDisplay);
    if (branchBucket) branchBucket.count++;
    else target.branches.push({ branch: branchDisplay, branchCode: item.branchCode, count: 1 });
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

// ======================================
// Inventory Aging Alert (within the same Trade-In Monitoring website)
// ======================================
const INVENTORY_AGING_BRANCHES = [
  "ISTM", "ISKBI", "ISPN", "ISTR", "USWUH", "USWU",
  "USPSU", "HESTMN", "HMDHKT", "HESKBI", "HMDCCS", "IMTR"
];
const INVENTORY_AGING_BRANCH_SET = new Set(INVENTORY_AGING_BRANCHES);
const INVENTORY_AGING_DATA_DIR = process.env.DATA_DIR || __dirname;
fs.mkdirSync(INVENTORY_AGING_DATA_DIR, { recursive: true });
const INVENTORY_AGING_DATA_FILE = path.join(INVENTORY_AGING_DATA_DIR, "inventory-aging-data.json");
const INVENTORY_AGING_HISTORY_FILE = path.join(INVENTORY_AGING_DATA_DIR, "inventory-aging-notification-history.json");
const INVENTORY_AGING_TEMP_DIR = path.join(INVENTORY_AGING_DATA_DIR, "inventory-aging-import-temp");
fs.mkdirSync(INVENTORY_AGING_TEMP_DIR, { recursive: true });
const INVENTORY_AGING_UPLOADS = new Map();

const INVENTORY_AGING_COLUMNS = [
  "noINV", "product_upc", "ProductStore::product_name", "product_sn", "Cost_beforeVat",
  "date_poInv_cal", "age_ofINV", "date_poRecieve_cal", "age_inStock",
  "ProductStore::product_Category", "ProductStore::product_SubCategory",
  "ProductStore::product_brand", "ProductStore::product_model", "status",
  "BranchStore_id", "StockBranch::branch_code", "StockBranch::branch_name", "zone",
  "ProductStore::Price_Sell", "supplier_name", "ProductStore::product_SubSubCategory",
  "PO 11::payment term", "age_inBranch"
];

const INVENTORY_PURCHASE_TERMS = new Set([
  "cash", "credit", "credit 3 days", "credit 30 day", "credit 30 days",
  "credit 45 days", "credit 7 day", "credit 7 days", "credit 90 days", "เงินสด"
]);

function inventoryNormalizeText(value) {
  return String(value ?? "").replace(/\u00a0/g, " ").replace(/[\r\n\t]+/g, " ").trim().replace(/\s+/g, " ");
}
function inventoryNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(String(value).replace(/,/g, "").trim());
  return Number.isFinite(number) ? number : null;
}
function inventoryPaymentType(paymentTerm) {
  const term = inventoryNormalizeText(paymentTerm).toLowerCase();
  if (/consign/i.test(term)) return "consignment";
  if (INVENTORY_PURCHASE_TERMS.has(term)) return "purchase";
  return "unknown";
}
function inventoryAction(age, paymentType) {
  if (paymentType === "consignment") {
    return { key: "consignment", label: "Consignment – ต้องคืนสินค้าให้ Supplier", note: "สินค้าฝากขาย ต้องดำเนินการคืน Supplier" };
  }
  if (paymentType === "unknown") {
    return { key: "payment-check", label: "ตรวจสอบ Payment Term", note: "ไม่พบ Payment Term ในรายการซื้อขาดที่กำหนดหรือคำว่า Consign" };
  }
  if (age === null) return { key: "age-check", label: "ตรวจสอบอายุสินค้า", note: "ไม่พบค่า age_inStock" };
  if (age <= 180) return { key: "normal", label: "ติดตามตามปกติ", note: "ติดตามอายุสินค้าและสถานะสต็อก" };
  if (age <= 365) return { key: "sales", label: "Sales Acceleration", note: "WH: จัดทำ List · PM / Retail & O2O: Promotion, Bundle, Online Campaign หรือโอนสินค้าไปสาขาที่มีโอกาสขาย" };
  if (age <= 1000) return { key: "return", label: "Return & Clearance", note: "WH: จัดทำ List · PM / Retail & O2O: เจรจาคืน Supplier / CN หากทำได้ และกำหนดราคา/วันสิ้นสุด Campaign" };
  return { key: "disposition", label: "Inventory Disposition", note: "WH: คัดแยก ตรวจสภาพ จัดทำ List และนำเสนอทำลาย · PM / ACC: ขายล็อต บริจาค โปรโมชั่น หรือ Write-off / ทำลายสินค้า" };
}
function inventoryAlertColor(age) {
  if (age === null || !Number.isFinite(Number(age)) || Number(age) < 1) {
    return { key: "unknown", label: "ไม่พบอายุสินค้าหรืออายุไม่ถูกต้อง" };
  }
  const days = Number(age);
  // สีแดงเริ่มตั้งแต่ 365 วัน; สีเหลืองมีผลเฉพาะ 336–364 วัน
  if (days >= 365) return { key: "red", label: "365 วันขึ้นไป" };
  if (days >= 336) return { key: "yellow", label: "เตือนล่วงหน้า 30 วัน (336–364 วัน)" };
  return { key: "green", label: "ปกติ (1–335 วัน)" };
}
function inventoryCurrentData() {
  try {
    if (!fs.existsSync(INVENTORY_AGING_DATA_FILE)) return null;
    const value = JSON.parse(fs.readFileSync(INVENTORY_AGING_DATA_FILE, "utf8"));
    return value && Array.isArray(value.items) ? value : null;
  } catch (error) {
    console.error("Cannot read Inventory Aging data:", error.message);
    return null;
  }
}
function inventoryCurrentItems(data = inventoryCurrentData()) {
  if (!data) return [];
  const importedAt = data.importedAt ? new Date(data.importedAt) : null;
  // Prefer the source workbook's date_stock as the age baseline when available.
  // This avoids losing a day when the file is uploaded after its stock snapshot date.
  const bangkokDateISO = date => new Date(date.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const todayBangkokISO = bangkokDateISO(new Date());
  let referenceISO = /^\d{4}-\d{2}-\d{2}$/.test(String(data.ageReferenceDate || "")) ? String(data.ageReferenceDate) : "";
  if (!referenceISO && importedAt && !Number.isNaN(importedAt.getTime())) referenceISO = bangkokDateISO(importedAt);
  const todayMidnight = Date.parse(`${todayBangkokISO}T00:00:00Z`);
  const referenceMidnight = referenceISO ? Date.parse(`${referenceISO}T00:00:00Z`) : todayMidnight;
  const elapsed = Math.max(0, Math.floor((todayMidnight - referenceMidnight) / 86400000));
  return data.items.map(source => {
    const item = { ...source };
    const branchCode = inventoryNormalizeText(item["StockBranch::branch_code"]).toUpperCase();
    const baseAge = inventoryNumber(item.age_inStock);
    const age = baseAge === null ? null : baseAge + elapsed;
    const paymentTerm = inventoryNormalizeText(item["PO 11::payment term"]);
    const paymentType = inventoryPaymentType(paymentTerm);
    const action = inventoryAction(age, paymentType);
    const alertColor = inventoryAlertColor(age);
    return {
      ...item,
      "StockBranch::branch_code": branchCode,
      age_inStock: age === null ? "" : age,
      currentAge: age,
      paymentType,
      paymentTypeLabel: paymentType === "consignment" ? "Consignment / ฝากขาย" : paymentType === "purchase" ? "ซื้อขาด" : "ตรวจสอบ Payment Term",
      actionKey: action.key,
      actionStatus: action.label,
      actionNote: action.note,
      alertColor: alertColor.key,
      alertStatus: alertColor.label,
      requiresAction: paymentType === "consignment" || (age !== null && age >= 181),
      inResponsibleBranch: INVENTORY_AGING_BRANCH_SET.has(branchCode)
    };
  }).filter(item => item.inResponsibleBranch);
}
function readInventoryAgingHistory() {
  try {
    if (!fs.existsSync(INVENTORY_AGING_HISTORY_FILE)) return [];
    const value = JSON.parse(fs.readFileSync(INVENTORY_AGING_HISTORY_FILE, "utf8"));
    return Array.isArray(value) ? value : [];
  } catch (_) { return []; }
}
function saveInventoryAgingHistory(record) {
  const history = readInventoryAgingHistory();
  history.unshift(record);
  const temp = `${INVENTORY_AGING_HISTORY_FILE}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(history.slice(0, 200), null, 2), "utf8");
  fs.renameSync(temp, INVENTORY_AGING_HISTORY_FILE);
}
function inventoryActionCandidates(items) {
  return items.filter(item => item.requiresAction);
}
function inventoryAgingLineMessage(items, heading) {
  const counts = new Map();
  for (const item of items) {
    const branch = item["StockBranch::branch_code"] || "ไม่ระบุสาข";
    const key = `${branch}||${item.actionKey}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const labels = {
    consignment: "Consignment / คืน Supplier",
    sales: "181–365 วัน / Sales Acceleration",
    return: "366–1,000 วัน / Return & Clearance",
    disposition: ">1,000 วัน / Inventory Disposition",
    "payment-check": "ตรวจสอบ Payment Term",
    "age-check": "ตรวจสอบอายุสินค้า"
  };
  const summary = [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, count]) => {
      const [branch, action] = key.split("||");
      return `• ${branch} – ${labels[action] || action}: ${count} รายการ`;
    });
  const sample = items.slice(0, 12).map(item => {
    const age = item.currentAge === null ? "-" : `${item.currentAge} วัน`;
    const branch = item["StockBranch::branch_code"] || "-";
    const name = item["ProductStore::product_name"] || "-";
    const sn = item.product_sn || "-";
    return `- ${age} | ${item.actionStatus} | ${branch} | ${name} | SN ${sn}`;
  });
  let message = `${heading}\nพบรายการที่ต้องดำเนินการ ${items.length.toLocaleString("en-US")} รายการ\n\nสรุปตามสาขาและมาตรการ\n${summary.join("\n")}`;
  if (sample.length) message += `\n\nตัวอย่างรายการ\n${sample.join("\n")}`;
  message += "\n\nเปิด Trade-In Monitoring > Inventory Aging Alert เพื่อตรวจสอบรายการทั้งหมด";
  return message.length > 4900 ? `${message.slice(0, 4860)}\n...ดูรายการทั้งหมดในหน้าเว็บ` : message;
}
async function pushInventoryAgingLine(items, heading = "🚨 INVENTORY AGING ALERT") {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  const to = process.env.LINE_TO_ID;
  if (!token || !to) return { sent: false, configured: false, count: items.length };
  if (!items.length) return { sent: false, configured: true, count: 0 };
  const message = inventoryAgingLineMessage(items, heading);
  const response = await fetch("https://api.line.me/v2/bot/message/push", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ to, messages: [{ type: "text", text: message }] })
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`LINE API ${response.status}: ${body}`);
  saveInventoryAgingHistory({ createdAt: new Date().toISOString(), heading, count: items.length, details: message.split("\n").slice(0, 35) });
  return { sent: true, configured: true, count: items.length };
}
function cleanInventoryAgingRow(raw) {
  const item = {};
  for (const column of INVENTORY_AGING_COLUMNS) item[column] = raw && raw[column] != null ? String(raw[column]) : "";
  item["StockBranch::branch_code"] = inventoryNormalizeText(item["StockBranch::branch_code"]).toUpperCase();
  item["PO 11::payment term"] = inventoryNormalizeText(item["PO 11::payment term"]);
  return item;
}

app.get("/api/inventory-aging/data", (req, res) => {
  const data = inventoryCurrentData();
  if (!data) return res.json({ items: [], meta: null, branches: INVENTORY_AGING_BRANCHES });
  const items = inventoryCurrentItems(data);
  const summary = {
    total: items.length,
    consignment: items.filter(x => x.paymentType === "consignment").length,
    sales: items.filter(x => x.actionKey === "sales").length,
    returns: items.filter(x => x.actionKey === "return").length,
    disposition: items.filter(x => x.actionKey === "disposition").length,
    yellow: items.filter(x => x.alertColor === "yellow").length,
    red: items.filter(x => x.alertColor === "red").length,
    needsAction: items.filter(x => x.requiresAction).length
  };
  res.json({ items, summary, branches: INVENTORY_AGING_BRANCHES, meta: {
    sourceFile: data.sourceFile,
    importedAt: data.importedAt,
    ageReferenceDate: data.ageReferenceDate || null,
    sourceRows: data.sourceRows,
    includedRows: data.includedRows,
    excludedRows: data.excludedRows
  } });
});

app.post("/api/inventory-aging/import/start", (req, res) => {
  const sourceFile = String(req.body?.sourceFile || "inventory.xlsx").slice(0, 250);
  const totalRows = Math.max(0, Number(req.body?.totalRows) || 0);
  const ageReferenceDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.ageReferenceDate || "")) ? String(req.body.ageReferenceDate) : "";
  const uploadId = crypto.randomBytes(16).toString("hex");
  const tempPath = path.join(INVENTORY_AGING_TEMP_DIR, `${uploadId}.jsonl`);
  fs.writeFileSync(tempPath, "", "utf8");
  INVENTORY_AGING_UPLOADS.set(uploadId, { sourceFile, totalRows, ageReferenceDate, includedRows: 0, receivedRows: 0, tempPath, startedAt: Date.now() });
  res.json({ uploadId, branches: INVENTORY_AGING_BRANCHES });
});

app.post("/api/inventory-aging/import/chunk", (req, res) => {
  const uploadId = String(req.body?.uploadId || "");
  const session = INVENTORY_AGING_UPLOADS.get(uploadId);
  if (!session) return res.status(404).json({ error: "ไม่พบเซสชันนำเข้า กรุณาเริ่มนำเข้าไฟล์ใหม่" });
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  if (!items.length || items.length > 1500) return res.status(400).json({ error: "จำนวนรายการในชุดไม่ถูกต้อง (สูงสุด 1,500 รายการต่อชุด)" });
  const clean = items.map(cleanInventoryAgingRow).filter(item =>
    INVENTORY_AGING_BRANCH_SET.has(item["StockBranch::branch_code"])
  );
  if (clean.length) fs.appendFileSync(session.tempPath, clean.map(item => JSON.stringify(item)).join("\n") + "\n", "utf8");
  session.receivedRows += items.length;
  session.includedRows += clean.length;
  res.json({ receivedRows: session.receivedRows, includedRows: session.includedRows });
});

app.post("/api/inventory-aging/import/finish", async (req, res) => {
  const uploadId = String(req.body?.uploadId || "");
  const session = INVENTORY_AGING_UPLOADS.get(uploadId);
  if (!session) return res.status(404).json({ error: "ไม่พบเซสชันนำเข้า กรุณาเริ่มนำเข้าไฟล์ใหม่" });
  try {
    if (!session.includedRows) return res.status(400).json({ error: "ไม่พบข้อมูลใน 12 สาขาที่รับผิดชอบ (ตรวจสอบ StockBranch::branch_code)" });
    const raw = fs.readFileSync(session.tempPath, "utf8");
    const items = raw.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    if (!items.length) return res.status(400).json({ error: "ไม่พบรายการสินค้าที่สามารถบันทึกได้" });
    const data = {
      sourceFile: session.sourceFile,
      importedAt: new Date().toISOString(),
      ageReferenceDate: session.ageReferenceDate || new Date().toISOString().slice(0, 10),
      sourceRows: session.totalRows || session.receivedRows,
      receivedRows: session.receivedRows,
      includedRows: items.length,
      excludedRows: Math.max(0, (session.totalRows || session.receivedRows) - items.length),
      items
    };
    const tempDataFile = `${INVENTORY_AGING_DATA_FILE}.tmp`;
    fs.writeFileSync(tempDataFile, JSON.stringify(data), "utf8");
    fs.renameSync(tempDataFile, INVENTORY_AGING_DATA_FILE);
    INVENTORY_AGING_UPLOADS.delete(uploadId);
    try { fs.unlinkSync(session.tempPath); } catch (_) {}
    const current = inventoryCurrentItems(data);
    const candidates = inventoryActionCandidates(current);
    let lineResult = { sent: false, configured: Boolean(process.env.LINE_CHANNEL_ACCESS_TOKEN && process.env.LINE_TO_ID), count: candidates.length };
    let lineError = null;
    try { lineResult = await pushInventoryAgingLine(candidates, "🚨 INVENTORY AGING IMPORT ALERT"); }
    catch (error) { lineError = error.message; }
    res.json({ saved: true, sourceFile: data.sourceFile, sourceRows: data.sourceRows, includedRows: data.includedRows,
      excludedRows: data.excludedRows, importedAt: data.importedAt, actionCount: candidates.length,
      lineSent: lineResult.sent, lineConfigured: lineResult.configured, lineError });
  } catch (error) {
    console.error("Inventory Aging import failed:", error);
    res.status(500).json({ error: `บันทึกไฟล์ Inventory Aging ไม่สำเร็จ: ${error.message}` });
  }
});

app.post("/api/inventory-aging/notify", async (req, res) => {
  try {
    const items = inventoryActionCandidates(inventoryCurrentItems());
    const result = await pushInventoryAgingLine(items, "🚨 INVENTORY AGING MANUAL REMINDER");
    res.json(result);
  } catch (error) { res.status(502).json({ error: error.message }); }
});

app.get("/api/inventory-aging/notifications", (req, res) => res.json(readInventoryAgingHistory()));

// แจ้งเตือน Inventory Aging ทุกวันเวลา 08:00 น. (เวลาไทย) โดยใช้ LINE Bot เดิม
cron.schedule("0 8 * * *", async () => {
  try {
    const items = inventoryActionCandidates(inventoryCurrentItems());
    if (items.length) await pushInventoryAgingLine(items, "📊 INVENTORY AGING DAILY REMINDER");
  } catch (error) { console.error("Daily Inventory Aging alert failed:", error.message); }
}, { timezone: "Asia/Bangkok" });


const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`Trade-In Monitoring running on port ${port}`));
