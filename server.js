'use strict';
/**
 * TrueWave – Tính điểm OT Design
 * Web server đọc Trello theo ngày và tính điểm design (0.5đ đơn giản / 1đ phức tạp).
 *
 * Nguồn dữ liệu:
 *   - Điểm "Hằng ngày"  = list tên "Done DD/MM"
 *   - Điểm "OT"         = list tên "OT DD/MM"
 * Mỗi card gắn 1 member (người làm) + 1 label sản phẩm → tra bảng phân loại ra điểm.
 *
 * Cấu hình qua biến môi trường (Railway → Variables):
 *   TRELLO_KEY, TRELLO_TOKEN   (bắt buộc)  — lấy ở https://trello.com/power-ups/admin
 *   TRELLO_BOARD               (bắt buộc)  — id ngắn của board, vd F9GPoy23
 *   PORT                       (Railway tự set)
 *   CONFIG_PATH                (tuỳ chọn)  — nơi lưu override phân loại, mặc định ./data/config.json
 *   BASIC_USER, BASIC_PASS     (tuỳ chọn)  — bật đăng nhập cơ bản nếu muốn khoá truy cập
 *   CRON_DAILY                 (tuỳ chọn)  — lịch cron tự quét, vd "30 22 * * *" (22:30 mỗi ngày)
 *   TZ                         (tuỳ chọn)  — vd Asia/Bangkok
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const cron = require('node-cron');

const KEY = process.env.TRELLO_KEY || '';
const TOKEN = process.env.TRELLO_TOKEN || '';
const BOARD = process.env.TRELLO_BOARD || '';
const BOARD2 = process.env.TRELLO_BOARD_2 || ''; // board phụ (vd TrueWave Des 2) — tuỳ chọn
// Danh sách board đang bật (board chính + board phụ nếu có). Điểm cộng gộp cả 2 board.
function boardIds() { return [BOARD, BOARD2].filter(Boolean); }
const PORT = process.env.PORT || 3000;
const CONFIG_PATH = process.env.CONFIG_PATH || path.join(__dirname, 'data', 'config.json');
const CONFIG_SEED = path.join(__dirname, 'data', 'config.json'); // bản mẫu đi kèm repo (để seed vào Volume lần đầu)

// Shopify (để quét đơn → tạo card Trello). TRELLO token phải có scope read,write mới tạo được card.
const SHOP = (process.env.SHOPIFY_STORE || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
const SHOP_TOKEN = process.env.SHOPIFY_TOKEN || '';            // token tĩnh (custom app kiểu cũ) — tuỳ chọn
const SHOP_CLIENT_ID = process.env.SHOPIFY_CLIENT_ID || '';     // app Dev Dashboard: Client ID
const SHOP_CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET || ''; // app Dev Dashboard: Client secret
const SHOP_API = process.env.SHOPIFY_API_VERSION || '2026-10';
const shopHasAuth = () => !!(SHOP && (SHOP_TOKEN || (SHOP_CLIENT_ID && SHOP_CLIENT_SECRET)));
const UPLOAD_LIST = process.env.UPLOAD_LIST_NAME || 'UPLOAD ĐƠN HÔM NAY';
const CLASSIFY_PASS = process.env.CLASSIFY_PASS || ''; // mật khẩu để chỉnh phân loại điểm (đặt trên Railway)

const sleep = ms => new Promise(r => setTimeout(r, ms));

// "Hôm nay" theo múi giờ app (để tính cột GEN DONE không có ngày vào đúng ngày hôm nay)
const APP_TZ = process.env.TZ || 'Asia/Bangkok';
function todayStr() {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: APP_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
  catch (e) { return new Date().toISOString().slice(0, 10); }
}
// list "gen done" (GEN DONE / GEN (DONE)) — công đã xong nhưng chưa chuyển sang Done DD/MM
const isGenDoneList = name => /gen.*done/i.test(String(name || ''));

// ---------- config (overrides phân loại + đổi tên người) ----------
function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (e) {
    return { overrides: {}, personNames: {} };
  }
}
function saveConfig(cfg) {
  try {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
    return true;
  } catch (e) {
    console.error('Không lưu được config:', e.message);
    return false;
  }
}
// Lần đầu dùng Volume (CONFIG_PATH khác bản mẫu): nếu file chưa có thì copy bản mẫu repo sang
// → giữ nguyên các điểm đã chỉnh, và từ đó về sau lưu bền trên Volume qua mọi lần deploy.
function ensureConfigSeeded() {
  try {
    if (path.resolve(CONFIG_PATH) !== path.resolve(CONFIG_SEED) && !fs.existsSync(CONFIG_PATH) && fs.existsSync(CONFIG_SEED)) {
      fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
      fs.copyFileSync(CONFIG_SEED, CONFIG_PATH);
      console.log('Đã seed config từ repo sang', CONFIG_PATH);
    }
  } catch (e) { console.error('Seed config lỗi:', e.message); }
}
ensureConfigSeeded();

// ---------- phân loại mặc định theo từ khoá ----------
const WORKFLOW_LABELS = new Set(['OT', 'Cần gấp']);
function defaultPoints(labelName) {
  // 0.5đ: ly/cốc/tumbler/tất/dép/keychain/metal sign phẳng; còn lại 1đ
  return /\bmug\b|whiskey glass|tumbler|\bsock|slipper|keychain|rectangle metal sign/i.test(labelName) ? 0.5 : 1;
}
function pointsFor(labelName, overrides) {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, labelName)) return overrides[labelName];
  return defaultPoints(labelName);
}

// ---------- Trello client (cache nhẹ) ----------
const cache = {};
function cget(k) { const e = cache[k]; return e && e.exp > Date.now() ? e.v : null; }
function cset(k, v, ttlMs) { cache[k] = { v, exp: Date.now() + ttlMs }; }

async function trello(pathname, params) {
  const url = new URL('https://api.trello.com/1' + pathname);
  url.searchParams.set('key', KEY);
  url.searchParams.set('token', TOKEN);
  if (params) for (const k in params) url.searchParams.set(k, params[k]);
  for (let attempt = 0; attempt < 6; attempt++) {
    const r = await fetch(url, { headers: { Accept: 'application/json' } });
    if (r.status === 429) { await sleep(1000 * (attempt + 1)); continue; } // quá nhiều yêu cầu → chờ rồi thử lại
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      throw new Error('Trello ' + r.status + ': ' + t.slice(0, 200));
    }
    return r.json();
  }
  throw new Error('Trello 429: quá nhiều yêu cầu (thử lại sau)');
}
async function trelloPost(pathname, params) {
  const url = new URL('https://api.trello.com/1' + pathname);
  url.searchParams.set('key', KEY);
  url.searchParams.set('token', TOKEN);
  if (params) for (const k in params) url.searchParams.set(k, params[k]);
  // Trello giới hạn ~100 req/10s/token → gặp 429 thì chờ rồi thử lại
  for (let attempt = 0; attempt < 6; attempt++) {
    const r = await fetch(url, { method: 'POST', headers: { Accept: 'application/json' } });
    if (r.status === 429) { await sleep(1000 * (attempt + 1)); continue; }
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      throw new Error('Trello ' + r.status + ': ' + t.slice(0, 200));
    }
    return r.json();
  }
  throw new Error('Trello 429: quá nhiều yêu cầu (thử lại sau)');
}

// ---------- Shopify: quét đơn theo ngày ----------
let shopTokenCache = { v: '', exp: 0 };
async function shopifyToken() {
  if (SHOP_TOKEN) return SHOP_TOKEN;
  if (!(SHOP_CLIENT_ID && SHOP_CLIENT_SECRET)) throw new Error('Thiếu SHOPIFY_TOKEN hoặc SHOPIFY_CLIENT_ID/SECRET');
  const now = Date.now();
  if (shopTokenCache.v && shopTokenCache.exp > now + 60000) return shopTokenCache.v;
  const r = await fetch('https://' + SHOP + '/admin/oauth/access_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: SHOP_CLIENT_ID, client_secret: SHOP_CLIENT_SECRET })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('Shopify token ' + r.status + ': ' + JSON.stringify(j).slice(0, 160));
  shopTokenCache = { v: j.access_token, exp: now + (j.expires_in ? j.expires_in * 1000 : 3600000) };
  return shopTokenCache.v;
}
async function shopifyGQL(query, variables) {
  const token = await shopifyToken();
  const r = await fetch('https://' + SHOP + '/admin/api/' + SHOP_API + '/graphql.json', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
    body: JSON.stringify({ query, variables })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Shopify ' + r.status + ': ' + JSON.stringify(j).slice(0, 200));
  if (j.errors) throw new Error('Shopify: ' + JSON.stringify(j.errors).slice(0, 200));
  return j.data;
}
const ORDERS_QUERY = `query($q:String!,$cursor:String){
  orders(first:100, query:$q, after:$cursor, sortKey:CREATED_AT){
    pageInfo{ hasNextPage endCursor }
    nodes{
      name
      lineItems(first:50){ nodes{ title quantity variantTitle customAttributes{ key value } image{ url } } }
    }
  }
}`;
function isImgUrl(v) { return /^https?:\/\/\S+\.(png|jpe?g|webp|gif)(\?|$)/i.test(v || ''); }
function lineImages(li) {
  const imgs = [];
  const cdi = li.attrs.find(a => a.k === 'Custom Design Image');
  if (cdi && /^https?:\/\//.test(cdi.v)) imgs.push(cdi.v);
  li.attrs.forEach(a => { if (a.k !== 'Custom Design Image' && isImgUrl(a.v)) imgs.push(a.v); });
  if (!imgs.length && li.img) imgs.push(li.img);
  return imgs;
}
function lineCustomName(li) {
  const cn = li.attrs.find(a => /^custom name$/i.test(a.k)) || li.attrs.find(a => /name/i.test(a.k) && !/image|upload/i.test(a.k));
  return cn ? cn.v : '';
}
function buildCardDesc(customer, li) {
  const out = ['**Tên custom:** ' + (customer || '—'), ''];
  out.push('**' + li.title + '**' + (li.variant ? ('  \n' + li.variant) : '') + '  \nSL: ' + li.qty);
  li.attrs.filter(a => !isImgUrl(a.v) && !/^custom name$/i.test(a.k)).forEach(a => out.push('- ' + a.k + ': ' + a.v));
  return out.join('\n');
}
// mỗi SẢN PHẨM trong đơn = 1 card; sản phẩm đầu giữ mã đơn, sau thêm -1, -2, -3...
async function fetchCardsByDate(date) {
  const q = 'created_at:>=' + date + 'T00:00:00 created_at:<=' + date + 'T23:59:59';
  let cursor = null, cards = [];
  do {
    const data = await shopifyGQL(ORDERS_QUERY, { q, cursor });
    const conn = data.orders;
    (conn.nodes || []).forEach(n => {
      const lines = (n.lineItems.nodes || []).map(li => ({
        title: li.title, variant: li.variantTitle, qty: li.quantity,
        attrs: (li.customAttributes || []).map(a => ({ k: a.key, v: a.value })),
        img: li.image && li.image.url
      })).filter(li => (li.title || '').trim().toLowerCase() !== 'gift box'); // chỉ bỏ sản phẩm gói quà tên đúng "Gift Box" (KHÔNG bỏ chăn "Gift Box Shaped")
      lines.forEach((li, i) => {
        const customer = lineCustomName(li);
        cards.push({
          name: n.name + (i === 0 ? '' : '-' + i),
          orderName: n.name, part: i + 1, totalParts: lines.length,
          customer, title: li.title, variant: li.variant, qty: li.qty,
          attrs: li.attrs.filter(a => !isImgUrl(a.v)),
          images: lineImages(li),
          desc: buildCardDesc(customer, li)
        });
      });
    });
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);
  return cards;
}

async function getLabels(board) {
  board = board || BOARD;
  const c = cget('labels:' + board); if (c) return c;
  const a = await trello('/boards/' + board + '/labels', { fields: 'name,color', limit: '1000' });
  const byId = {};
  a.forEach(l => { byId[l.id] = { name: (l.name || '').trim(), color: l.color }; });
  cset('labels:' + board, byId, 5 * 60 * 1000);
  return byId;
}
async function getMembers(board) {
  board = board || BOARD;
  const c = cget('members:' + board); if (c) return c;
  const a = await trello('/boards/' + board + '/members', { fields: 'fullName' });
  const byId = {};
  a.forEach(m => { byId[m.id] = m.fullName || m.id; });
  cset('members:' + board, byId, 5 * 60 * 1000);
  return byId;
}
async function getLists(board) {
  board = board || BOARD;
  const c = cget('lists:' + board); if (c) return c;
  const a = await trello('/boards/' + board + '/lists', { fields: 'name', limit: '1000' });
  const out = a.map(l => ({ id: l.id, name: (l.name || '').trim() }));
  cset('lists:' + board, out, 60 * 1000);
  return out;
}
async function getBoardName(board) {
  board = board || BOARD;
  const c = cget('boardName:' + board); if (c) return c;
  let name = board;
  try { const b = await trello('/boards/' + board, { fields: 'name' }); name = (b.name || board).trim(); } catch (e) {}
  cset('boardName:' + board, name, 10 * 60 * 1000);
  return name;
}
async function getCards(listId, fields) {
  return trello('/lists/' + listId + '/cards', { fields: fields || 'idMembers,idLabels', limit: '1000' });
}

// ---------- Template list: phát hiện sản phẩm / SKU mới ----------
function norm(s) { return String(s || '').toLowerCase().replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim(); }
function skuOf(name) {
  const parts = String(name || '').split(' - ');
  const last = (parts[parts.length - 1] || '').trim();
  if (last && last.length <= 20 && !/[a-z]/.test(last) && /[A-Z0-9]/.test(last)) return last.toUpperCase();
  const first = (parts[0] || '').trim();
  if (parts.length > 1 && /^[A-Z0-9]{2,12}$/.test(first)) return first.toUpperCase();
  return '';
}
async function getTemplateProducts(ctx) {
  const tl = ctx.lists.find(l => /^template$/i.test(l.name)) || ctx.lists.find(l => /template/i.test(l.name));
  if (!tl) return { listName: null, products: [] };
  const cards = await getCards(tl.id, 'name,idLabels');
  const labelArr = Object.values(ctx.labels).filter(l => l.name && !WORKFLOW_LABELS.has(l.name));
  function matchLabel(name) {
    const sk = skuOf(name), nn = norm(name);
    let m = null;
    if (sk) m = labelArr.find(l => skuOf(l.name) === sk);
    if (!m) m = labelArr.find(l => norm(l.name) === nn);
    return m;
  }
  const seen = {};
  const products = [];
  cards.forEach(c => {
    const nm = (c.name || '').trim();
    if (!nm || seen[nm]) return; seen[nm] = 1;
    const ml = matchLabel(nm);
    products.push({ name: nm, sku: skuOf(nm), label: ml ? ml.name : null, points: ml ? pointsFor(ml.name, ctx.cfg.overrides) : null });
  });
  return { listName: tl.name, products };
}

// ---------- scan 1 list → điểm theo người ----------
async function scanList(listId, ctx) {
  if (!listId) return {};
  const cards = await getCards(listId);
  const per = {}; // personKey -> {count, pts, items:{ident:count}, unknown:count}
  cards.forEach(c => {
    const mid = (c.idMembers || [])[0] || '__unassigned';
    const member = mid === '__unassigned' ? 'Chưa gán' : (ctx.members[mid] || mid);
    const person = (ctx.cfg.personNames && ctx.cfg.personNames[member]) || member;
    const prodLabId = (c.idLabels || []).find(id => {
      const l = ctx.labels[id];
      return l && l.name && !WORKFLOW_LABELS.has(l.name);
    });
    const lab = prodLabId ? ctx.labels[prodLabId] : null;
    const name = lab ? lab.name : '(không nhãn)';
    const pts = lab ? pointsFor(name, ctx.cfg.overrides) : 0;
    if (!per[person]) per[person] = { count: 0, pts: 0, items: {}, unknown: 0 };
    per[person].count += 1;
    per[person].pts += pts;
    if (!lab) per[person].unknown += 1;
    per[person].items[name] = (per[person].items[name] || 0) + 1;
  });
  return per;
}

function ddmm(dateStr) {
  // dateStr: YYYY-MM-DD -> "DD/MM"
  const p = dateStr.split('-');
  return p[2] + '/' + p[1];
}

async function buildContext(board) {
  board = board || BOARD;
  const [labels, members, lists] = await Promise.all([getLabels(board), getMembers(board), getLists(board)]);
  return { board, labels, members, lists, cfg: loadConfig() };
}

// Quét cột Template trên TẤT CẢ board, gộp sản phẩm (trùng tên thì ưu tiên bản đã có nhãn)
async function getTemplateProductsAll() {
  const byName = {};
  let listName = null;
  for (const board of boardIds()) {
    const ctx = await buildContext(board);
    const t = await getTemplateProducts(ctx);
    if (t.listName && !listName) listName = t.listName;
    t.products.forEach(p => {
      const ex = byName[p.name];
      if (!ex) byName[p.name] = p;
      else if (!ex.label && p.label) byName[p.name] = p;
    });
  }
  return { listName, products: Object.values(byName) };
}

// báo cáo 1 ngày — gộp Done + OT của TẤT CẢ board
async function reportDay(dateStr) {
  const tag = ddmm(dateStr);
  const people = {};
  let doneFound = false, otFound = false;
  function add(src, field) {
    for (const person in src) {
      people[person] = people[person] || { person, dailyPts: 0, otPts: 0, dailyCount: 0, otCount: 0, items: {} };
      if (field === 'daily') { people[person].dailyPts += src[person].pts; people[person].dailyCount += src[person].count; }
      else { people[person].otPts += src[person].pts; people[person].otCount += src[person].count; }
      for (const it in src[person].items) people[person].items[it] = (people[person].items[it] || 0) + src[person].items[it];
    }
  }
  const dn = ('done ' + tag), on = ('ot ' + tag); // so khớp không phân biệt HOA/thường (vd "DONE 26/11")
  const isToday = (dateStr === todayStr());        // GEN DONE chỉ tính cho hôm nay
  for (const board of boardIds()) {
    const ctx = await buildContext(board);
    const doneList = ctx.lists.find(l => (l.name || '').trim().toLowerCase() === dn);
    const otList = ctx.lists.find(l => (l.name || '').trim().toLowerCase() === on);
    if (doneList) doneFound = true;
    if (otList) otFound = true;
    const daily = await scanList(doneList && doneList.id, ctx);
    const ot = await scanList(otList && otList.id, ctx);
    add(daily, 'daily'); add(ot, 'ot');
    if (isToday) { // cộng các cột GEN DONE vào điểm hằng ngày của hôm nay
      for (const gl of ctx.lists.filter(l => isGenDoneList(l.name))) {
        add(await scanList(gl.id, ctx), 'daily'); doneFound = true;
      }
    }
  }
  const rows = Object.values(people).sort((a, b) => (b.dailyPts + b.otPts) - (a.dailyPts + a.otPts));
  return {
    date: dateStr, tag,
    doneFound, otFound,
    rows: rows.map(r => ({
      person: r.person,
      dailyPts: round(r.dailyPts), otPts: round(r.otPts), totalPts: round(r.dailyPts + r.otPts),
      dailyCount: r.dailyCount, otCount: r.otCount,
      items: Object.keys(r.items).sort().map(k => ({ name: k, n: r.items[k] }))
    }))
  };
}

// báo cáo tháng: duyệt mọi list Done DD/MM và OT DD/MM của tháng — gộp TẤT CẢ board
async function reportMonth(month) {
  const mm = month.split('-')[1];
  const dayRe = new RegExp('^(Done|OT) (\\d{2})\\/' + mm + '$', 'i'); // không phân biệt HOA/thường
  const people = {}; const daysSet = {};
  const today = todayStr();
  const genDoneToday = (month === today.slice(0, 7)) ? today.slice(8, 10) : null; // cộng GEN DONE vào ngày hôm nay nếu tháng đang xem chứa hôm nay
  for (const board of boardIds()) {
    const ctx = await buildContext(board);
    const targets = ctx.lists.map(l => {
      const m = (l.name || '').trim().match(dayRe); return m ? { id: l.id, kind: /done/i.test(m[1]) ? 'Done' : 'OT', day: m[2] } : null;
    }).filter(Boolean);
    for (const t of targets) {
      const per = await scanList(t.id, ctx);
      daysSet[t.day] = true;
      for (const person in per) {
        people[person] = people[person] || { person, dailyPts: 0, otPts: 0, days: {} };
        if (t.kind === 'Done') people[person].dailyPts += per[person].pts;
        else people[person].otPts += per[person].pts;
        people[person].days[t.day] = (people[person].days[t.day] || 0) + per[person].pts;
      }
    }
    if (genDoneToday) {
      for (const gl of ctx.lists.filter(l => isGenDoneList(l.name))) {
        const per = await scanList(gl.id, ctx);
        daysSet[genDoneToday] = true;
        for (const person in per) {
          people[person] = people[person] || { person, dailyPts: 0, otPts: 0, days: {} };
          people[person].dailyPts += per[person].pts;
          people[person].days[genDoneToday] = (people[person].days[genDoneToday] || 0) + per[person].pts;
        }
      }
    }
  }
  const days = Object.keys(daysSet).sort();
  const rows = Object.values(people).sort((a, b) => (b.dailyPts + b.otPts) - (a.dailyPts + a.otPts)).map(r => ({
    person: r.person,
    dailyPts: round(r.dailyPts), otPts: round(r.otPts), totalPts: round(r.dailyPts + r.otPts),
    activeDays: Object.keys(r.days).filter(d => r.days[d] > 0).length,
    byDay: days.map(d => ({ day: d, pts: round(r.days[d] || 0) }))
  }));
  return { month, mm, days, rows };
}

function round(n) { return Math.round(n * 10) / 10; }

// ---------- app ----------
const app = express();
app.use(express.json());

// basic auth tuỳ chọn
if (process.env.BASIC_USER && process.env.BASIC_PASS) {
  app.use((req, res, next) => {
    const h = req.headers.authorization || '';
    const [, b64] = h.split(' ');
    const [u, p] = Buffer.from(b64 || '', 'base64').toString().split(':');
    if (u === process.env.BASIC_USER && p === process.env.BASIC_PASS) return next();
    res.set('WWW-Authenticate', 'Basic realm="OT"').status(401).send('Cần đăng nhập');
  });
}

app.get('/api/health', (req, res) => res.json({ ok: true, hasTrello: !!(KEY && TOKEN && BOARD), classifyLocked: !!CLASSIFY_PASS }));

app.get('/api/report', async (req, res) => {
  try {
    if (!(KEY && TOKEN && BOARD)) return res.status(400).json({ error: 'Chưa cấu hình TRELLO_KEY/TOKEN/BOARD' });
    const date = req.query.date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return res.status(400).json({ error: 'date phải dạng YYYY-MM-DD' });
    res.json(await reportDay(date));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/month', async (req, res) => {
  try {
    if (!(KEY && TOKEN && BOARD)) return res.status(400).json({ error: 'Chưa cấu hình TRELLO_KEY/TOKEN/BOARD' });
    const month = req.query.month;
    if (!/^\d{4}-\d{2}$/.test(month || '')) return res.status(400).json({ error: 'month phải dạng YYYY-MM' });
    res.json(await reportMonth(month));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// danh sách label + điểm hiện tại (để chỉnh phân loại)
app.get('/api/labels', async (req, res) => {
  try {
    if (!(KEY && TOKEN && BOARD)) return res.status(400).json({ error: 'Chưa cấu hình TRELLO_KEY/TOKEN/BOARD' });
    const cfg = loadConfig();
    const byName = {};
    for (const board of boardIds()) {
      const labels = await getLabels(board);
      Object.values(labels).forEach(l => { if (l.name && !WORKFLOW_LABELS.has(l.name)) byName[l.name] = l; });
    }
    const out = Object.values(byName)
      .map(l => ({
        name: l.name, color: l.color,
        points: pointsFor(l.name, cfg.overrides),
        overridden: Object.prototype.hasOwnProperty.call(cfg.overrides || {}, l.name)
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    res.json({ labels: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// lưu phân loại: body { name, points }  (points 0.5 | 1 | null để xoá override)
app.post('/api/classify', (req, res) => {
  if (!CLASSIFY_PASS) return res.status(503).json({ error: 'Chưa đặt mật khẩu (thêm biến CLASSIFY_PASS trên Railway rồi deploy lại)' });
  const pass = req.get('x-classify-pass') || (req.body && req.body.pass) || '';
  if (pass !== CLASSIFY_PASS) return res.status(401).json({ error: 'Sai mật khẩu' });
  const { name, points } = req.body || {};
  if (!name) return res.status(400).json({ error: 'thiếu name' });
  const cfg = loadConfig();
  cfg.overrides = cfg.overrides || {};
  if (points === null) delete cfg.overrides[name];
  else if (points === 0.5 || points === 1) cfg.overrides[name] = points;
  else return res.status(400).json({ error: 'points phải là 0.5, 1 hoặc null' });
  saveConfig(cfg);
  res.json({ ok: true, overrides: cfg.overrides });
});

// quét cột Template, phát hiện sản phẩm/SKU mới so với lần đã xem
app.get('/api/template', async (req, res) => {
  try {
    if (!(KEY && TOKEN && BOARD)) return res.status(400).json({ error: 'Chưa cấu hình TRELLO_KEY/TOKEN/BOARD' });
    const t = await getTemplateProductsAll();
    const cfg = loadConfig();
    const names = t.products.map(p => p.name);
    let initialized = false;
    if (!Array.isArray(cfg.knownTemplate)) { cfg.knownTemplate = names; saveConfig(cfg); initialized = true; }
    const known = new Set(cfg.knownTemplate);
    const products = t.products.map(p => Object.assign({}, p, { isNew: initialized ? false : !known.has(p.name) }));
    res.json({
      listName: t.listName, total: products.length,
      newCount: products.filter(p => p.isNew).length,
      noLabelCount: products.filter(p => !p.label).length,
      initialized, products
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// đánh dấu đã xem toàn bộ Template hiện tại (reset cảnh báo SKU mới)
app.post('/api/template/ack', async (req, res) => {
  try {
    if (!(KEY && TOKEN && BOARD)) return res.status(400).json({ error: 'Chưa cấu hình TRELLO_KEY/TOKEN/BOARD' });
    const t = await getTemplateProductsAll();
    const cfg = loadConfig();
    cfg.knownTemplate = t.products.map(p => p.name);
    saveConfig(cfg);
    res.json({ ok: true, total: cfg.knownTemplate.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// trạng thái + danh sách list (cho selector)
app.get('/api/shopify/status', (req, res) => res.json({ hasShopify: shopHasAuth(), store: SHOP || null, uploadListName: UPLOAD_LIST }));

// danh sách các board đang bật (để chọn board khi push)
app.get('/api/boards', async (req, res) => {
  try {
    if (!(KEY && TOKEN && BOARD)) return res.status(400).json({ error: 'Chưa cấu hình Trello' });
    const boards = [];
    for (const b of boardIds()) boards.push({ id: b, name: await getBoardName(b) });
    res.json({ boards });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// danh sách list của 1 board (mặc định board chính)
app.get('/api/lists', async (req, res) => {
  try {
    if (!(KEY && TOKEN && BOARD)) return res.status(400).json({ error: 'Chưa cấu hình Trello' });
    let board = req.query.board;
    if (!board || !boardIds().includes(board)) board = BOARD;
    const lists = await getLists(board);
    res.json({ board, lists });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Chẩn đoán cột UPLOAD: tổng card vs số tên khác nhau vs số đơn gốc + card trùng (nếu có)
app.get('/api/diag/upload', async (req, res) => {
  try {
    if (!(KEY && TOKEN && BOARD)) return res.status(400).json({ error: 'Chưa cấu hình Trello' });
    const out = [];
    for (const board of boardIds()) {
      const bname = await getBoardName(board);
      const lists = await getLists(board);
      const up = lists.find(l => l.name === UPLOAD_LIST) || lists.find(l => /upload/i.test(l.name));
      if (!up) { out.push({ board: bname, note: 'không có cột UPLOAD' }); continue; }
      const names = (await getCards(up.id, 'name')).map(c => (c.name || '').trim());
      const counts = {}; names.forEach(n => counts[n] = (counts[n] || 0) + 1);
      const dups = Object.entries(counts).filter(([k, v]) => v > 1).map(([k, v]) => ({ name: k, count: v }));
      const bases = new Set(names.map(n => n.replace(/-\d+$/, '')));
      out.push({
        board: bname, listName: up.name,
        totalCards: names.length,
        distinctNames: Object.keys(counts).length,
        distinctOrders: bases.size,
        duplicateExtraCards: dups.reduce((s, d) => s + d.count - 1, 0),
        duplicates: dups.slice(0, 50)
      });
    }
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// tập tên card đang có trên TẤT CẢ các cột của TẤT CẢ board + đã push trước đó.
// → đơn đã upload rồi dù đã kéo sang Done/cột khác vẫn nhận ra là "đã upload", không tạo trùng.
async function uploadedState() {
  const set = new Set();
  if (KEY && TOKEN && BOARD) {
    for (const board of boardIds()) {
      try {
        const lists = await getLists(board);
        const perList = await Promise.all(lists.map(l => getCards(l.id, 'name').catch(() => [])));
        perList.forEach(cards => cards.forEach(c => set.add((c.name || '').trim())));
      } catch (e) { /* lỗi đọc board này → bỏ qua */ }
    }
    try { (loadConfig().pushedOrders || []).forEach(n => set.add(n)); } catch (e) {}
  }
  return set;
}

// quét đơn Shopify theo ngày (xem trước) + đánh dấu đơn nào đã upload lên Trello (bất kỳ board nào)
app.get('/api/shopify/orders', async (req, res) => {
  try {
    if (!shopHasAuth()) return res.status(400).json({ error: 'Chưa cấu hình Shopify (SHOPIFY_STORE + token hoặc CLIENT_ID/SECRET)' });
    const date = req.query.date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return res.status(400).json({ error: 'date phải dạng YYYY-MM-DD' });
    const cards = await fetchCardsByDate(date);
    const uploaded = await uploadedState();
    const out = cards.map(c => Object.assign({}, c, { uploaded: uploaded.has(c.name) }));
    res.json({ date, total: out.length, uploadListName: UPLOAD_LIST, uploadedCount: out.filter(c => c.uploaded).length, cards: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- tạo card Trello (chạy nền để tránh timeout của gateway) ----------
const jobs = new Map(); // jobId -> trạng thái
function newJobId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

async function runPushJob(job, date, idList, names) {
  try {
    let cards = await fetchCardsByDate(date);
    if (Array.isArray(names) && names.length) {
      const want = new Set(names);
      cards = cards.filter(c => want.has(c.name)); // chỉ tạo các card người dùng chọn (đã bỏ card xoá)
    }
    const cfg = loadConfig();
    const known = new Set(cfg.pushedOrders || []);
    // Bỏ qua đơn đã có trên BẤT KỲ cột nào của cả 2 board (không chỉ cột UPLOAD) → không tạo trùng
    const existNames = await uploadedState();
    job.total = cards.length;
    for (const o of cards) {
      if (known.has(o.name) || existNames.has(o.name)) { job.skipped.push(o.name); job.done++; continue; }
      try {
        const card = await trelloPost('/cards', { idList, name: o.name, desc: o.desc, pos: 'top' });
        for (let i = 0; i < o.images.length; i++) {
          try { await trelloPost('/cards/' + card.id + '/attachments', { url: o.images[i], setCover: i === 0 ? 'true' : 'false' }); } catch (e) { /* ảnh lỗi thì bỏ qua */ }
        }
        known.add(o.name); existNames.add(o.name); job.created.push(o.name);
      } catch (e) { job.errors.push(o.name + ': ' + e.message); }
      job.done++;
    }
    cfg.pushedOrders = Array.from(known); saveConfig(cfg);
  } catch (e) {
    job.fatal = e.message;
  } finally {
    job.finished = true; job.finishedAt = Date.now();
  }
}

// bắt đầu tạo card → trả jobId ngay (không chờ xong)
app.post('/api/shopify/push', async (req, res) => {
  try {
    if (!(KEY && TOKEN && BOARD)) return res.status(400).json({ error: 'Chưa cấu hình Trello' });
    if (!shopHasAuth()) return res.status(400).json({ error: 'Chưa cấu hình Shopify' });
    const { date, names, board } = req.body || {};
    let { idList } = req.body || {};
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return res.status(400).json({ error: 'date phải dạng YYYY-MM-DD' });
    if (!idList) {
      const b = (board && boardIds().includes(board)) ? board : BOARD;
      const lists = await getLists(b);
      const up = lists.find(l => l.name === UPLOAD_LIST) || lists.find(l => /upload/i.test(l.name));
      if (!up) return res.status(400).json({ error: 'Không tìm thấy cột "' + UPLOAD_LIST + '" trên board đã chọn' });
      idList = up.id;
    }
    // dọn job cũ đã xong quá 10 phút
    for (const [id, j] of jobs) if (j.finished && Date.now() - (j.finishedAt || 0) > 10 * 60 * 1000) jobs.delete(id);
    const id = newJobId();
    const job = { id, date, total: 0, done: 0, created: [], skipped: [], errors: [], finished: false, startedAt: Date.now() };
    jobs.set(id, job);
    runPushJob(job, date, idList, names); // chạy nền, không await
    res.json({ jobId: id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// theo dõi tiến độ tạo card
app.get('/api/shopify/push/status', (req, res) => {
  const job = jobs.get(req.query.jobId);
  if (!job) return res.status(404).json({ error: 'Không tìm thấy tiến trình (có thể đã xong và bị dọn). Quét lại để kiểm tra.' });
  res.json({
    total: job.total, done: job.done,
    created: job.created, skipped: job.skipped, errors: job.errors,
    finished: job.finished, fatal: job.fatal || null
  });
});

// ---------- Chia đơn đều điểm cho các designer ----------
// Danh sách member (gộp 2 board theo tên, kèm id từng board để gán)
app.get('/api/members', async (req, res) => {
  try {
    if (!(KEY && TOKEN && BOARD)) return res.status(400).json({ error: 'Chưa cấu hình Trello' });
    const byName = {};
    for (const board of boardIds()) {
      const mem = await getMembers(board);
      for (const id in mem) {
        const name = mem[id];
        byName[name] = byName[name] || { name, boards: {} };
        byName[name].boards[board] = id;
      }
    }
    res.json({ members: Object.values(byName).sort((a, b) => a.name.localeCompare(b.name)) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Tính phương án chia: điểm nền (Done + card UPLOAD đã gán hôm nay) + chia card UPLOAD chưa gán cho đều TỔNG ngày
async function computeBalancePlan(date, peopleNames) {
  const tag = ddmm(date);
  // registry tên -> id theo board
  const registry = {};
  for (const board of boardIds()) {
    const mem = await getMembers(board);
    for (const id in mem) { const nm = mem[id]; (registry[nm] = registry[nm] || { name: nm, boards: {} }).boards[board] = id; }
  }
  const people = (peopleNames || []).filter(n => registry[n]).map(n => ({ name: n, boards: registry[n].boards, base: 0, add: 0, cards: [] }));
  if (people.length < 2) throw new Error('Cần chọn ít nhất 2 người (có trên board) để chia');
  const personByName = {}; people.forEach(p => personByName[p.name] = p);
  // map board -> {memberId: personName} (chỉ người được chọn)
  const idToPerson = {};
  for (const board of boardIds()) { idToPerson[board] = {}; people.forEach(p => { if (p.boards[board]) idToPerson[board][p.boards[board]] = p.name; }); }

  const cfg = loadConfig();
  const baseOrder = nm => String(nm || '').replace(/-\d+$/, ''); // "LC#15603-1" -> "LC#15603"
  const pool = [];        // card chưa gán, có nhãn → sẽ chia
  const orderOwner = {};  // mã đơn gốc -> tên người đã làm/đã gán (để giữ nguyên đơn cho 1 người)
  let noLabel = 0;        // card UPLOAD chưa gắn nhãn → bỏ qua
  for (const board of boardIds()) {
    const ctx = await buildContext(board);
    const L = ctx.labels;
    const prodLabelOf = c => (c.idLabels || []).find(id => { const l = L[id]; return l && l.name && !WORKFLOW_LABELS.has(l.name); });
    // Quy chuẩn mới: CHỈ tính điểm để chia từ cột UPLOAD ĐƠN HÔM NAY — không lấy nền từ Done/GEN DONE/cột khác.
    // UPLOAD
    const upList = ctx.lists.find(l => l.name === UPLOAD_LIST) || ctx.lists.find(l => /upload/i.test(l.name));
    if (upList) {
      (await getCards(upList.id, 'name,idMembers,idLabels')).forEach(c => {
        const lid = prodLabelOf(c);
        if (!lid) { noLabel++; return; }                 // chưa gắn nhãn → bỏ qua
        const pts = pointsFor(L[lid].name, cfg.overrides);
        const mids = c.idMembers || [];
        const assignedTo = mids.map(m => idToPerson[board][m]).find(Boolean);
        if (assignedTo) { personByName[assignedTo].base += pts; orderOwner[baseOrder(c.name)] = assignedTo; } // đã gán → nền + chủ đơn
        else if (mids.length === 0) pool.push({ board, cardId: c.id, name: c.name, points: pts }); // trống người → chia
        // gán cho người ngoài nhóm → không đụng
      });
    }
  }
  // Gom card chưa gán theo MÃ ĐƠN gốc: cả cụm (các sản phẩm cùng 1 đơn) về cùng 1 người
  const groupsMap = {};
  for (const card of pool) {
    const base = baseOrder(card.name);
    const g = (groupsMap[base] = groupsMap[base] || { base, cards: [], points: 0, boards: new Set() });
    g.cards.push(card); g.points += card.points; g.boards.add(card.board);
  }
  const groups = Object.values(groupsMap);
  const tot = p => p.base + p.add;
  const eligible = g => people.filter(p => [...g.boards].every(b => p.boards[b])); // member của mọi board cụm xuất hiện
  function assignGroup(g, p) {
    p.add += g.points;
    g.cards.forEach(c => { c.assignTo = p.name; c.memberId = p.boards[c.board]; p.cards.push(c); });
  }
  // 1) Cụm mà 1 sản phẩm của đơn đã có người làm/đã gán → ép cả cụm về đúng người đó (giữ nguyên đơn)
  const forced = [], free = [];
  for (const g of groups) {
    const owner = orderOwner[g.base];
    if (owner && personByName[owner] && eligible(g).includes(personByName[owner])) { g.owner = personByName[owner]; forced.push(g); }
    else free.push(g);
  }
  for (const g of forced) assignGroup(g, g.owner);
  // 2) Cụm còn lại: chia LPT theo TỔNG điểm cụm — cụm nặng chia trước, cho người có tổng thấp nhất
  free.sort((a, b) => b.points - a.points);
  for (const g of free) {
    const cand = eligible(g).sort((a, b) => tot(a) - tot(b));
    if (!cand.length) { g.cards.forEach(c => c.skipped = 'không ai là member của board'); continue; }
    assignGroup(g, cand[0]);
  }
  return {
    date, tag, noLabel,
    people: people.map(p => ({ name: p.name, base: round(p.base), add: round(p.add), total: round(p.base + p.add), count: p.cards.length })),
    assignments: pool.filter(c => c.assignTo).map(c => ({ board: c.board, cardId: c.cardId, name: c.name, points: c.points, assignTo: c.assignTo, memberId: c.memberId })),
    skipped: pool.filter(c => !c.assignTo).map(c => ({ name: c.name, reason: c.skipped || '?' }))
  };
}

// Xem trước (không gán)
app.post('/api/balance/preview', async (req, res) => {
  try {
    if (!(KEY && TOKEN && BOARD)) return res.status(400).json({ error: 'Chưa cấu hình Trello' });
    const { date, people } = req.body || {};
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return res.status(400).json({ error: 'date phải dạng YYYY-MM-DD' });
    res.json(await computeBalancePlan(date, people));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Áp dụng: tính lại plan rồi gán member (chạy nền)
async function runBalanceJob(job, date, people) {
  try {
    const plan = await computeBalancePlan(date, people);
    job.total = plan.assignments.length;
    job.people = plan.people;
    for (const a of plan.assignments) {
      try { await trelloPost('/cards/' + a.cardId + '/idMembers', { value: a.memberId }); job.created.push(a.name + ' → ' + a.assignTo); }
      catch (e) { job.errors.push(a.name + ': ' + e.message); }
      job.done++;
    }
  } catch (e) { job.fatal = e.message; } finally { job.finished = true; job.finishedAt = Date.now(); }
}

app.post('/api/balance/apply', async (req, res) => {
  try {
    if (!(KEY && TOKEN && BOARD)) return res.status(400).json({ error: 'Chưa cấu hình Trello' });
    const { date, people } = req.body || {};
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return res.status(400).json({ error: 'date phải dạng YYYY-MM-DD' });
    for (const [id, j] of jobs) if (j.finished && Date.now() - (j.finishedAt || 0) > 10 * 60 * 1000) jobs.delete(id);
    const id = newJobId();
    const job = { id, date, total: 0, done: 0, created: [], skipped: [], errors: [], finished: false, startedAt: Date.now() };
    jobs.set(id, job);
    runBalanceJob(job, date, people);
    res.json({ jobId: id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/balance/status', (req, res) => {
  const job = jobs.get(req.query.jobId);
  if (!job) return res.status(404).json({ error: 'Không tìm thấy tiến trình.' });
  res.json({ total: job.total, done: job.done, created: job.created, errors: job.errors, finished: job.finished, fatal: job.fatal || null, people: job.people || [] });
});

app.use(express.static(path.join(__dirname, 'public')));

app.listen(PORT, () => {
  console.log('OT Design server chạy ở cổng ' + PORT + (KEY && TOKEN && BOARD ? '' : '  (CHƯA cấu hình Trello)'));
});

// cron tự quét (chỉ để log/làm nóng cache; dữ liệu luôn lấy trực tiếp từ Trello khi mở web)
if (process.env.CRON_DAILY && KEY && TOKEN && BOARD) {
  cron.schedule(process.env.CRON_DAILY, async () => {
    try {
      const today = new Date().toISOString().slice(0, 10);
      const r = await reportDay(today);
      console.log('[cron] Quét ' + r.tag + ' xong:', r.rows.map(x => x.person + '=' + x.totalPts).join(', '));
      // quét Template (cả 2 board) xem có SKU mới
      const cfg = loadConfig();
      const tp = await getTemplateProductsAll();
      const known = new Set(Array.isArray(cfg.knownTemplate) ? cfg.knownTemplate : tp.products.map(p => p.name));
      const nw = tp.products.filter(p => !known.has(p.name)).map(p => p.name);
      console.log('[cron] Template: ' + tp.products.length + ' sản phẩm' + (nw.length ? ' · SKU MỚI (' + nw.length + '): ' + nw.join(' | ') : ' · không có SKU mới'));
    } catch (e) { console.error('[cron] lỗi:', e.message); }
  }, { timezone: process.env.TZ || 'Asia/Bangkok' });
  console.log('Cron tự quét bật:', process.env.CRON_DAILY);
}
