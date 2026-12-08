const express = require('express');
const { Pool } = require('pg');
const crypto = require('crypto');
const path = require('path');
const app = express();
const PORT = process.env.PORT || 10000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const SESSION_SECRET = process.env.SESSION_SECRET;
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_URL && !process.env.DATABASE_URL.includes('localhost') ? { rejectUnauthorized: false } : false });
app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));
function sign(value) { return crypto.createHmac('sha256', SESSION_SECRET || 'missing-secret').update(value).digest('hex'); }
function adminOnly(req, res, next) {
  const token = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith('bz_admin='));
  if (!token) return res.status(401).json({ error: 'برای ادامه وارد پنل شوید.' });
  const raw = decodeURIComponent(token.slice(9)), parts = raw.split('.');
  if (parts.length !== 2 || parts[1] !== sign(parts[0]) || Number(parts[0]) < Date.now()) return res.status(401).json({ error: 'نشست شما منقضی شده است.' });
  next();
}
require('./monitoring')({ app, pool, adminOnly });
const messagingReady = require('./messaging')({ app, pool, adminOnly });
let marketplace;

async function init() {
  await pool.query("CREATE TABLE IF NOT EXISTS products (id BIGSERIAL PRIMARY KEY, title TEXT NOT NULL, price BIGINT NOT NULL DEFAULT 0, category TEXT NOT NULL DEFAULT 'عمومی', image TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', stock INTEGER NOT NULL DEFAULT 0, active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE TABLE IF NOT EXISTS orders (id BIGSERIAL PRIMARY KEY, customer TEXT NOT NULL, phone TEXT NOT NULL, address TEXT NOT NULL, items JSONB NOT NULL, total BIGINT NOT NULL, status TEXT NOT NULL DEFAULT 'جدید', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE TABLE IF NOT EXISTS site_meta (id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1), database_created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), alert_email TEXT NOT NULL DEFAULT 'ariankolivand@gmail.com')");
  await pool.query("ALTER TABLE site_meta ADD COLUMN IF NOT EXISTS alert_email TEXT NOT NULL DEFAULT 'ariankolivand@gmail.com'");
  await pool.query('CREATE TABLE IF NOT EXISTS email_alert_log (alert_key TEXT PRIMARY KEY, sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
  await pool.query('INSERT INTO site_meta(id) VALUES(1) ON CONFLICT (id) DO NOTHING');
  await messagingReady;
  marketplace = require('./marketplace')({ app, pool, adminOnly });
  await marketplace.ready;
}
async function sendExpiryAlerts() {
  if (!process.env.RESEND_API_KEY || !process.env.RESEND_FROM_EMAIL) return;
  try {
    const { rows } = await pool.query("SELECT alert_email, database_created_at + INTERVAL '30 days' AS expires_at FROM site_meta WHERE id=1");
    if (!rows.length) return;
    const { alert_email, expires_at } = rows[0];
    const remaining = new Date(expires_at).getTime() - Date.now();
    const key = remaining <= 0 ? 'expired' : remaining <= 7*86400000 ? '7day' : null;
    if (!key) return;
    const exists = await pool.query('SELECT 1 FROM email_alert_log WHERE alert_key=$1',[key]);
    if (exists.rowCount) return;
    const expired = key === 'expired';
    const subject = expired ? 'هشدار بازارینو: مهلت دیتابیس به پایان رسید' : 'هشدار بازارینو: کمتر از ۷ روز تا پایان مهلت دیتابیس';
    const message = expired
      ? 'مهلت دیتابیس رایگان بازارینو به پایان رسیده است. لطفاً فوراً وضعیت دیتابیس و امکان دسترسی به اطلاعات را بررسی کنید و به آرین اطلاع دهید.'
      : 'کمتر از ۷ روز تا پایان مهلت دیتابیس رایگان بازارینو باقی مانده است. برای تهیه نسخه پشتیبان و انتقال دیتابیس اقدام کنید.';
    const response = await fetch('https://api.resend.com/emails', {
      method:'POST',
      headers:{'Authorization':'Bearer '+process.env.RESEND_API_KEY,'Content-Type':'application/json'},
      body:JSON.stringify({from:process.env.RESEND_FROM_EMAIL,to:[alert_email],subject,text:message})
    });
    if (!response.ok) throw new Error('Email provider returned '+response.status+': '+(await response.text()).slice(0,300));
    await pool.query('INSERT INTO email_alert_log(alert_key) VALUES($1) ON CONFLICT DO NOTHING',[key]);
    console.log('Database expiry alert sent:',key);
  } catch (error) { console.error('Database expiry alert failed:',error.message); }
}

app.get('/api/health', async (req,res) => { try { await pool.query('SELECT 1'); res.json({ok:true,service:'bazarino'}); } catch(e) { res.status(503).json({ok:false}); } });
app.get('/api/products', async (req,res) => { try { const {rows}=await pool.query("SELECT p.*,s.display_name AS seller_name,COALESCE(s.verified,FALSE) AS seller_verified FROM products p LEFT JOIN seller_profiles s ON s.id=p.seller_id WHERE p.active=TRUE AND p.moderation_status='approved' ORDER BY p.created_at DESC"); res.json(rows); } catch(e) { res.status(500).json({error:'خطا در دریافت محصولات'}); } });
app.post('/api/orders', async (req,res) => {
  const {customer,phone,address,items}=req.body||{};
  if (!customer||!phone||!address||!Array.isArray(items)||!items.length) return res.status(400).json({error:'اطلاعات سفارش کامل نیست.'});
  const client=await pool.connect();
  try {
    await client.query('BEGIN'); let total=0; const clean=[];
    for (const item of items) {
      const q=Math.max(1,Math.min(20,Number(item.quantity)||1));
      const p=await client.query('SELECT id,title,price,discount_price,flash_ends_at,stock FROM products WHERE id=$1 AND active=TRUE AND moderation_status=\'approved\' FOR UPDATE',[item.id]);
      if (!p.rowCount||p.rows[0].stock<q) throw new Error('موجودی یکی از محصولات کافی نیست.');
      const product=p.rows[0]; const unitPrice=product.discount_price&&product.flash_ends_at&&new Date(product.flash_ends_at)>new Date()?Math.min(Number(product.price),Number(product.discount_price)):Number(product.price); total+=unitPrice*q; clean.push({id:product.id,title:product.title,price:unitPrice,quantity:q});
      await client.query('UPDATE products SET stock=stock-$1 WHERE id=$2',[q,item.id]);
    }
    const result=await client.query('INSERT INTO orders(customer,phone,address,items,total) VALUES($1,$2,$3,$4,$5) RETURNING id',[customer,phone,address,JSON.stringify(clean),total]);
    await client.query('COMMIT'); try { await marketplace.notify(phone,'سفارش ثبت شد','سفارش شماره '+result.rows[0].id+' با موفقیت ثبت شد.'); } catch (noticeError) { console.error('Order notification failed:',noticeError.message); } res.status(201).json({ok:true,orderId:result.rows[0].id,total});
  } catch(e) { await client.query('ROLLBACK'); res.status(400).json({error:e.message||'ثبت سفارش انجام نشد.'}); } finally { client.release(); }
});
app.get('/api/orders/track',async(req,res)=>{
  const digits=value=>String(value||'').replace(/[۰-۹]/g,ch=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(ch))).replace(/[٠-٩]/g,ch=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(ch))).replace(/[^0-9]/g,'');
  const id=digits(req.query.id),phone=digits(req.query.phone);
  if(!/^\d{1,18}$/.test(id)||phone.length<7||phone.length>15)return res.status(400).json({error:'شماره سفارش و شماره تماس معتبر وارد کنید.'});
  try{
    const {rows}=await pool.query("SELECT id,status,created_at,items,total FROM orders WHERE id=$1 AND regexp_replace(phone, '[^0-9]', '', 'g')=$2",[id,phone]);
    if(!rows.length)return res.status(404).json({error:'سفارشی با این شماره و تلفن پیدا نشد.'});
    const o=rows[0];res.json({id:o.id,status:o.status,createdAt:o.created_at,total:Number(o.total),items:o.items});
  }catch(e){res.status(500).json({error:'پیگیری سفارش در حال حاضر ممکن نیست.'});}
});
app.post('/api/admin/login',(req,res)=>{
  if(!ADMIN_PASSWORD||!SESSION_SECRET) return res.status(503).json({error:'تنظیمات ورود مدیر در سرور کامل نشده است.'});
  if(!req.body||req.body.password!==ADMIN_PASSWORD) return res.status(401).json({error:'رمز عبور نادرست است.'});
  const expires=String(Date.now()+8*60*60*1000);
  res.setHeader('Set-Cookie','bz_admin='+encodeURIComponent(expires+'.'+sign(expires))+'; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=28800'); res.json({ok:true});
});
app.post('/api/admin/logout',(req,res)=>{res.setHeader('Set-Cookie','bz_admin=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0');res.json({ok:true});});
app.get('/api/admin/summary',adminOnly,async(req,res)=>{
  const [p,o,s,m]=await Promise.all([pool.query('SELECT COUNT(*)::int AS n FROM products'),pool.query('SELECT COUNT(*)::int AS n FROM orders'),pool.query('SELECT COALESCE(SUM(total),0)::bigint AS n FROM orders WHERE status <> $1',['لغو شده']),pool.query('SELECT database_created_at, database_created_at + INTERVAL \'30 days\' AS expires_at FROM site_meta WHERE id=1')]);
  const meta=m.rows[0];
  res.json({products:p.rows[0].n,orders:o.rows[0].n,revenue:Number(s.rows[0].n),databaseCreatedAt:meta.database_created_at,databaseExpiresAt:meta.expires_at});
});
app.get('/api/admin/settings',adminOnly,async(req,res)=>{const {rows}=await pool.query('SELECT alert_email FROM site_meta WHERE id=1');res.json({alertEmail:rows[0].alert_email});});
app.put('/api/admin/settings',adminOnly,async(req,res)=>{const email=String(req.body.alertEmail||'').trim();if(email.length>254||email.split('@').length!==2||!email.split('@')[1].includes('.')||email.includes(' '))return res.status(400).json({error:'ایمیل معتبر وارد کنید.'});const {rows}=await pool.query('UPDATE site_meta SET alert_email=$1 WHERE id=1 RETURNING alert_email',[email]);res.json({ok:true,alertEmail:rows[0].alert_email});});
app.get('/api/admin/products',adminOnly,async(req,res)=>{const {rows}=await pool.query('SELECT * FROM products ORDER BY created_at DESC');res.json(rows);});
app.post('/api/admin/products',adminOnly,async(req,res)=>{
  const {title,price,category,image,description,stock,active}=req.body||{};
  if(!title||!Number.isFinite(Number(price))||Number(price)<0)return res.status(400).json({error:'نام و قیمت معتبر لازم است.'});
  const {rows}=await pool.query('INSERT INTO products(title,price,category,image,description,stock,active) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *',[title,price,category||'عمومی',image||'',description||'',Math.max(0,Number(stock)||0),active!==false]);res.status(201).json(rows[0]);
});
app.put('/api/admin/products/:id',adminOnly,async(req,res)=>{
  const {title,price,category,image,description,stock,active}=req.body||{};
  if(!title||!Number.isFinite(Number(price))||Number(price)<0)return res.status(400).json({error:'نام و قیمت معتبر لازم است.'});
  const {rows}=await pool.query('UPDATE products SET title=$1,price=$2,category=$3,image=$4,description=$5,stock=$6,active=$7 WHERE id=$8 RETURNING *',[title,price,category||'عمومی',image||'',description||'',Math.max(0,Number(stock)||0),active!==false,req.params.id]);
  if(!rows.length)return res.status(404).json({error:'محصول پیدا نشد.'});res.json(rows[0]);
});
app.delete('/api/admin/products/:id',adminOnly,async(req,res)=>{await pool.query('DELETE FROM products WHERE id=$1',[req.params.id]);res.json({ok:true});});
app.get('/api/admin/orders',adminOnly,async(req,res)=>{const {rows}=await pool.query('SELECT * FROM orders ORDER BY created_at DESC');res.json(rows);});
app.patch('/api/admin/orders/:id',adminOnly,async(req,res)=>{
  const allowed=['در حال آماده‌سازی','ارسال شده','تحویل شده','لغو شده'];
  if(!allowed.includes(req.body.status))return res.status(400).json({error:'وضعیت سفارش معتبر نیست.'});
  const {rows}=await pool.query('UPDATE orders SET status=$1 WHERE id=$2 RETURNING *',[req.body.status,req.params.id]);
  if(!rows.length)return res.status(404).json({error:'سفارش پیدا نشد.'}); try { await marketplace.notify(rows[0].phone,'تغییر وضعیت سفارش','وضعیت سفارش شماره '+rows[0].id+' به «'+rows[0].status+'» تغییر کرد.'); } catch (noticeError) { console.error('Status notification failed:',noticeError.message); } res.json(rows[0]);
});
app.get('/admin',(req,res)=>res.sendFile(path.join(__dirname,'public','admin.html')));
app.get('*',(req,res)=>res.sendFile(path.join(__dirname,'public','index.html')));
init().then(()=>{app.listen(PORT,'0.0.0.0',()=>console.log('Bazaarino listening on '+PORT));sendExpiryAlerts();setInterval(sendExpiryAlerts,6*60*60*1000);}).catch(e=>{console.error('Database init failed',e);process.exit(1);});
