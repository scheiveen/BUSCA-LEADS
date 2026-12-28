// Sincroniza entre aparelhos: empresas exportadas, já vistas e as listas de leads.
// Só responde a quem entrou com uma conta aprovada (ver conta.js).
const { banco, transacao, preparar, configurado, usuario } = require('./_comum');

const PAG_MARCAS = 50000;
const PAG_LISTA = 300;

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
    // listas com nome: apagar uma lista tira as empresas dela
    const apaga = (Array.isArray(b.apaga) ? b.apaga : []).filter((x) => typeof x === 'string').slice(0, 500);
    if (apaga.length) {
      await c.query('delete from leads_listas where id = any($1::text[])', [apaga]);
      await c.query("update leads_empresas set lista = null, lista_rev = nextval('leads_rev') where lista->>'l' = any($1::text[])", [apaga]);
    }
    const cria = (Array.isArray(b.cria) ? b.cria : []).filter((x) => Array.isArray(x) && x.length === 2 && x.every((t) => typeof t === 'string' && t.trim() && t.length <= 60)).slice(0, 500);
    if (cria.length) await c.query('insert into leads_listas (id, nome) select * from unnest($1::text[], $2::text[]) on conflict do nothing', [cria.map((x) => x[0]), cria.map((x) => x[1])]);
    const tira = cnpjs(b.tira);
    if (tira.length) await c.query("update leads_empresas set lista = null, lista_rev = nextval('leads_rev') where cnpj = any($1::text[]) and lista is not null", [tira]);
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
  if (!configurado()) return res.status(503).json({ erro: 'nao_configurado' });
  try {
    await preparar();
    if (!await usuario(req)) return res.status(401).json({ erro: 'entrar' });
    const db = banco();
    if (req.method === 'POST') {
      await gravar(req.body && typeof req.body === 'object' ? req.body : {});
      return res.status(200).json({ ok: true });
    }
    if (req.method !== 'GET') return res.status(405).json({ erro: 'metodo' });
    const desde = /^\d{1,18}$/.test(req.query.desde || '') ? req.query.desde : '0';
    if (req.query.tipo === 'listas') {
      const r = await db.query('select id, nome from leads_listas order by criada_em');
      return res.status(200).json({ listas: r.rows.map((x) => [x.id, x.nome]) });
    }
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
