const crypto = require('crypto');

module.exports = function attachMarketplace({ app, pool, adminOnly }) {
  const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
  const ready = (async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS seller_profiles (
        id BIGSERIAL PRIMARY KEY,
        display_name TEXT NOT NULL,
        phone TEXT NOT NULL UNIQUE,
        about TEXT NOT NULL DEFAULT '',
        access_hash TEXT NOT NULL,
        verified BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS seller_id BIGINT REFERENCES seller_profiles(id) ON DELETE SET NULL');
    await pool.query("ALTER TABLE products ADD COLUMN IF NOT EXISTS moderation_status TEXT NOT NULL DEFAULT 'approved'");
    await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS discount_price BIGINT');
    await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS flash_ends_at TIMESTAMPTZ');
    await pool.query('ALTER TABLE products ADD COLUMN IF NOT EXISTS views INTEGER NOT NULL DEFAULT 0');
    await pool.query(`
      CREATE TABLE IF NOT EXISTS product_reviews (
        id BIGSERIAL PRIMARY KEY,
        product_id BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        reviewer_name TEXT NOT NULL,
        reviewer_phone TEXT NOT NULL,
        rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
        comment TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(product_id, reviewer_phone)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS market_devices (
        id BIGSERIAL PRIMARY KEY,
        phone TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS market_notifications (
        id BIGSERIAL PRIMARY KEY,
        phone TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        read_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS market_wallets (
        phone TEXT PRIMARY KEY,
        balance BIGINT NOT NULL DEFAULT 0 CHECK (balance >= 0),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS market_wallet_ledger (
        id BIGSERIAL PRIMARY KEY,
        phone TEXT NOT NULL,
        amount BIGINT NOT NULL,
        description TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS product_stories (
        id BIGSERIAL PRIMARY KEY,
        seller_id BIGINT NOT NULL REFERENCES seller_profiles(id) ON DELETE CASCADE,
        product_id BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        caption TEXT NOT NULL DEFAULT '',
        expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '24 hours',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS market_notifications_phone_idx ON market_notifications(phone, created_at DESC)');
    await pool.query('CREATE INDEX IF NOT EXISTS product_reviews_product_idx ON product_reviews(product_id, created_at DESC)');
  })();

  async function notify(phone, title, body) {
    if (!phone) return;
    await pool.query('INSERT INTO market_notifications(phone,title,body) VALUES($1,$2,$3)', [String(phone), String(title).slice(0,120), String(body).slice(0,500)]);
  }
  async function sellerAuth(req, res, next) {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (token.length < 32) return res.status(401).json({ error: 'ابتدا وارد پنل فروشنده شوید.' });
    try {
      const result = await pool.query('SELECT id,display_name,phone,about,verified FROM seller_profiles WHERE access_hash=$1', [hash(token)]);
      if (!result.rowCount) return res.status(401).json({ error: 'کلید پنل فروشنده معتبر نیست.' });
      req.seller = result.rows[0]; next();
    } catch { res.status(500).json({ error: 'بررسی دسترسی فروشنده انجام نشد.' }); }
  }
  app.post('/api/market/sellers/register', async (req, res) => {
    const name=String(req.body?.name||'').trim(), phone=String(req.body?.phone||'').replace(/\s/g,''), about=String(req.body?.about||'').trim();
    if(name.length<2||name.length>80||!/^\+?[0-9۰-۹٠-٩]{8,16}$/.test(phone)) return res.status(400).json({error:'نام و شماره تماس معتبر وارد کنید.'});
    const key=crypto.randomBytes(32).toString('hex');
    try {
      const r=await pool.query('INSERT INTO seller_profiles(display_name,phone,about,access_hash) VALUES($1,$2,$3,$4) RETURNING id,display_name,phone,verified',[name,phone,about.slice(0,500),hash(key)]);
      res.status(201).json({seller:r.rows[0],key});
    } catch(e) { if(e.code==='23505')return res.status(409).json({error:'برای این شماره قبلاً پنل فروشنده ساخته شده است.'}); res.status(500).json({error:'ساخت پنل فروشنده ممکن نشد.'}); }
  });
  app.post('/api/market/sellers/login', async (req,res) => {
    const phone=String(req.body?.phone||'').trim(), key=String(req.body?.key||'').trim();
    if(key.length<32)return res.status(400).json({error:'کلید فروشنده معتبر نیست.'});
    const r=await pool.query('SELECT id,display_name,phone,about,verified FROM seller_profiles WHERE phone=$1 AND access_hash=$2',[phone,hash(key)]);
    if(!r.rowCount)return res.status(401).json({error:'شماره یا کلید فروشنده اشتباه است.'});
    res.json({seller:r.rows[0]});
  });
  app.get('/api/market/sellers/me',sellerAuth,async(req,res)=>{
    const [p,o]=await Promise.all([
      pool.query('SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE moderation_status=$2)::int AS approved,COUNT(*) FILTER(WHERE moderation_status=$3)::int AS pending,COALESCE(SUM(views),0)::int AS views FROM products WHERE seller_id=$1',[req.seller.id,'approved','pending']),
      pool.query("SELECT COUNT(*)::int AS orders FROM orders o WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(o.items) i JOIN products p ON p.id=(i->>'id')::bigint WHERE p.seller_id=$1)",[req.seller.id])
    ]);
    res.json({seller:req.seller,stats:{...p.rows[0],orders:o.rows[0].orders}});
  });
  app.get('/api/market/sellers/products',sellerAuth,async(req,res)=>{
    const r=await pool.query('SELECT * FROM products WHERE seller_id=$1 ORDER BY created_at DESC',[req.seller.id]);res.json(r.rows);
  });
  app.post('/api/market/sellers/products',sellerAuth,async(req,res)=>{
    const d=req.body||{},title=String(d.title||'').trim(),price=Number(d.price),stock=Math.max(0,Math.min(100000,Number(d.stock)||0));
    if(title.length<2||title.length>160||!Number.isFinite(price)||price<0)return res.status(400).json({error:'نام و قیمت معتبر وارد کنید.'});
    const r=await pool.query("INSERT INTO products(title,price,category,image,description,stock,active,seller_id,moderation_status) VALUES($1,$2,$3,$4,$5,$6,FALSE,$7,'pending') RETURNING id,title,moderation_status",[title,price,String(d.category||'عمومی').slice(0,60),String(d.image||'').slice(0,2500000),String(d.description||'').slice(0,2000),stock,req.seller.id]);
    res.status(201).json(r.rows[0]);
  });
  app.get('/api/market/reviews/:id',async(req,res)=>{
    const r=await pool.query('SELECT reviewer_name,rating,comment,created_at FROM product_reviews WHERE product_id=$1 ORDER BY created_at DESC LIMIT 50',[req.params.id]);
    const a=await pool.query('SELECT COALESCE(AVG(rating),0)::numeric(3,2) AS average,COUNT(*)::int AS count FROM product_reviews WHERE product_id=$1',[req.params.id]);
    res.json({reviews:r.rows,...a.rows[0]});
  });
  app.post('/api/market/reviews/:id',async(req,res)=>{
    const name=String(req.body?.name||'').trim(),phone=String(req.body?.phone||'').trim(),rating=Number(req.body?.rating),comment=String(req.body?.comment||'').trim();
    if(name.length<2||phone.length<7||phone.length>30||!Number.isInteger(rating)||rating<1||rating>5||comment.length>1000)return res.status(400).json({error:'نام، شماره تماس، امتیاز و نظر معتبر لازم است.'});
    try{
      const r=await pool.query(`INSERT INTO product_reviews(product_id,reviewer_name,reviewer_phone,rating,comment) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(product_id,reviewer_phone) DO UPDATE SET reviewer_name=EXCLUDED.reviewer_name,rating=EXCLUDED.rating,comment=EXCLUDED.comment,created_at=NOW()
        RETURNING reviewer_name,rating,comment,created_at`,[req.params.id,name,phone,rating,comment]);
      res.status(201).json(r.rows[0]);
    }catch(e){res.status(400).json({error:'ثبت نظر ممکن نشد؛ محصول را بررسی کنید.'});}
  });
  app.get('/api/market/stories',async(req,res)=>{
    const r=await pool.query(`SELECT s.id,s.caption,s.expires_at,p.id AS product_id,p.title,p.image,p.price,sp.display_name AS seller_name,sp.verified
      FROM product_stories s JOIN products p ON p.id=s.product_id JOIN seller_profiles sp ON sp.id=s.seller_id
      WHERE s.expires_at>NOW() AND p.active=TRUE AND p.moderation_status='approved'
      ORDER BY s.created_at DESC LIMIT 40`);res.json(r.rows);
  });
  app.post('/api/market/stories',sellerAuth,async(req,res)=>{
    const productId=String(req.body?.productId||''),caption=String(req.body?.caption||'').trim();
    const p=await pool.query("SELECT id FROM products WHERE id=$1 AND seller_id=$2 AND active=TRUE AND moderation_status='approved'",[productId,req.seller.id]);
    if(!p.rowCount)return res.status(404).json({error:'محصول فعال تأییدشده‌ای برای استوری پیدا نشد.'});
    const r=await pool.query('INSERT INTO product_stories(seller_id,product_id,caption) VALUES($1,$2,$3) RETURNING id,expires_at',[req.seller.id,productId,caption.slice(0,180)]);res.status(201).json(r.rows[0]);
  });
  app.post('/api/market/devices',async(req,res)=>{
    const phone=String(req.body?.phone||'').trim(),token=String(req.body?.token||'').trim();
    if(phone.length<7||phone.length>30||token.length<32)return res.status(400).json({error:'اطلاعات دستگاه معتبر نیست.'});
    await pool.query('INSERT INTO market_devices(phone,token_hash) VALUES($1,$2) ON CONFLICT(token_hash) DO UPDATE SET phone=EXCLUDED.phone',[phone,hash(token)]);
    res.json({ok:true});
  });
  app.get('/api/market/notifications',async(req,res)=>{
    const token=String(req.headers.authorization||'').replace(/^Bearer\s+/i,'');
    if(token.length<32)return res.status(401).json({error:'دسترسی اعلان‌ها معتبر نیست.'});
    const d=await pool.query('SELECT phone FROM market_devices WHERE token_hash=$1',[hash(token)]);
    if(!d.rowCount)return res.status(401).json({error:'این دستگاه ثبت نشده است.'});
    const r=await pool.query('SELECT id,title,body,read_at,created_at FROM market_notifications WHERE phone=$1 ORDER BY created_at DESC LIMIT 50',[d.rows[0].phone]);res.json(r.rows);
  });
  app.patch('/api/market/notifications/:id/read',async(req,res)=>{
    const token=String(req.headers.authorization||'').replace(/^Bearer\s+/i,'');
    const d=await pool.query('SELECT phone FROM market_devices WHERE token_hash=$1',[hash(token)]);
    if(!d.rowCount)return res.status(401).json({error:'دسترسی اعلان‌ها معتبر نیست.'});
    const r=await pool.query('UPDATE market_notifications SET read_at=NOW() WHERE id=$1 AND phone=$2 RETURNING id',[req.params.id,d.rows[0].phone]);
    if(!r.rowCount)return res.status(404).json({error:'اعلان پیدا نشد.'});res.json({ok:true});
  });
  app.post('/api/market/wallet/open',async(req,res)=>{
    const phone=String(req.body?.phone||'').trim(),token=String(req.body?.token||'').trim();
    if(phone.length<7||phone.length>30||token.length<32)return res.status(400).json({error:'شماره تماس و کلید کیف پول معتبر نیست.'});
    await pool.query('INSERT INTO market_wallets(phone) VALUES($1) ON CONFLICT(phone) DO NOTHING',[phone]);
    await pool.query('INSERT INTO market_devices(phone,token_hash) VALUES($1,$2) ON CONFLICT(token_hash) DO UPDATE SET phone=EXCLUDED.phone',[phone,hash(token)]);
    res.json({ok:true});
  });
  app.get('/api/market/wallet',async(req,res)=>{
    const token=String(req.headers.authorization||'').replace(/^Bearer\s+/i,'');
    const d=await pool.query('SELECT phone FROM market_devices WHERE token_hash=$1',[hash(token)]);
    if(!d.rowCount)return res.status(401).json({error:'ابتدا کیف پول را فعال کنید.'});
    const [w,l]=await Promise.all([pool.query('SELECT balance FROM market_wallets WHERE phone=$1',[d.rows[0].phone]),pool.query('SELECT amount,description,created_at FROM market_wallet_ledger WHERE phone=$1 ORDER BY created_at DESC LIMIT 30',[d.rows[0].phone])]);
    res.json({balance:Number(w.rows[0]?.balance||0),transactions:l.rows});
  });
  app.post('/api/admin/market/wallet-adjust',adminOnly,async(req,res)=>{
    const phone=String(req.body?.phone||'').trim(),amount=Number(req.body?.amount),description=String(req.body?.description||'تغییر اعتبار توسط مدیر').trim();
    if(phone.length<7||!Number.isSafeInteger(amount)||amount===0||Math.abs(amount)>1000000000)return res.status(400).json({error:'شماره و مبلغ معتبر لازم است.'});
    const c=await pool.connect();try{await c.query('BEGIN');await c.query('INSERT INTO market_wallets(phone) VALUES($1) ON CONFLICT(phone) DO NOTHING',[phone]);const w=await c.query('UPDATE market_wallets SET balance=balance+$1,updated_at=NOW() WHERE phone=$2 AND balance+$1>=0 RETURNING balance',[amount,phone]);if(!w.rowCount)throw Error('موجودی کیف پول نمی‌تواند منفی شود.');await c.query('INSERT INTO market_wallet_ledger(phone,amount,description) VALUES($1,$2,$3)',[phone,amount,description.slice(0,180)]);await c.query('COMMIT');res.json({ok:true,balance:Number(w.rows[0].balance)});}catch(e){await c.query('ROLLBACK');res.status(400).json({error:e.message});}finally{c.release();}
  });
  app.get('/api/admin/market/sellers',adminOnly,async(req,res)=>{const r=await pool.query('SELECT id,display_name,phone,about,verified,created_at FROM seller_profiles ORDER BY created_at DESC');res.json(r.rows);});
  app.patch('/api/admin/market/sellers/:id',adminOnly,async(req,res)=>{
    const verified=!!req.body?.verified;const r=await pool.query('UPDATE seller_profiles SET verified=$1 WHERE id=$2 RETURNING id,display_name,phone,verified',[verified,req.params.id]);if(!r.rowCount)return res.status(404).json({error:'فروشنده پیدا نشد.'});await notify(r.rows[0].phone,'وضعیت فروشنده',verified?'حساب فروشندگی شما تأیید شد.':'نشان تأیید فروشندگی شما برداشته شد.');res.json(r.rows[0]);
  });
  app.patch('/api/admin/market/products/:id/flash',adminOnly,async(req,res)=>{
    const discount=req.body?.discountPrice===null||req.body?.discountPrice===''?null:Number(req.body.discountPrice);
    const ends=req.body?.flashEndsAt?new Date(req.body.flashEndsAt):null;
    const product=await pool.query('SELECT price FROM products WHERE id=$1',[req.params.id]);
    if(!product.rowCount)return res.status(404).json({error:'محصول پیدا نشد.'});
    if(discount!==null&&(!Number.isSafeInteger(discount)||discount<=0||discount>=Number(product.rows[0].price)||!ends||Number.isNaN(ends.getTime())||ends<=new Date()))return res.status(400).json({error:'قیمت تخفیف باید کمتر از قیمت اصلی و تاریخ پایان در آینده باشد.'});
    const r=await pool.query('UPDATE products SET discount_price=$1,flash_ends_at=$2 WHERE id=$3 RETURNING id,title,discount_price,flash_ends_at',[discount,discount===null?null:ends,req.params.id]);res.json(r.rows[0]);
  });
  app.get('/api/admin/market/pending',adminOnly,async(req,res)=>{const r=await pool.query("SELECT p.*,s.display_name AS seller_name,s.phone AS seller_phone FROM products p LEFT JOIN seller_profiles s ON s.id=p.seller_id WHERE p.moderation_status='pending' ORDER BY p.created_at");res.json(r.rows);});
  app.patch('/api/admin/market/products/:id',adminOnly,async(req,res)=>{
    const status=req.body?.status;if(!['approved','rejected'].includes(status))return res.status(400).json({error:'وضعیت بررسی معتبر نیست.'});
    const r=await pool.query('UPDATE products SET moderation_status=$1,active=$2 WHERE id=$3 RETURNING id,title,seller_id',[status,status==='approved',req.params.id]);if(!r.rowCount)return res.status(404).json({error:'آگهی پیدا نشد.'});if(r.rows[0].seller_id){const s=await pool.query('SELECT phone FROM seller_profiles WHERE id=$1',[r.rows[0].seller_id]);if(s.rowCount)await notify(s.rows[0].phone,'نتیجه بررسی آگهی',status==='approved'?'آگهی شما تأیید و منتشر شد.':'آگهی شما تأیید نشد. برای اصلاح آن به پنل فروشنده مراجعه کنید.');}res.json(r.rows[0]);
  });
  app.post('/api/market/products/:id/view',async(req,res)=>{const r=await pool.query('UPDATE products SET views=views+1 WHERE id=$1 AND active=TRUE',[req.params.id]);res.json({ok:!!r.rowCount});});
  app.get('/api/market/flash-sales',async(req,res)=>{const r=await pool.query("SELECT id,title,price,discount_price,flash_ends_at,image FROM products WHERE active=TRUE AND moderation_status='approved' AND discount_price>0 AND discount_price<price AND flash_ends_at>NOW() ORDER BY flash_ends_at LIMIT 12");res.json(r.rows);});
  return { ready, notify };
};
