import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env.js';
import { criarLogger } from '../utils/logger.js';
import { lerDados } from './manifest.js';

const log = criarLogger('cloudflare');
const LIMITE_KV = 25 * 1024 * 1024;
const PAINEL = process.env.PAINEL_URL?.replace(/\/+$/, '');

let token = { valor: null, em: 0 };

/** O GitHub Actions emite um token curto que prova de qual repositório vem a chamada. Nenhuma senha fica guardada. */
async function autorizacao() {
  if (Date.now() - token.em > 3 * 60 * 1000) {
    const { ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: pedido } = process.env;
    if (!url || !pedido) throw new Error('disponível apenas no GitHub Actions, com a permissão id-token: write');
    const r = await fetch(`${url}&audience=${encodeURIComponent(PAINEL)}`, { headers: { Authorization: `Bearer ${pedido}` } });
    if (!r.ok) throw new Error(`o GitHub não emitiu o token (HTTP ${r.status})`);
    token = { valor: (await r.json()).value, em: Date.now() };
  }
  return `Bearer ${token.valor}`;
}

async function chamar(caminho, opcoes = {}) {
  for (let tentativa = 1; ; tentativa += 1) {
    const r = await fetch(PAINEL + caminho, { ...opcoes, headers: { ...opcoes.headers, Authorization: await autorizacao() }, signal: AbortSignal.timeout(120000) }).catch((erro) => ({ ok: false, status: erro.message }));
    if (r.ok) return r.json();
    if (tentativa >= 3 || r.status === 401) throw new Error(`painel respondeu ${r.status} em ${caminho.split('/').slice(0, 3).join('/')}`);
    await new Promise((ok) => setTimeout(ok, 2000 * tentativa));
  }
}

async function publicar() {
  if (!PAINEL) throw new Error('PAINEL_URL não definida');
  const manifesto = lerDados('manifest.json', null);
  const rodada = lerDados('ultima-rodada.json', null);
  if (!manifesto || !rodada) {
    log.info('Nada a publicar');
    return;
  }
  const guardados = new Set((await chamar('/robo/arquivos')).hashes);
  const documentos = new Map();
  for (const c of Object.values(manifesto.construtoras)) {
    for (const e of Object.values(c.empreendimentos)) {
      for (const a of Object.values(e.arquivos)) if (!a.mime.startsWith('image/')) for (const v of a.versoes) documentos.set(v.sha256, { ...v, mime: a.mime });
    }
  }
  let enviados = 0;
  for (const [hash, v] of documentos) {
    const arquivo = path.join(env.dirs.downloads, v.caminho);
    if (guardados.has(hash) || !fs.existsSync(arquivo)) continue;
    if (v.bytes > LIMITE_KV) {
      log.aviso(`${v.caminho} passa de 25 MB: o painel vai usar o link original`);
      continue;
    }
    await chamar(`/robo/arquivo/${hash}`, { method: 'PUT', headers: { 'Content-Type': v.mime }, body: fs.readFileSync(arquivo) });
    guardados.add(hash);
    enviados += 1;
  }
  const disponiveis = [...documentos.keys()].filter((h) => guardados.has(h));
  await chamar('/robo/dados', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ manifesto, rodada, status: lerDados('status.json', {}), disponiveis }),
  });
  log.info(`Painel atualizado: ${enviados} documentos enviados, ${disponiveis.length} disponíveis`);
}

publicar().catch((erro) => {
  log.erro(erro);
  process.exitCode = 1;
});
