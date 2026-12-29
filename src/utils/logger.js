import fs from 'node:fs';
import path from 'node:path';
import { env, valoresSecretos } from '../config/env.js';

const segredos = valoresSecretos();

/** Data local de São Paulo no formato YYYY-MM-DD. */
export function dataLocal(data = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(data);
}

function horaLocal() {
  return new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', timeStyle: 'medium' }).format(new Date());
}

/** Remove credenciais, dados pessoais e parâmetros de URL (podem conter tokens). */
export function ocultarSegredos(texto) {
  let saida = String(texto);
  for (const segredo of segredos) saida = saida.split(segredo).join('***');
  return saida.replace(/(https?:\/\/[^\s?#"']+)\?[^\s"']+/g, '$1?…');
}

function escrever(nivel, escopo, mensagem) {
  const linha = `[${horaLocal()}] ${nivel.padEnd(5)} ${escopo ? `[${escopo}] ` : ''}${ocultarSegredos(mensagem)}`;
  (nivel === 'ERRO' ? console.error : console.log)(linha);
  fs.mkdirSync(env.dirs.logs, { recursive: true });
  fs.appendFileSync(path.join(env.dirs.logs, `run-${dataLocal()}.log`), `${linha}\n`);
}

export function criarLogger(escopo = '') {
  return {
    info: (m) => escrever('INFO', escopo, m),
    aviso: (m) => escrever('AVISO', escopo, m),
    erro: (m) => escrever('ERRO', escopo, m instanceof Error ? m.message : m),
  };
}

export const logger = criarLogger();

/** Alerta opcional. "text" atende Slack e "content" atende Discord. */
export async function notificar(mensagem) {
  if (!env.webhookUrl) return;
  const texto = ocultarSegredos(mensagem).slice(0, 1900);
  try {
    const resposta = await fetch(env.webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: texto, content: texto }),
      signal: AbortSignal.timeout(10000),
    });
    if (!resposta.ok) logger.aviso(`Webhook respondeu HTTP ${resposta.status}`);
  } catch (erro) {
    logger.aviso(`Falha ao chamar o webhook: ${erro.message}`);
  }
}

/** Salva um screenshot em logs/screenshots e devolve o caminho relativo. */
export async function capturarTela(page, nome) {
  try {
    const pasta = path.join(env.dirs.logs, 'screenshots');
    fs.mkdirSync(pasta, { recursive: true });
    const arquivo = path.join(pasta, `${dataLocal()}-${nome}-${Date.now()}.png`);
    await page.screenshot({ path: arquivo, fullPage: true, timeout: 15000 });
    return path.relative(process.cwd(), arquivo);
  } catch {
    return null;
  }
}
