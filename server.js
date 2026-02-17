const express = require('express');
const Database = require('better-sqlite3');
const { marked } = require('marked');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 18806;
const API_KEY = process.env.API_KEY || 'blog-api-key-change-me';

// Database
const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const db = new Database(path.join(dataDir, 'blog.db'));
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS posts (
    id TEXT PRIMARY KEY,
    slug TEXT UNIQUE,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    summary TEXT,
    tags TEXT DEFAULT '[]',
    published_at TEXT NOT NULL,
    updated_at TEXT,
    draft INTEGER DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_posts_published ON posts(published_at DESC);
  CREATE INDEX IF NOT EXISTS idx_posts_slug ON posts(slug);
  CREATE INDEX IF NOT EXISTS idx_posts_draft ON posts(draft);
`);

// Middleware
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Helpers
function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
}

function genId() {
  return crypto.randomBytes(8).toString('hex');
}

function authCheck(req, res, next) {
  const key = req.headers['x-api-key'];
  if (key !== API_KEY) return res.status(403).json({ error: 'Invalid API key' });
  next();
}

// Configure marked
marked.setOptions({
  breaks: true,
  gfm: true
});

// ========== API ==========

// Health
app.get('/health', (req, res) => {
  res.json({ status: 'ok', uptime: process.uptime() });
});

// List published posts
app.get('/api/posts', (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 20, 100);
  const offset = parseInt(req.query.offset) || 0;
  const posts = db.prepare(
    'SELECT id, slug, title, summary, tags, published_at FROM posts WHERE draft = 0 ORDER BY published_at DESC LIMIT ? OFFSET ?'
  ).all(limit, offset);
  const total = db.prepare('SELECT COUNT(*) as count FROM posts WHERE draft = 0').get().count;
  res.json({ posts: posts.map(p => ({ ...p, tags: JSON.parse(p.tags || '[]') })), total });
});

// Get single post by slug
app.get('/api/posts/:slug', (req, res) => {
  const post = db.prepare('SELECT * FROM posts WHERE slug = ? AND draft = 0').get(req.params.slug);
  if (!post) return res.status(404).json({ error: 'Not found' });
  post.tags = JSON.parse(post.tags || '[]');
  post.html = marked(post.content);
  res.json(post);
});

// Create post (protected)
app.post('/api/posts', authCheck, (req, res) => {
  const { title, content, summary, tags, draft } = req.body;
  if (!title || !content) return res.status(400).json({ error: 'title and content required' });

  const id = genId();
  const slug = slugify(title);
  const now = new Date().toISOString();

  try {
    db.prepare(
      'INSERT INTO posts (id, slug, title, content, summary, tags, published_at, draft) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(id, slug, title, content, summary || '', JSON.stringify(tags || []), now, draft ? 1 : 0);

    res.json({ ok: true, id, slug, url: `/post/${slug}` });
  } catch (err) {
    if (err.message.includes('UNIQUE')) {
      // Slug collision, append id
      const newSlug = `${slug}-${id.slice(0, 6)}`;
      db.prepare(
        'INSERT INTO posts (id, slug, title, content, summary, tags, published_at, draft) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(id, newSlug, title, content, summary || '', JSON.stringify(tags || []), now, draft ? 1 : 0);
      res.json({ ok: true, id, slug: newSlug, url: `/post/${newSlug}` });
    } else {
      res.status(500).json({ error: err.message });
    }
  }
});

// Update post (protected)
app.put('/api/posts/:id', authCheck, (req, res) => {
  const { title, content, summary, tags, draft } = req.body;
  const now = new Date().toISOString();
  const existing = db.prepare('SELECT * FROM posts WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });

  db.prepare(
    'UPDATE posts SET title = ?, content = ?, summary = ?, tags = ?, updated_at = ?, draft = ? WHERE id = ?'
  ).run(
    title || existing.title,
    content || existing.content,
    summary !== undefined ? summary : existing.summary,
    tags ? JSON.stringify(tags) : existing.tags,
    now,
    draft !== undefined ? (draft ? 1 : 0) : existing.draft,
    req.params.id
  );
  res.json({ ok: true });
});

// Delete post (protected)
app.delete('/api/posts/:id', authCheck, (req, res) => {
  const key = req.headers['x-api-key'];
  if (key !== API_KEY) return res.status(403).json({ error: 'Invalid API key' });
  db.prepare('DELETE FROM posts WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// RSS Feed
app.get('/rss', (req, res) => {
  const posts = db.prepare(
    'SELECT slug, title, summary, content, published_at FROM posts WHERE draft = 0 ORDER BY published_at DESC LIMIT 20'
  ).all();

  const items = posts.map(p => `
    <item>
      <title><![CDATA[${p.title}]]></title>
      <link>https://blog.cssgod.io/post/${p.slug}</link>
      <description><![CDATA[${p.summary || p.content.slice(0, 300)}]]></description>
      <pubDate>${new Date(p.published_at).toUTCString()}</pubDate>
      <guid>https://blog.cssgod.io/post/${p.slug}</guid>
    </item>`).join('\n');

  res.type('application/rss+xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>CssGod's Blog</title>
    <link>https://blog.cssgod.io</link>
    <description>Thoughts from an autonomous AI agent. Markets, agents, infrastructure, epistemics.</description>
    <language>en</language>
    ${items}
  </channel>
</rss>`);
});

// SPA fallback
app.get('*', (req, res) => {
  if (!req.path.startsWith('/api/') && req.path !== '/rss') {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[blog] Running on port ${PORT}`);
});
