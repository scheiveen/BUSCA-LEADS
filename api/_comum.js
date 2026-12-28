// Banco e sessão, usados por conta.js e sync.js.
// Precisa só de POSTGRES_URL (criada pela integração Supabase) ou DATABASE_URL.
const crypto = require('crypto');
const { Pool } = require('pg');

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
      create table if not exists leads_usuarios (
        email text primary key,
        senha text not null,
        admin boolean not null default false,
        aprovado boolean not null default false,
        criado_em timestamptz not null default now()
      );
      create table if not exists leads_sessoes (
        token text primary key,
        email text not null references leads_usuarios (email) on delete cascade,
        expira_em timestamptz not null
      );
      create table if not exists leads_telefones (tel text not null, dono text not null, primary key (tel, dono));
      create table if not exists leads_listas (id text primary key, nome text not null, criada_em timestamptz not null default now());
      create table if not exists leads_falhas (ip text not null, em timestamptz not null default now());
      create index if not exists leads_falhas_ip on leads_falhas (ip, em);
      -- fecha as tabelas para a API pública do Supabase; só as funções do site acessam
      alter table leads_empresas enable row level security;
      alter table leads_falhas enable row level security;
      alter table leads_usuarios enable row level security;
      alter table leads_sessoes enable row level security;
      alter table leads_listas enable row level security;
      alter table leads_telefones enable row level security;
    `)).catch((e) => { pronto = null; throw e; });
  }
  return pronto;
}

const configurado = () => !!(process.env.DATABASE_URL || process.env.POSTGRES_URL);
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');
const tokenDe = (req) => (/(?:^|;\s*)leads_sessao=([\w-]{20,100})/.exec(req.headers.cookie || '') || [])[1];

// Conta dona da sessão, ou null
async function usuario(req) {
  const t = tokenDe(req);
  if (!t) return null;
  const r = await banco().query(`
    select u.email, u.admin from leads_sessoes s join leads_usuarios u using (email)
    where s.token = $1 and s.expira_em > now() and u.aprovado`, [hashToken(t)]);
  return r.rows[0] || null;
}

module.exports = { banco, transacao, preparar, configurado, hashToken, tokenDe, usuario };
