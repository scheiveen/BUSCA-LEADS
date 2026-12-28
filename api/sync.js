// Sincroniza entre aparelhos: empresas exportadas, já vistas e a "Minha lista".
// Variáveis no projeto da Vercel: POSTGRES_URL (criada pela integração Supabase) ou DATABASE_URL, e SENHA_ACESSO.
const crypto = require('crypto');
const { Pool } = require('pg');

const PAG_MARCAS = 50000;
const PAG_LISTA = 300;
const MAX_FALHAS = 10; // senhas erradas por IP a cada 15 minutos

let pool;
let pronto;

// O Supabase usa certificado próprio, que o Node não reconhece: a conexão segue criptografada,
// mas sem conferir a autoridade do certificado. Nos outros bancos a conferência continua.
function conexao() {
  const url = new URL(process.env.DATABASE_URL || process.env.POSTGRES_URL);
  if (!/\.supabase\.(com|co)$/.test(url.hostname)) return { connectionString: url.href };
  url.search = '';
  return { connectionString: url.href, ssl: { rejectUnauthorized: false } };
}

function banco() {
  if (!pool) pool = new Pool({ ...conexao(), max: 3 });
  return pool;
}

// A trava garante que os números de revisão ficam visíveis em ordem para quem lê.
async function transacao(fn) {
  const c = await banco().connect();
  try {
    await c.query('begin');
    await c.query('select pg_advisory_xact_lock(724501)');
    const r = await fn(c);
    await c.query('commit');
    return r;
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

function preparar() {
  if (!pronto) {
    pronto = transacao((c) => c.query(`
      create sequence if not exists leads_rev;
      create table if not exists leads_empresas (
        cnpj text primary key,
        vista_em timestamptz,
        exportada_em timestamptz,
        rev bigint not null default nextval('leads_rev'),
        lista jsonb,
        lista_rev bigint
      );
      create index if not exists leads_empresas_rev on leads_empresas (rev);
      create index if not exists leads_empresas_lista_rev on leads_empresas (lista_rev);
      create table if not exists leads_falhas (ip text not null, em timestamptz not null default now());
      create index if not exists leads_falhas_ip on leads_falhas (ip, em);
      -- fecha as tabelas para a API pública do Supabase; só esta função acessa
      alter table leads_empresas enable row level security;
      alter table leads_falhas enable row level security;
    `)).catch((e) => { pronto = null; throw e; });
  }
  return pronto;
}

const hash = (s) => crypto.createHash('sha256').update(String(s)).digest();
const cnpjs = (l) => [...new Set((Array.isArray(l) ? l : []).filter((c) => typeof c === 'string' && /^\d{14}$/.test(c)))];

function itens(o) {
  return Object.entries(o && typeof o === 'object' ? o : {})
    .filter(([c, v]) => /^\d{14}$/.test(c) && v && typeof v === 'object' && v.r && typeof v.r === 'object')
    .map(([cnpj, item]) => ({ cnpj, item }));
}

async function gravar(b) {
  await transacao(async (c) => {
    if (b.zerarExp) await c.query("update leads_empresas set exportada_em = null, rev = nextval('leads_rev') where exportada_em is not null");
    if (b.zerarLista) await c.query("update leads_empresas set lista = null, lista_rev = nextval('leads_rev') where lista is not null");
    for (const [campo, l] of [['vista_em', cnpjs(b.vis)], ['exportada_em', cnpjs(b.exp)]]) {
      if (l.length) await c.query(`
        insert into leads_empresas (cnpj, ${campo}) select x, now() from unnest($1::text[]) x
        on conflict (cnpj) do update set ${campo} = now(), rev = nextval('leads_rev')
        where leads_empresas.${campo} is null`, [l]);
    }
    // "novo" vem do primeiro acesso de um aparelho: não sobrescreve o que já está no banco
    for (const [l, cond] of [[itens(b.lista), ''], [itens(b.novo), 'where leads_empresas.lista is null']]) {
      if (l.length) await c.query(`
        insert into leads_empresas (cnpj, lista, lista_rev)
        select x->>'cnpj', x->'item', nextval('leads_rev') from jsonb_array_elements($1::jsonb) x
        on conflict (cnpj) do update set lista = excluded.lista, lista_rev = nextval('leads_rev') ${cond}`, [JSON.stringify(l)]);
    }
  });
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const senha = process.env.SENHA_ACESSO;
  if (!senha || !(process.env.DATABASE_URL || process.env.POSTGRES_URL)) return res.status(503).json({ erro: 'nao_configurado' });
  let enviada = '';
  try { enviada = decodeURIComponent(String(req.headers['x-senha'] || '')); } catch (e) { /* cabeçalho inválido: trata como sem senha */ }
  if (!enviada) return res.status(401).json({ erro: 'senha' });
  try {
    await preparar();
    const db = banco();
    const ip = String(req.headers['x-real-ip'] || 'local');
    const f = await db.query("select count(*)::int n from leads_falhas where ip = $1 and em > now() - interval '15 minutes'", [ip]);
    if (f.rows[0].n >= MAX_FALHAS) return res.status(429).json({ erro: 'muitas_tentativas' });
    if (!crypto.timingSafeEqual(hash(enviada), hash(senha))) {
      await db.query('insert into leads_falhas (ip) values ($1)', [ip]);
      await db.query("delete from leads_falhas where em < now() - interval '1 day'");
      return res.status(401).json({ erro: 'senha' });
    }
    if (req.method === 'POST') {
      await gravar(req.body && typeof req.body === 'object' ? req.body : {});
      return res.status(200).json({ ok: true });
    }
    if (req.method !== 'GET') return res.status(405).json({ erro: 'metodo' });
    const desde = /^\d{1,18}$/.test(req.query.desde || '') ? req.query.desde : '0';
    if (req.query.tipo === 'lista') {
      const r = await db.query('select cnpj, lista, lista_rev from leads_empresas where lista_rev > $1 order by lista_rev limit $2', [desde, PAG_LISTA]);
      return res.status(200).json({ itens: r.rows.map((x) => [x.cnpj, x.lista]), rev: r.rows.length ? r.rows[r.rows.length - 1].lista_rev : desde, mais: r.rows.length === PAG_LISTA });
    }
    const r = await db.query('select cnpj, vista_em is not null v, exportada_em is not null e, rev from leads_empresas where rev > $1 order by rev limit $2', [desde, PAG_MARCAS]);
    return res.status(200).json({ itens: r.rows.map((x) => [x.cnpj, +x.v, +x.e]), rev: r.rows.length ? r.rows[r.rows.length - 1].rev : desde, mais: r.rows.length === PAG_MARCAS });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ erro: 'banco' });
  }
};
