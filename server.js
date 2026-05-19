import express from 'express';
import cors from 'cors';
import multer from 'multer';
import { createClient } from '@supabase/supabase-js';
import { v4 as uuidv4 } from 'uuid';
import dotenv from 'dotenv';
import https from 'https';

dotenv.config();

const app = express();
const upload = multer({ storage: multer.memoryStorage() });

const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

app.use(cors({ origin: '*', credentials: true }));
app.use(express.json());

// ── AUTH MIDDLEWARE ──
async function requireAuth(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'No token' });
  const { data: { user }, error } = await supabaseAdmin.auth.getUser(token);
  if (error || !user) return res.status(401).json({ error: 'Invalid token' });
  req.user = user;
  next();
}

// ── SIGN UP ──
app.post('/auth/signup', async (req, res) => {
  const { email, password, username, full_name, role = 'buyer' } = req.body;
  const { data, error } = await supabaseAdmin.auth.admin.createUser({
    email, password, email_confirm: true,
    user_metadata: { username, full_name, role }
  });
  if (error) return res.status(400).json({ error: error.message });
  res.json({ message: 'Account created!', user: data.user });
});

// ── SIGN IN ──
app.post('/auth/signin', async (req, res) => {
  const { email, password } = req.body;
  const { data, error } = await supabaseAdmin.auth.signInWithPassword({ email, password });
  if (error) return res.status(401).json({ error: 'Invalid credentials' });
  const { data: profile } = await supabaseAdmin
    .from('profiles').select('*').eq('id', data.user.id).single();
  res.json({ access_token: data.session.access_token, user: { ...data.user, profile } });
});

// ── GET ME ──
app.get('/auth/me', requireAuth, async (req, res) => {
  const { data: profile } = await supabaseAdmin
    .from('profiles').select('*').eq('id', req.user.id).single();
  res.json({ user: req.user, profile });
});

// ── GET PRODUCTS ──
app.get('/products', async (req, res) => {
  const { category, search, sort = 'newest', limit = 20, offset = 0 } = req.query;
  let query = supabaseAdmin
    .from('products')
    .select('*, seller:profiles(id, username, full_name)')
    .eq('published', true)
    .range(Number(offset), Number(offset) + Number(limit) - 1);
  if (category && category !== 'all') query = query.eq('category', category);
  if (search) query = query.ilike('name', `%${search}%`);
  if (sort === 'newest') query = query.order('created_at', { ascending: false });
  if (sort === 'popular') query = query.order('sales_count', { ascending: false });
  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json({ products: data });
});

// ── GET SINGLE PRODUCT ──
app.get('/products/:id', async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('products')
    .select('*, seller:profiles(id, username, full_name)')
    .eq('id', req.params.id).single();
  if (error) return res.status(404).json({ error: 'Not found' });
  res.json(data);
});

// ── CREATE PRODUCT ──
app.post('/products', requireAuth,
  upload.fields([{ name: 'file', maxCount: 1 }, { name: 'thumbnail', maxCount: 1 }]),
  async (req, res) => {
    const { name, description, category, price, icon, badge } = req.body;
    const productId = uuidv4();
    let file_url = null, thumbnail_url = null;

    if (req.files?.file?.[0]) {
      const f = req.files.file[0];
      const path = `${req.user.id}/${productId}/${f.originalname}`;
      await supabaseAdmin.storage.from('product-files').upload(path, f.buffer, { contentType: f.mimetype });
      file_url = path;
    }

    if (req.files?.thumbnail?.[0]) {
      const t = req.files.thumbnail[0];
      const path = `${req.user.id}/${productId}/thumb_${t.originalname}`;
      await supabaseAdmin.storage.from('thumbnails').upload(path, t.buffer, { contentType: t.mimetype });
      const { data: urlData } = supabaseAdmin.storage.from('thumbnails').getPublicUrl(path);
      thumbnail_url = urlData.publicUrl;
    }

    const { data, error } = await supabaseAdmin.from('products').insert({
      id: productId, seller_id: req.user.id,
      name, description, category,
      price: parseFloat(price) || 0,
      icon: icon || '📦', badge: badge || null,
      file_url, thumbnail_url
    }).select().single();

    if (error) return res.status(500).json({ error: error.message });
    res.status(201).json(data);
  }
);

// ── PAYSTACK CHECKOUT ──
app.post('/checkout', requireAuth, async (req, res) => {
  const { product_id } = req.body;
  const { data: product } = await supabaseAdmin
    .from('products').select('*').eq('id', product_id).single();
  if (!product) return res.status(404).json({ error: 'Product not found' });

  if (product.price === 0) {
    const { data: order } = await supabaseAdmin.from('orders').insert({
      buyer_id: req.user.id, product_id,
      seller_id: product.seller_id,
      amount_paid: 0, status: 'paid'
    }).select().single();
    return res.json({ free: true, download_token: order.download_token });
  }

  const { data: profile } = await supabaseAdmin
    .from('profiles').select('*').eq('id', req.user.id).single();

  const params = JSON.stringify({
    email: profile.email || req.user.email,
    amount: Math.round(product.price * 100),
    currency: 'NGN',
    callback_url: `${process.env.CLIENT_URL}/purchase-success`,
    metadata: {
      product_id,
      buyer_id: req.user.id,
      seller_id: product.seller_id
    }
  });

  const options = {
    hostname: 'api.paystack.co',
    port: 443, path: '/transaction/initialize',
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
      'Content-Type': 'application/json'
    }
  };

  const paystackReq = https.request(options, paystackRes => {
    let data = '';
    paystackRes.on('data', chunk => data += chunk);
    paystackRes.on('end', async () => {
      const response = JSON.parse(data);
      if (!response.status) return res.status(400).json({ error: 'Payment init failed' });
      await supabaseAdmin.from('orders').insert({
        buyer_id: req.user.id, product_id,
        seller_id: product.seller_id,
        amount_paid: product.price,
        stripe_session_id: response.data.reference,
        status: 'pending'
      });
      res.json({ url: response.data.authorization_url });
    });
  });
  paystackReq.write(params);
  paystackReq.end();
});

// ── PAYSTACK WEBHOOK ──
app.post('/webhook/paystack', async (req, res) => {
  const event = req.body;
  if (event.event === 'charge.success') {
    const { product_id, buyer_id, seller_id } = event.data.metadata;
    await supabaseAdmin.from('orders')
      .update({ status: 'paid' })
      .eq('stripe_session_id', event.data.reference);
    console.log(`✅ Payment confirmed — product: ${product_id}`);
  }
  res.json({ received: true });
});

// ── DOWNLOAD ──
app.get('/download/:token', async (req, res) => {
  const { data: order } = await supabaseAdmin
    .from('orders')
    .select('*, product:products(file_url)')
    .eq('download_token', req.params.token)
    .eq('status', 'paid').single();
  if (!order) return res.status(404).json({ error: 'Invalid download link' });
  if (new Date() > new Date(order.download_expires_at))
    return res.status(410).json({ error: 'Link expired' });
  const { data } = await supabaseAdmin.storage
    .from('product-files')
    .createSignedUrl(order.product.file_url, 60);
  res.redirect(data.signedUrl);
});

// ── MY ORDERS ──
app.get('/orders/my', requireAuth, async (req, res) => {
  const { data } = await supabaseAdmin
    .from('orders')
    .select('*, product:products(id, name, icon, thumbnail_url)')
    .eq('buyer_id', req.user.id).eq('status', 'paid');
  res.json(data);
});

// ── SELLER STATS ──
app.get('/seller/stats', requireAuth, async (req, res) => {
  const { data: orders } = await supabaseAdmin
    .from('orders').select('amount_paid')
    .eq('seller_id', req.user.id).eq('status', 'paid');
  const totalRevenue = (orders || []).reduce((s, o) => s + Number(o.amount_paid), 0);
  res.json({ totalRevenue, totalSales: (orders || []).length });
});

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => console.log(`🚀 Elite Vault running on port ${PORT}`));
