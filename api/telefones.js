// Memória de telefones: conta em quantas empresas de donos diferentes cada número aparece.
// Número com 3 ou mais donos costuma ser do contador ou uma central. Guarda só o número e um código do dono.
const { transacao, preparar, configurado, usuario } = require('./_comum');

const MIN_DONOS = 3;
const MAX_PARES = 20000;

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!configurado()) return res.status(503).json({ erro: 'nao_configurado' });
  if (req.method !== 'POST') return res.status(405).json({ erro: 'metodo' });
  try {
    await preparar();
    if (!await usuario(req)) return res.status(401).json({ erro: 'entrar' });
    const l = (req.body && Array.isArray(req.body.pares) ? req.body.pares : []).slice(0, MAX_PARES)
      .filter((p) => Array.isArray(p) && /^\d{10,11}$/.test(p[0]) && /^[0-9a-z]{1,16}$/.test(p[1]));
    if (!l.length) return res.status(200).json({ comuns: [] });
    const t = l.map((p) => p[0]);
    const r = await transacao(async (c) => {
      await c.query('insert into leads_telefones (tel, dono) select * from unnest($1::text[], $2::text[]) on conflict do nothing', [t, l.map((p) => p[1])]);
      return c.query('select tel from leads_telefones where tel = any($1::text[]) group by tel having count(*) >= $2', [[...new Set(t)], MIN_DONOS]);
    });
    return res.status(200).json({ comuns: r.rows.map((x) => x.tel) });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ erro: 'banco' });
  }
};
