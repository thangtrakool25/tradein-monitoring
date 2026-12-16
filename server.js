require("dotenv").config();

const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const cron = require("node-cron");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const TIME_ZONE = process.env.TIME_ZONE || "Asia/Bangkok";
const DATA_DIR = process.env.DATA_DIR || __dirname;
const DATA_FILE = path.join(DATA_DIR, "inventory-aging-data.json");
const HISTORY_FILE = path.join(DATA_DIR, "inventory-aging-notification-history.json");

const RESPONSIBLE_BRANCHES = [
  "ISTM", "ISKBI", "ISPN", "ISTR", "USWUH", "USWU",
  "USPSU", "HESTMN", "HMDHKT", "HESKBI", "HMDCCS", "IMTR"
];
const RESPONSIBLE_SET = new Set(RESPONSIBLE_BRANCHES);

const PURCHASE_TERMS = new Set([
  "cash",
  "credit",
  "credit 3 days",
  "credit 30 day",
  "credit 30 days",
  "credit 45 days",
  "credit 7 day",
  "credit 7 days",
  "credit 90 days",
  "เงินสด"
]);

const AGE_POLICY = {
  normalMax: 180,
  salesMin: 181,
  salesMax: 365,
  clearanceMin: 366,
  clearanceMax: 1000,
  dispositionMin: 1001,
  warningMin: 325,
  overdueMin: 356
};

fs.mkdirSync(DATA_DIR, { recursive: true });
app.use(express.json({ limit: "50mb", verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.static(path.join(__dirname, "public")));

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    console.error(`อ่านไฟล์ ${path.basename(file)} ไม่สำเร็จ:`, error.message);
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(temp, file);
}

function readData() {
  const data = readJson(DATA_FILE, { items: [], importedAt: null, sourceFile: null });
  return {
    items: Array.isArray(data.items) ? data.items : [],
    importedAt: data.importedAt || null,
    sourceFile: data.sourceFile || null
  };
}

function normalizeTerm(value) {
  return String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function classifyPaymentTerm(value) {
  const term = String(value ?? "").trim();
  if (/consign/i.test(term)) {
    return { type: "consignment", label: "Consignment / สินค้าฝากขาย" };
  }
  if (PURCHASE_TERMS.has(normalizeTerm(term))) {
    return { type: "purchased", label: "ซื้อขาด" };
  }
  return { type: "unknown", label: "ตรวจสอบ Payment Term" };
}

function toNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(String(value).replace(/,/g, "").trim());
  return Number.isFinite(number) ? number : null;
}

function elapsedDays(importedAt) {
  if (!importedAt) return 0;
  const timestamp = new Date(importedAt).getTime();
  if (!Number.isFinite(timestamp)) return 0;
  return Math.max(0, Math.floor((Date.now() - timestamp) / 86400000));
}

function getAgeColor(age) {
  if (age === null || age === undefined || !Number.isFinite(Number(age))) {
    return { key: "unknown", label: "ไม่พบอายุสินค้า" };
  }
  if (Number(age) >= AGE_POLICY.overdueMin) return { key: "red", label: "เกิน 355 วัน" };
  if (Number(age) >= AGE_POLICY.warningMin) return { key: "yellow", label: "เตือนล่วงหน้า 30 วัน" };
  return { key: "green", label: "ปกติ" };
}

function getAgeBand(age) {
  if (age === null || age === undefined || !Number.isFinite(Number(age))) {
    return { key: "unknown", label: "ตรวจสอบอายุสินค้า", recommendation: "ตรวจสอบข้อมูล age_inStock จากไฟล์ต้นทาง" };
  }
  const n = Number(age);
  if (n > AGE_POLICY.clearanceMax) {
    return {
      key: "disposition",
      label: "Inventory Disposition",
      recommendation: "WH: คัดแยก ตรวจสภาพ จัดทำรายการ และนำเสนอทำลายสินค้า | PM / ACC: พิจารณาขายล็อต บริจาค โปรโมชั่น หรือ Write-off/ทำลายสินค้า"
    };
  }
  if (n >= AGE_POLICY.clearanceMin) {
    return {
      key: "clearance",
      label: "Return & Clearance",
      recommendation: "WH: จัดทำรายการสินค้า | PM / Retail & O2O: เจรจาคืน Supplier / CN หากทำได้ และจัด Campaign พร้อมกำหนดราคาและวันสิ้นสุดแผน"
    };
  }
  if (n >= AGE_POLICY.salesMin) {
    return {
      key: "sales",
      label: "Sales Acceleration",
      recommendation: "WH: จัดทำรายการสินค้า | PM / Retail & O2O: Promotion, Bundle, Online Campaign หรือโอนสินค้าไปสาขาที่มีโอกาสขาย"
    };
  }
  return {
    key: "normal",
    label: "ติดตามปกติ",
    recommendation: "ติดตามอายุสินค้าและความเคลื่อนไหวของสต็อกตามปกติ"
  };
}

function decorateItem(item, elapsed = 0) {
  const rawAge = toNumber(item.ageInStock ?? item.age_inStock ?? item.age_instock);
  const age = rawAge === null ? null : rawAge + elapsed;
  const payment = classifyPaymentTerm(item.paymentTerm ?? item.payment_term ?? "");
  const band = getAgeBand(age);
  const ageColor = getAgeColor(age);
  let status = band.label;
  let recommendation = band.recommendation;

  if (payment.type === "consignment") {
    status = "ต้องคืนสินค้าให้ Supplier (Consignment)";
    recommendation = "สินค้าฝากขาย: ประสานงานคืนสินค้าให้ Supplier ไม่ใช้มาตรการระบายสินค้าซื้อขาด";
  } else if (payment.type === "unknown") {
    status = "ตรวจสอบ Payment Term";
    recommendation = `ไม่พบ Payment Term ที่ยืนยันว่าเป็นซื้อขาดหรือ Consignment (ค่าที่อ่านได้: ${item.paymentTerm || "ว่าง"}) กรุณาตรวจสอบก่อนดำเนินมาตรการ`;
  }

  const branchCode = String(item.branchCode || item.branch_code || "").trim().toUpperCase();
  const inScope = RESPONSIBLE_SET.has(branchCode);

  return {
    ...item,
    ageInStock: age,
    ageColor: ageColor.key,
    ageColorLabel: ageColor.label,
    ageBand: band.key,
    ageBandLabel: band.label,
    paymentType: payment.type,
    paymentTypeLabel: payment.label,
    status,
    recommendation,
    branchCode,
    inScope
  };
}

function currentItems(data) {
  const elapsed = elapsedDays(data.importedAt);
  return data.items.map(item => decorateItem(item, elapsed));
}

function isLineCandidate(item) {
  if (!item.inScope) return false;
  return item.paymentType === "consignment" ||
    (item.paymentType === "purchased" && item.ageInStock !== null && item.ageInStock >= AGE_POLICY.warningMin);
}

function summarizeForLine(items) {
  const groups = new Map();
  for (const item of items) {
    const key = `${item.branchCode} | ${item.status}`;
    const existing = groups.get(key) || { count: 0, maxAge: 0 };
    existing.count += 1;
    existing.maxAge = Math.max(existing.maxAge, Number(item.ageInStock || 0));
    groups.set(key, existing);
  }
  return [...groups.entries()].map(([label, value]) =>
    `• ${label}: ${value.count} รายการ (อายุสูงสุด ${value.maxAge.toLocaleString("en-US")} วัน)`
  );
}

function saveNotificationHistory(record) {
  const history = readJson(HISTORY_FILE, []);
  const list = Array.isArray(history) ? history : [];
  list.unshift(record);
  writeJsonAtomic(HISTORY_FILE, list.slice(0, 200));
}

async function pushLine(items, heading) {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  const to = process.env.LINE_TO_ID;
  if (!token || !to) return { sent: false, configured: false, count: items.length };
  if (!items.length) return { sent: false, configured: true, count: 0 };

  const lines = summarizeForLine(items);
  const message = `${heading}\nพบ ${items.length.toLocaleString("en-US")} รายการ\n${lines.join("\n")}\n\nกรุณาเปิดระบบ Inventory Aging Alert เพื่อตรวจสอบรายการ`;
  const response = await fetch("https://api.line.me/v2/bot/message/push", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      to,
      messages: [{ type: "text", text: message.slice(0, 4900) }]
    })
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`LINE API ${response.status}: ${body}`);

  saveNotificationHistory({
    createdAt: new Date().toISOString(),
    heading,
    count: items.length,
    details: lines
  });
  return { sent: true, configured: true, count: items.length };
}

function buildSummary(items) {
  const tracked = items.filter(item => item.inScope);
  const outOfScope = items.filter(item => !item.inScope);
  return {
    total: tracked.length,
    consignment: tracked.filter(item => item.paymentType === "consignment").length,
    purchased: tracked.filter(item => item.paymentType === "purchased").length,
    unknownPayment: tracked.filter(item => item.paymentType === "unknown").length,
    salesAcceleration: tracked.filter(item => item.paymentType === "purchased" && item.ageBand === "sales").length,
    returnClearance: tracked.filter(item => item.paymentType === "purchased" && item.ageBand === "clearance").length,
    inventoryDisposition: tracked.filter(item => item.paymentType === "purchased" && item.ageBand === "disposition").length,
    warning: tracked.filter(item => item.ageColor === "yellow").length,
    overdue: tracked.filter(item => item.ageColor === "red").length,
    outOfScope: outOfScope.length,
    inScopeBranches: RESPONSIBLE_BRANCHES
  };
}

app.get("/health", (_req, res) => res.json({ ok: true, app: "Inventory Aging Alert" }));

app.get("/api/data", (_req, res) => {
  const data = readData();
  const items = currentItems(data);
  res.json({
    items,
    summary: buildSummary(items),
    importedAt: data.importedAt,
    sourceFile: data.sourceFile,
    branches: RESPONSIBLE_BRANCHES
  });
});

app.post("/api/import", async (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  if (!items.length) return res.status(400).json({ error: "ไม่พบข้อมูลสินค้าในไฟล์" });
  if (items.length > 100000) return res.status(413).json({ error: "ไฟล์มีรายการเกิน 100,000 แถว กรุณาแบ่งไฟล์ก่อนนำเข้า" });

  const normalized = items.map(item => ({
    noINV: String(item.noINV || "").trim(),
    upc: String(item.upc || "").trim(),
    productName: String(item.productName || "").trim(),
    sn: String(item.sn || "").trim(),
    ageInStock: toNumber(item.ageInStock),
    branchCode: String(item.branchCode || "").trim().toUpperCase(),
    branchName: String(item.branchName || "").trim(),
    paymentTerm: String(item.paymentTerm || "").trim(),
    stockStatus: String(item.stockStatus || "").trim(),
    supplier: String(item.supplier || "").trim(),
    poId: String(item.poId || "").trim(),
    zone: String(item.zone || "").trim()
  }));

  const data = {
    items: normalized,
    importedAt: new Date().toISOString(),
    sourceFile: String(req.body.sourceFile || "").slice(0, 250)
  };
  writeJsonAtomic(DATA_FILE, data);

  const decorated = currentItems(data);
  const candidates = decorated.filter(isLineCandidate);
  try {
    const line = await pushLine(candidates, "📦 INVENTORY AGING ALERT (นำเข้าข้อมูล)");
    res.json({
      saved: true,
      imported: normalized.length,
      tracked: decorated.filter(x => x.inScope).length,
      outOfScope: decorated.filter(x => !x.inScope).length,
      alertsSent: line.sent,
      lineConfigured: line.configured,
      alertCount: candidates.length,
      summary: buildSummary(decorated)
    });
  } catch (error) {
    res.status(502).json({
      saved: true,
      imported: normalized.length,
      alertsSent: false,
      lineConfigured: true,
      error: error.message
    });
  }
});

app.post("/api/line-alert", async (_req, res) => {
  try {
    const items = currentItems(readData()).filter(isLineCandidate);
    const result = await pushLine(items, "📦 INVENTORY AGING DAILY REMINDER");
    res.json(result);
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

app.get("/api/notifications", (_req, res) => {
  const history = readJson(HISTORY_FILE, []);
  res.json(Array.isArray(history) ? history : []);
});

app.post("/callback", (req, res) => {
  const signature = req.headers["x-line-signature"];
  const secret = process.env.LINE_CHANNEL_SECRET;
  if (!signature || !secret || !req.rawBody) return res.status(401).send("Unauthorized");
  const hash = crypto.createHmac("sha256", secret).update(req.rawBody).digest("base64");
  const received = Buffer.from(signature);
  const expected = Buffer.from(hash);
  if (received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) {
    return res.status(401).send("Invalid signature");
  }
  for (const event of (req.body.events || [])) {
    if (event.source?.type === "group") console.log("LINE GROUP ID:", event.source.groupId);
    if (event.source?.type === "room") console.log("LINE ROOM ID:", event.source.roomId);
  }
  res.status(200).send("OK");
});

// แจ้งเตือนทุกวันเวลา 08:00 น. (Asia/Bangkok): Consignment ทุกอายุ และซื้อขาดตั้งแต่ 325 วัน
cron.schedule("0 8 * * *", async () => {
  try {
    const items = currentItems(readData()).filter(isLineCandidate);
    if (items.length) await pushLine(items, "📦 INVENTORY AGING DAILY REMINDER");
  } catch (error) {
    console.error("Daily Inventory Aging alert failed:", error.message);
  }
}, { timezone: TIME_ZONE });

app.listen(PORT, () => console.log(`Inventory Aging Alert running on port ${PORT}`));
