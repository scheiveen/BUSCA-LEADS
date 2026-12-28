// Contas com e-mail e senha. A primeira conta criada é a administradora;
// as próximas só entram depois que ela aprovar. Todas compartilham os mesmos dados.
const crypto = require('crypto');
const { promisify } = require('util');
const { banco, transacao, preparar, configurado, hashToken, tokenDe, usuario } = require('./_comum');

const scrypt = promisify(crypto.scrypt);
const MAX_FALHAS = 10; // erros de senha ou cadastros por IP a cada 15 minutos
const MAX_PENDENTES = 50;
const DIAS = 90;

async function cifrar(senha) {
  const sal = crypto.randomBytes(16);
  return sal.toString('hex') + ':' + (await scrypt(senha, sal, 64)).toString('hex');
}
async function confere(senha, guardada) {
  // sem conta, compara com um valor falso para levar o mesmo tempo
  const [sal, h] = (guardada || '00'.repeat(16) + ':' + '00'.repeat(64)).split(':');
  const ok = crypto.timingSafeEqual(await scrypt(senha, Buffer.from(sal, 'hex'), 64), Buffer.from(h, 'hex'));
  return ok && !!guardada;
}

const cookie = (res, valor, segundos) => res.setHeader('Set-Cookie', `leads_sessao=${valor}; Path=/api; HttpOnly; Secure; SameSite=Strict; Max-Age=${segundos}`);

async function abrirSessao(res, email) {
  const t = crypto.randomBytes(32).toString('base64url');
  await banco().query('delete from leads_sessoes where expira_em < now()');
  await banco().query("insert into leads_sessoes (token, email, expira_em) values ($1, $2, now() + $3 * interval '1 day')", [hashToken(t), email, DIAS]);
  cookie(res, t, DIAS * 86400);
}

async function dados(u) {
  const o = { email: u.email, admin: u.admin };
  if (u.admin) o.contas = (await banco().query('select email, admin, aprovado from leads_usuarios order by aprovado, criado_em')).rows;
  return o;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!configurado()) return res.status(503).json({ erro: 'nao_configurado' });
  try {
    await preparar();
    const db = banco();
    if (req.method === 'GET') {
      const u = await usuario(req);
      if (u) return res.status(200).json(await dados(u));
      return res.status(200).json({ vazio: !(await db.query('select 1 from leads_usuarios limit 1')).rows.length });
    }
    if (req.method !== 'POST') return res.status(405).json({ erro: 'metodo' });
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const email = String(b.email || '').trim().toLowerCase();

    if (b.acao === 'sair') {
      const t = tokenDe(req);
      if (t) await db.query('delete from leads_sessoes where token = $1', [hashToken(t)]);
      cookie(res, '', 0);
      return res.status(200).json({ ok: true });
    }
    if (b.acao === 'aprovar' || b.acao === 'remover') {
      const u = await usuario(req);
      if (!u || !u.admin) return res.status(403).json({ erro: 'admin' });
      if (b.acao === 'aprovar') await db.query('update leads_usuarios set aprovado = true where email = $1', [email]);
      else await db.query('delete from leads_usuarios where email = $1 and not admin', [email]);
      return res.status(200).json(await dados(u));
    }
    if (b.acao !== 'entrar' && b.acao !== 'criar') return res.status(400).json({ erro: 'dados' });

    const senha = typeof b.senha === 'string' ? b.senha : '';
    if (!/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(email) || email.length > 200 || senha.length < 8 || senha.length > 200) return res.status(400).json({ erro: 'dados' });
    const ip = String(req.headers['x-real-ip'] || 'local');
    const falha = () => db.query('insert into leads_falhas (ip) values ($1)', [ip]);
    await db.query("delete from leads_falhas where em < now() - interval '1 day'");
    const f = await db.query("select count(*)::int n from leads_falhas where ip = $1 and em > now() - interval '15 minutes'", [ip]);
    if (f.rows[0].n >= MAX_FALHAS) return res.status(429).json({ erro: 'muitas_tentativas' });

    if (b.acao === 'criar') {
      await falha();
      const cifrada = await cifrar(senha);
      const r = await transacao(async (c) => {
        const n = (await c.query('select count(*)::int total, (count(*) filter (where not aprovado))::int pend from leads_usuarios')).rows[0];
        if (n.pend >= MAX_PENDENTES) return 'muitas_tentativas';
        const primeira = n.total === 0;
        const i = await c.query('insert into leads_usuarios (email, senha, admin, aprovado) values ($1, $2, $3, $3) on conflict do nothing', [email, cifrada, primeira]);
        return !i.rowCount ? 'ja_existe' : primeira ? 'admin' : 'pendente';
      });
      if (r !== 'admin') return res.status(r === 'pendente' ? 202 : r === 'ja_existe' ? 409 : 429).json({ erro: r });
      await abrirSessao(res, email);
      return res.status(200).json(await dados({ email, admin: true }));
    }

    const u = (await db.query('select email, senha, admin, aprovado from leads_usuarios where email = $1', [email])).rows[0];
    if (!await confere(senha, u && u.senha)) {
      await falha();
      return res.status(401).json({ erro: 'senha' });
    }
    if (!u.aprovado) return res.status(403).json({ erro: 'pendente' });
    await abrirSessao(res, email);
    return res.status(200).json(await dados(u));
  } catch (e) {
    console.error(e);
    return res.status(500).json({ erro: 'falha' });
  }
};
