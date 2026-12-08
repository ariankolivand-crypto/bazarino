const crypto = require('crypto');

module.exports = function attachMessaging({ app, pool, adminOnly }) {
  const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
  async function init() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS conversations (
        id BIGSERIAL PRIMARY KEY,
        product_id BIGINT,
        product_title TEXT NOT NULL,
        buyer_name TEXT NOT NULL,
        buyer_phone TEXT NOT NULL,
        access_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS conversation_messages (
        id BIGSERIAL PRIMARY KEY,
        conversation_id BIGINT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        sender TEXT NOT NULL CHECK (sender IN ('buyer','seller')),
        body TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query('CREATE INDEX IF NOT EXISTS conversation_messages_conversation_idx ON conversation_messages(conversation_id, created_at)');
  }
  function buyerAuth(req,res,next) {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i,'');
    if (!token || token.length < 32) return res.status(401).json({error:'دسترسی گفت‌وگو معتبر نیست.'});
    req.chatTokenHash = hash(token);
    next();
  }
  app.post('/api/conversations', async (req,res) => {
    try {
      const {productId,productTitle,name,phone,message} = req.body || {};
      if (!String(productTitle||'').trim() || !String(name||'').trim() || !String(phone||'').trim() || !String(message||'').trim()) return res.status(400).json({error:'همه فیلدها را کامل کن.'});
      if (String(message).trim().length > 1500 || String(name).length > 80 || String(phone).length > 30) return res.status(400).json({error:'طول اطلاعات واردشده بیش از حد مجاز است.'});
      const token = crypto.randomBytes(32).toString('hex');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const c = await client.query('INSERT INTO conversations(product_id,product_title,buyer_name,buyer_phone,access_hash) VALUES($1,$2,$3,$4,$5) RETURNING id',[productId || null,String(productTitle).trim().slice(0,200),String(name).trim(),String(phone).trim(),hash(token)]);
        await client.query('INSERT INTO conversation_messages(conversation_id,sender,body) VALUES($1,$2,$3)',[c.rows[0].id,'buyer',String(message).trim()]);
        await client.query('COMMIT');
        res.status(201).json({ok:true,id:c.rows[0].id,token});
      } catch(e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    } catch(e) { console.error('Create conversation failed:',e.message); res.status(500).json({error:'ساخت گفت‌وگو انجام نشد.'}); }
  });
  app.get('/api/conversations/:id', buyerAuth, async (req,res) => {
    try {
      const c = await pool.query('SELECT id,product_title,status,created_at FROM conversations WHERE id=$1 AND access_hash=$2',[req.params.id,req.chatTokenHash]);
      if (!c.rowCount) return res.status(404).json({error:'گفت‌وگو پیدا نشد.'});
      const m = await pool.query('SELECT id,sender,body,created_at FROM conversation_messages WHERE conversation_id=$1 ORDER BY created_at ASC',[req.params.id]);
      res.json({conversation:c.rows[0],messages:m.rows});
    } catch(e) { res.status(500).json({error:'دریافت پیام‌ها ممکن نشد.'}); }
  });
  app.post('/api/conversations/:id/messages', buyerAuth, async (req,res) => {
    const body = String(req.body?.message || '').trim();
    if (!body || body.length > 1500) return res.status(400).json({error:'پیام باید بین ۱ تا ۱۵۰۰ نویسه باشد.'});
    try {
      const c = await pool.query('SELECT id FROM conversations WHERE id=$1 AND access_hash=$2 AND status=$3',[req.params.id,req.chatTokenHash,'open']);
      if (!c.rowCount) return res.status(404).json({error:'گفت‌وگوی فعال پیدا نشد.'});
      const m = await pool.query("INSERT INTO conversation_messages(conversation_id,sender,body) VALUES($1,'buyer',$2) RETURNING id,sender,body,created_at",[req.params.id,body]);
      await pool.query('UPDATE conversations SET updated_at=NOW() WHERE id=$1',[req.params.id]);
      res.status(201).json(m.rows[0]);
    } catch(e) { res.status(500).json({error:'ارسال پیام ممکن نشد.'}); }
  });
  app.get('/api/admin/conversations', adminOnly, async (req,res) => {
    try {
      const {rows}=await pool.query(`
        SELECT c.id,c.product_title,c.buyer_name,c.buyer_phone,c.status,c.created_at,c.updated_at,
          (SELECT body FROM conversation_messages m WHERE m.conversation_id=c.id ORDER BY m.created_at DESC LIMIT 1) AS last_message,
          (SELECT sender FROM conversation_messages m WHERE m.conversation_id=c.id ORDER BY m.created_at DESC LIMIT 1) AS last_sender
        FROM conversations c ORDER BY c.updated_at DESC LIMIT 200
      `);
      res.json(rows);
    } catch(e) { res.status(500).json({error:'دریافت صندوق پیام‌ها ممکن نشد.'}); }
  });
  app.get('/api/admin/conversations/:id', adminOnly, async (req,res) => {
    try {
      const c=await pool.query('SELECT id,product_title,buyer_name,buyer_phone,status FROM conversations WHERE id=$1',[req.params.id]);
      if(!c.rowCount)return res.status(404).json({error:'گفت‌وگو پیدا نشد.'});
      const m=await pool.query('SELECT id,sender,body,created_at FROM conversation_messages WHERE conversation_id=$1 ORDER BY created_at ASC',[req.params.id]);
      res.json({conversation:c.rows[0],messages:m.rows});
    } catch(e) { res.status(500).json({error:'دریافت پیام‌ها ممکن نشد.'}); }
  });
  app.post('/api/admin/conversations/:id/messages', adminOnly, async (req,res) => {
    const body=String(req.body?.message||'').trim();
    if(!body||body.length>1500)return res.status(400).json({error:'پیام باید بین ۱ تا ۱۵۰۰ نویسه باشد.'});
    try {
      const c=await pool.query('SELECT id FROM conversations WHERE id=$1',[req.params.id]);
      if(!c.rowCount)return res.status(404).json({error:'گفت‌وگو پیدا نشد.'});
      const m=await pool.query("INSERT INTO conversation_messages(conversation_id,sender,body) VALUES($1,'seller',$2) RETURNING id,sender,body,created_at",[req.params.id,body]);
      await pool.query("UPDATE conversations SET updated_at=NOW() WHERE id=$1",[req.params.id]);
      res.status(201).json(m.rows[0]);
    } catch(e) { res.status(500).json({error:'ارسال پاسخ ممکن نشد.'}); }
  });
  app.patch('/api/admin/conversations/:id', adminOnly, async (req,res) => {
    const status=req.body?.status;
    if(!['open','closed'].includes(status))return res.status(400).json({error:'وضعیت نامعتبر است.'});
    const r=await pool.query('UPDATE conversations SET status=$1,updated_at=NOW() WHERE id=$2 RETURNING id,status',[status,req.params.id]);
    if(!r.rowCount)return res.status(404).json({error:'گفت‌وگو پیدا نشد.'});
    res.json(r.rows[0]);
  });
  init().catch(e=>console.error('Messaging schema init failed:',e.message));
};
