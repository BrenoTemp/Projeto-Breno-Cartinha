const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'cartas.json');
const ADMIN_FILE = path.join(DATA_DIR, 'admin.json');

// Armazenamento persistente opcional via Upstash Redis REST API (zero dependências)
const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
const UPSTASH_TOKEN = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
const USE_UPSTASH = Boolean(UPSTASH_URL && UPSTASH_TOKEN);

const KEY_LETTERS = 'cartinhas_do_breno:cartas';
const KEY_ADMIN = 'cartinhas_do_breno:admin';

const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 horas
const revokedTokens = new Set();

const ALLOWED_SEALS = new Set([
  'vinho',
  'terracota',
  'salvia',
  'azul',
  'dourado',
  'lavanda'
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

const ROOT_PUBLIC_FILES = new Set(['index.html', 'styles.css', 'app.js']);

// ========================
// CRIPTOGRAFIA E SENHAS
// ========================

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, originalHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const original = Buffer.from(originalHex, 'hex');
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

function generateRandomAdminPassword() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let raw = '';
  for (let i = 0; i < 8; i++) {
    raw += alphabet[bytes[i] % alphabet.length];
  }
  return `BRN-${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

// ========================
// CAMADA DE ARMAZENAMENTO (UPSTASH REDIS OU ARQUIVO LOCAL)
// ========================

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function atomicWriteJson(filePath, data) {
  ensureDataDir();
  const tmpFile = `${filePath}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpFile, filePath);
}

async function upstashCommand(args) {
  const res = await fetch(UPSTASH_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${UPSTASH_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(args)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    throw new Error(`Erro no armazenamento Upstash: ${data.error || res.status}`);
  }
  return data.result;
}

async function storageReadJson(key, filePath) {
  if (USE_UPSTASH) {
    const raw = await upstashCommand(['GET', key]);
    if (!raw) return null;
    try {
      return typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      return null;
    }
  }

  ensureDataDir();
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    console.error(`Erro ao ler ${filePath}:`, err);
    return null;
  }
}

async function storageWriteJson(key, filePath, value) {
  if (USE_UPSTASH) {
    await upstashCommand(['SET', key, JSON.stringify(value)]);
    return;
  }
  atomicWriteJson(filePath, value);
}

// ========================
// ADMIN CONFIG E TOKENS
// ========================

async function ensureAdminConfig() {
  const existing = await storageReadJson(KEY_ADMIN, ADMIN_FILE);
  if (existing && existing.senhaHash) {
    if (!existing.tokenSecret) {
      existing.tokenSecret = crypto.randomBytes(32).toString('hex');
      await storageWriteJson(KEY_ADMIN, ADMIN_FILE, existing);
    }
    return existing;
  }

  const now = new Date().toISOString();
  const envPass = process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD.trim().length >= 4
    ? process.env.ADMIN_PASSWORD.trim()
    : '';

  const initialPass = envPass || generateRandomAdminPassword();
  const config = {
    senhaHash: hashPassword(initialPass),
    tokenSecret: crypto.randomBytes(32).toString('hex'),
    criadaEm: now,
    atualizadaEm: now
  };
  await storageWriteJson(KEY_ADMIN, ADMIN_FILE, config);

  if (!envPass) {
    console.log('====================================================');
    console.log(`SENHA DE ADMIN GERADA: ${initialPass}`);
    console.log('Guarde esta senha! Somente o hash foi salvo.');
    console.log('====================================================');
  }

  return config;
}

async function readAdminConfig() {
  return ensureAdminConfig();
}

async function verifyAdminPassword(password) {
  if (typeof password !== 'string' || !password.trim()) return false;
  if (process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD.trim().length >= 4) {
    const expected = Buffer.from(process.env.ADMIN_PASSWORD.trim());
    const received = Buffer.from(password.trim());
    if (expected.length === received.length && crypto.timingSafeEqual(expected, received)) {
      return true;
    }
  }
  const config = await readAdminConfig();
  return verifyPassword(password.trim(), config.senhaHash);
}

async function createAdminSession() {
  const { tokenSecret } = await readAdminConfig();
  const payload = Buffer.from(
    JSON.stringify({
      exp: Date.now() + SESSION_TTL_MS,
      jti: crypto.randomBytes(8).toString('hex')
    })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', tokenSecret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

async function verifyAdminToken(token) {
  if (typeof token !== 'string' || !token || revokedTokens.has(token)) {
    return false;
  }
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return false;
  const payload = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!payload || !sig) return false;

  const { tokenSecret } = await readAdminConfig();
  const expectedSig = crypto.createHmac('sha256', tokenSecret).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return false;
  }

  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof decoded.exp === 'number' && decoded.exp > Date.now();
  } catch {
    return false;
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  header.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  });
  return out;
}

function extractAdminToken(req, body = null) {
  const xHeader = req.headers['x-admin-token'];
  if (typeof xHeader === 'string' && xHeader.trim()) {
    return xHeader.trim();
  }
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  const cookies = parseCookies(req);
  if (cookies.cartinhas_admin) {
    return cookies.cartinhas_admin;
  }
  if (body && typeof body.adminToken === 'string' && body.adminToken.trim()) {
    return body.adminToken.trim();
  }
  return '';
}

async function isAdminAuthenticated(req, body = null) {
  const token = extractAdminToken(req, body);
  return verifyAdminToken(token);
}

// ========================
// CARTAS
// ========================

function createInitialData() {
  const now = new Date().toISOString();
  return [
    {
      id: crypto.randomUUID(),
      nome: 'Exemplo — Melhor Amigo(a)',
      mensagem:
        'Se você está lendo isso, é porque a senha funcionou direitinho!\n\nEssa é uma cartinha de exemplo para mostrar como suas mensagens vão aparecer aqui no Cartinhas do Breno. Você pode escrever quantos parágrafos quiser, contar histórias, deixar lembranças ou agradecer pessoas especiais.\n\nPara editar, excluir este exemplo ou adicionar novas cartinhas, entre na aba Admin lá no topo usando sua senha de administrador.',
      assinatura: 'Com carinho, Breno',
      dica: 'A senha de teste é: amizade',
      selo: 'vinho',
      senhaHash: hashPassword('amizade'),
      criadaEm: now,
      atualizadaEm: now
    },
    {
      id: crypto.randomUUID(),
      nome: 'Exemplo — Família',
      mensagem:
        'Às vezes a correria do dia a dia passa tão rápido que a gente esquece de dizer o quanto certas pessoas são importantes.\n\nPor isso criei este cantinho: para que cada pessoa possa abrir sua própria carta com calma, no seu tempo, sabendo que cada palavra foi escrita pensando nela.\n\nObrigado por estar sempre por perto.',
      assinatura: 'Um abraço apertado, Breno',
      dica: 'A senha de teste é: carinho',
      selo: 'salvia',
      senhaHash: hashPassword('carinho'),
      criadaEm: now,
      atualizadaEm: now
    }
  ];
}

async function ensureDataFile() {
  const existing = await storageReadJson(KEY_LETTERS, DATA_FILE);
  if (!Array.isArray(existing)) {
    const initial = createInitialData();
    await storageWriteJson(KEY_LETTERS, DATA_FILE, initial);
    return initial;
  }
  return existing;
}

async function readLetters() {
  return ensureDataFile();
}

async function saveLetters(letters) {
  await storageWriteJson(KEY_LETTERS, DATA_FILE, letters);
}

function toPublicSummary(letter) {
  return {
    id: letter.id,
    nome: letter.nome,
    dica: letter.dica || '',
    selo: ALLOWED_SEALS.has(letter.selo) ? letter.selo : 'vinho',
    criadaEm: letter.criadaEm,
    atualizadaEm: letter.atualizadaEm
  };
}

function toFullLetter(letter) {
  return {
    id: letter.id,
    nome: letter.nome,
    mensagem: letter.mensagem,
    assinatura: letter.assinatura || 'Com carinho, Breno',
    dica: letter.dica || '',
    selo: ALLOWED_SEALS.has(letter.selo) ? letter.selo : 'vinho',
    criadaEm: letter.criadaEm,
    atualizadaEm: letter.atualizadaEm
  };
}

// ========================
// HELPERS HTTP
// ========================

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function sendJsonWithHeaders(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

function parseJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('Conteúdo muito grande.'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('JSON inválido.'), { statusCode: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('JSON malformado.'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sanitizeText(value, maxLen) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

async function requireAdmin(req, res, body = null) {
  if (!(await isAdminAuthenticated(req, body))) {
    sendJson(res, 401, { erro: 'Acesso restrito ao administrador. Faça login na aba Admin.' });
    return false;
  }
  return true;
}

// ========================
// ROTAS DA API
// ========================

async function handleApi(req, res, pathname) {
  const method = req.method.toUpperCase();

  // GET /api/cartas — lista pública (sem texto nem senha)
  if (pathname === '/api/cartas' && method === 'GET') {
    const letters = await readLetters();
    return sendJson(res, 200, {
      cartas: letters.map(toPublicSummary)
    });
  }

  // POST /api/cartas/:id/abrir — valida a senha individual de uma carta
  const openMatch = pathname.match(/^\/api\/cartas\/([^/]+)\/abrir$/);
  if (openMatch && method === 'POST') {
    const id = decodeURIComponent(openMatch[1]);
    const body = await parseJsonBody(req);
    const senha = typeof body.senha === 'string' ? body.senha.trim() : '';

    if (!senha) {
      return sendJson(res, 400, { erro: 'Digite a senha para abrir esta cartinha.' });
    }

    const letters = await readLetters();
    const letter = letters.find((item) => item.id === id);
    if (!letter) {
      return sendJson(res, 404, { erro: 'Cartinha não encontrada.' });
    }

    if (!verifyPassword(senha, letter.senhaHash)) {
      return sendJson(res, 401, { erro: 'Senha incorreta. Tente novamente.' });
    }

    return sendJson(res, 200, {
      carta: toFullLetter(letter)
    });
  }

  // POST /api/admin/login
  if (pathname === '/api/admin/login' && method === 'POST') {
    const body = await parseJsonBody(req);
    const senha = typeof body.senha === 'string' ? body.senha.trim() : '';

    if (!senha) {
      return sendJson(res, 400, { erro: 'Informe a senha de administrador.' });
    }

    if (!(await verifyAdminPassword(senha))) {
      return sendJson(res, 401, { erro: 'Senha de administrador incorreta.' });
    }

    const token = await createAdminSession();
    const letters = await readLetters();
    const isHttps = req.headers['x-forwarded-proto'] === 'https';
    const cookieFlags = isHttps
      ? 'Path=/; HttpOnly; SameSite=None; Secure; Max-Age=86400'
      : 'Path=/; HttpOnly; SameSite=Lax; Max-Age=86400';

    return sendJsonWithHeaders(
      res,
      200,
      {
        ok: true,
        token,
        cartas: letters.map(toFullLetter)
      },
      {
        'Set-Cookie': `cartinhas_admin=${encodeURIComponent(token)}; ${cookieFlags}`
      }
    );
  }

  // POST /api/admin/logout
  if (pathname === '/api/admin/logout' && method === 'POST') {
    const body = await parseJsonBody(req);
    const token = extractAdminToken(req, body);
    if (token) revokedTokens.add(token);
    return sendJsonWithHeaders(
      res,
      200,
      { ok: true },
      { 'Set-Cookie': 'cartinhas_admin=; Path=/; HttpOnly; Max-Age=0' }
    );
  }

  // GET /api/admin/me e POST /api/admin/sessao
  if (pathname === '/api/admin/me' && method === 'GET') {
    return sendJson(res, 200, { autenticado: await isAdminAuthenticated(req) });
  }
  if (pathname === '/api/admin/sessao' && method === 'POST') {
    const body = await parseJsonBody(req);
    return sendJson(res, 200, { autenticado: await isAdminAuthenticated(req, body) });
  }

  // POST /api/admin/senha — alterar senha do admin
  if (pathname === '/api/admin/senha' && method === 'POST') {
    const body = await parseJsonBody(req);
    if (!(await requireAdmin(req, res, body))) return;
    const senhaAtual = typeof body.senhaAtual === 'string' ? body.senhaAtual.trim() : '';
    const novaSenha = typeof body.novaSenha === 'string' ? body.novaSenha.trim() : '';

    if (!(await verifyAdminPassword(senhaAtual))) {
      return sendJson(res, 401, { erro: 'A senha atual do administrador está incorreta.' });
    }
    if (novaSenha.length < 6) {
      return sendJson(res, 400, { erro: 'A nova senha de administrador deve ter pelo menos 6 caracteres.' });
    }

    const config = await readAdminConfig();
    await storageWriteJson(KEY_ADMIN, ADMIN_FILE, {
      ...config,
      senhaHash: hashPassword(novaSenha),
      atualizadaEm: new Date().toISOString()
    });

    return sendJson(res, 200, { ok: true });
  }

  // GET /api/admin/cartas e POST /api/admin/cartas/listar
  if (pathname === '/api/admin/cartas' && method === 'GET') {
    if (!(await requireAdmin(req, res))) return;
    const letters = await readLetters();
    return sendJson(res, 200, {
      cartas: letters.map(toFullLetter)
    });
  }

  if (pathname === '/api/admin/cartas/listar' && method === 'POST') {
    const body = await parseJsonBody(req);
    if (!(await requireAdmin(req, res, body))) return;
    const letters = await readLetters();
    return sendJson(res, 200, {
      cartas: letters.map(toFullLetter)
    });
  }

  // POST /api/admin/cartas — criar nova cartinha
  if (pathname === '/api/admin/cartas' && method === 'POST') {
    const body = await parseJsonBody(req);
    if (!(await requireAdmin(req, res, body))) return;
    const nome = sanitizeText(body.nome, 80);
    const mensagem = typeof body.mensagem === 'string' ? body.mensagem.trim().slice(0, 20000) : '';
    const senha = typeof body.senha === 'string' ? body.senha.trim() : '';
    const dica = sanitizeText(body.dica, 140);
    const assinatura = sanitizeText(body.assinatura, 80) || 'Com carinho, Breno';
    const selo = ALLOWED_SEALS.has(body.selo) ? body.selo : 'vinho';

    if (!nome) {
      return sendJson(res, 400, { erro: 'Informe o nome da pessoa que vai receber a cartinha.' });
    }
    if (!mensagem) {
      return sendJson(res, 400, { erro: 'Escreva a mensagem da cartinha antes de salvar.' });
    }
    if (senha.length < 3) {
      return sendJson(res, 400, { erro: 'A senha da cartinha precisa ter pelo menos 3 caracteres.' });
    }

    const now = new Date().toISOString();
    const newLetter = {
      id: crypto.randomUUID(),
      nome,
      mensagem,
      assinatura,
      dica,
      selo,
      senhaHash: hashPassword(senha),
      criadaEm: now,
      atualizadaEm: now
    };

    const letters = await readLetters();
    letters.unshift(newLetter);
    await saveLetters(letters);

    return sendJson(res, 201, {
      carta: toFullLetter(newLetter)
    });
  }

  // PUT & DELETE /api/admin/cartas/:id
  const adminItemMatch = pathname.match(/^\/api\/admin\/cartas\/([^/]+)$/);
  if (adminItemMatch && method === 'PUT') {
    const body = await parseJsonBody(req);
    if (!(await requireAdmin(req, res, body))) return;
    const id = decodeURIComponent(adminItemMatch[1]);

    const letters = await readLetters();
    const index = letters.findIndex((item) => item.id === id);
    if (index === -1) {
      return sendJson(res, 404, { erro: 'Cartinha não encontrada.' });
    }

    const current = letters[index];
    const nome = sanitizeText(body.nome, 80);
    const mensagem = typeof body.mensagem === 'string' ? body.mensagem.trim().slice(0, 20000) : '';
    const dica = sanitizeText(body.dica, 140);
    const assinatura = sanitizeText(body.assinatura, 80) || 'Com carinho, Breno';
    const selo = ALLOWED_SEALS.has(body.selo) ? body.selo : current.selo;
    const novaSenha = typeof body.novaSenha === 'string' ? body.novaSenha.trim() : '';

    if (!nome) {
      return sendJson(res, 400, { erro: 'O nome não pode ficar vazio.' });
    }
    if (!mensagem) {
      return sendJson(res, 400, { erro: 'A mensagem não pode ficar vazia.' });
    }
    if (novaSenha && novaSenha.length < 3) {
      return sendJson(res, 400, { erro: 'A nova senha da cartinha precisa ter pelo menos 3 caracteres.' });
    }

    const updated = {
      ...current,
      nome,
      mensagem,
      dica,
      assinatura,
      selo,
      senhaHash: novaSenha ? hashPassword(novaSenha) : current.senhaHash,
      atualizadaEm: new Date().toISOString()
    };

    letters[index] = updated;
    await saveLetters(letters);

    return sendJson(res, 200, {
      carta: toFullLetter(updated)
    });
  }

  if (adminItemMatch && method === 'DELETE') {
    const body = await parseJsonBody(req);
    if (!(await requireAdmin(req, res, body))) return;
    const id = decodeURIComponent(adminItemMatch[1]);

    const letters = await readLetters();
    const index = letters.findIndex((item) => item.id === id);
    if (index === -1) {
      return sendJson(res, 404, { erro: 'Cartinha não encontrada.' });
    }

    letters.splice(index, 1);
    await saveLetters(letters);

    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { erro: 'Rota da API não encontrada.' });
}

// ========================
// ARQUIVOS ESTÁTICOS
// ========================

function resolvePublicDir() {
  if (fs.existsSync(path.join(__dirname, 'public', 'index.html'))) {
    return { dir: path.join(__dirname, 'public'), restrictedToAllowlist: false };
  }
  return { dir: __dirname, restrictedToAllowlist: true };
}

function serveStatic(req, res, pathname) {
  let relPath = pathname === '/' ? '/index.html' : pathname;
  try {
    relPath = decodeURIComponent(relPath);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Requisição inválida');
    return;
  }

  const { dir: publicDir, restrictedToAllowlist } = resolvePublicDir();
  const normalized = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '').replace(/^[/\\]+/, '');

  let filePath;
  if (restrictedToAllowlist) {
    const safeName = ROOT_PUBLIC_FILES.has(normalized) ? normalized : 'index.html';
    filePath = path.join(publicDir, safeName);
  } else {
    filePath = path.join(publicDir, normalized);
    if (!filePath.startsWith(publicDir)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Acesso negado');
      return;
    }
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(publicDir, 'index.html');
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, content) => {
    if (err) {
      console.error('Erro ao ler arquivo estático:', filePath, err.message);
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Erro interno ao carregar arquivo.');
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-store'
    });
    res.end(content);
  });
}

// ========================
// INICIALIZAÇÃO
// ========================

const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname);
      return;
    }

    serveStatic(req, res, pathname);
  } catch (err) {
    console.error('Erro na requisição:', err);
    const status = err.statusCode || 500;
    sendJson(res, status, {
      erro: err.message || 'Erro interno no servidor.'
    });
  }
});

async function start() {
  try {
    await ensureAdminConfig();
    await ensureDataFile();
  } catch (err) {
    console.error('Aviso na inicialização do armazenamento:', err.message);
  }

  server.listen(PORT, HOST, () => {
    console.log(`Cartinhas do Breno rodando em http://${HOST}:${PORT}`);
    if (USE_UPSTASH) {
      console.log('Armazenamento: Upstash Redis (persistente na nuvem)');
    } else {
      console.log(`Armazenamento: arquivo local (${DATA_DIR})`);
    }
  });
}

start();

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
