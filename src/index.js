import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { carregarConstrutoras, env, validarEnv } from './config/env.js';
import { capturarTela, logger, criarLogger, notificar } from './utils/logger.js';
import { obterLLM } from './llm/provider.js';
import { IntervencaoNecessaria, abrirContexto, abrirNavegador, garantirSessao, loginManual, salvarSessao } from './browser/sessionManager.js';
import { executarOnboarding } from './onboarding/register.js';
import { Coletor } from './scrapers/assetCollector.js';
import { Manifesto, salvarDados } from './storage/manifest.js';

const AJUDA = `Uso:
  npm run scrape                               coleta todas as construtoras ativas
  npm run scrape -- --id credlar               coleta só uma
  npm run onboard -- --id credlar --simular    preenche o cadastro sem enviar
  npm run onboard -- --id credlar              preenche e envia o cadastro
  npm run onboard -- --id credlar --forcar     reenvia mesmo se já houver cadastro
  npm run check-sessions                       testa e renova as sessões
  npm run check-sessions -- --manual --id X    login manual em janela visível (CAPTCHA/2FA)`;

async function aguardarEntreAcessos() {
  const ms = Math.round(env.atraso.min + Math.random() * (env.atraso.max - env.atraso.min));
  logger.info(`Aguardando ${(ms / 1000).toFixed(1)}s antes da próxima construtora`);
  await new Promise((r) => setTimeout(r, ms));
}

async function processar(browser, construtora, manifesto, resultado) {
  const log = criarLogger(construtora.id);
  const controle = new AbortController();
  const contexto = await abrirContexto(browser, construtora);
  // Fechar o contexto interrompe qualquer operação presa do Playwright.
  const relogio = setTimeout(() => {
    controle.abort(new Error(`tempo limite de ${env.limites.construtoraMs / 60000} min atingido`));
    contexto.close().catch(() => {});
  }, env.limites.construtoraMs);

  let page;
  try {
    page = await contexto.newPage();
    const coletor = new Coletor({ contexto, page, construtora, manifesto, sinal: controle.signal });
    resultado.resumo = coletor.resumo;

    const sessao = await garantirSessao(contexto, page, construtora);
    controle.signal.throwIfAborted();
    resultado.areaProtegida = construtora.tipoAcesso === 'publico' ? 'não se aplica' : sessao.acesso ? 'acessada' : `sem acesso: ${sessao.motivo}`;
    if (sessao.status) resultado.situacao = sessao.status;
    else if (!sessao.acesso && sessao.motivo) log.info(`Área protegida ignorada: ${sessao.motivo}`);

    if (sessao.acesso) {
      await coletor.coletar(construtora.urlsTabelas, { jaAberta: true, logado: true });
      await salvarSessao(contexto, construtora.id);
    }
    await coletor.coletar(construtora.urlsPublicas);
    if (coletor.resumo.paginas === 0 && (sessao.acesso || construtora.urlsPublicas.length)) throw new Error('nenhuma página pôde ser lida');
  } catch (erro) {
    const causa = controle.signal.aborted ? controle.signal.reason : erro;
    resultado.situacao = causa instanceof IntervencaoNecessaria ? 'aguardando_captcha' : 'erro';
    resultado.motivo = causa.message.split('\n')[0];
    if (page && !page.isClosed()) resultado.tela = await capturarTela(page, `${construtora.id}-coleta`);
    log.erro(`${resultado.situacao}: ${resultado.motivo}`);
  } finally {
    clearTimeout(relogio);
    await contexto.close().catch(() => {});
    manifesto.salvar();
  }
}

function linhaRelatorio(r) {
  const s = r.resumo;
  const tabelas = [...s.novos, ...s.atualizados].filter((a) => a.tipo === 'tabela').length;
  return `${r.nome}: ${r.situacao}, ${s.paginas} páginas, ${tabelas} tabelas novas/atualizadas, ${s.novos.length} arquivos novos, ${s.atualizados.length} atualizados, ${s.duplicados} duplicados, ${s.videosNovos} vídeos novos, ${s.falhas} falhas`;
}

async function scrape(construtoras) {
  const ativas = construtoras.filter((c) => c.status === 'ativo');
  if (!ativas.length) {
    logger.aviso('Nenhuma construtora com status "ativo"');
    return;
  }
  if (!obterLLM().disponivel) logger.aviso('OPENROUTER_API_KEY vazia: rodando só com heurísticas, sem IA');

  const inicio = new Date();
  const manifesto = new Manifesto();
  const resultados = [];
  let browser = await abrirNavegador();
  try {
    for (const [i, construtora] of ativas.entries()) {
      if (i > 0) await aguardarEntreAcessos();
      logger.info(`--- ${construtora.nome} (${i + 1}/${ativas.length}) ---`);
      const resultado = {
        id: construtora.id,
        nome: construtora.nome,
        situacao: 'ok',
        motivo: null,
        areaProtegida: null,
        resumo: { paginas: 0, novos: [], atualizados: [], duplicados: 0, inalterados: 0, videosNovos: 0, informacoesAtualizadas: [], falhas: 0 },
      };
      resultados.push(resultado);
      try {
        if (!browser.isConnected()) browser = await abrirNavegador();
        await processar(browser, construtora, manifesto, resultado);
      } catch (erro) {
        Object.assign(resultado, { situacao: 'erro', motivo: erro.message.split('\n')[0] });
        criarLogger(construtora.id).erro(erro);
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }

  salvarDados('ultima-rodada.json', { inicio: inicio.toISOString(), fim: new Date().toISOString(), chamadasLLM: obterLLM().chamadas, resultados });

  const linhas = resultados.map(linhaRelatorio);
  logger.info('=== Relatório da rodada ===');
  for (const r of resultados) {
    logger.info(linhaRelatorio(r));
    if (r.motivo) logger.info(`   motivo: ${r.motivo}`);
    if (r.areaProtegida?.startsWith('sem acesso')) logger.info(`   área protegida ${r.areaProtegida}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Rastreador de Tabelas\n\n${linhas.map((l) => `- ${l}`).join('\n')}\n`);

  const problemas = resultados.filter((r) => r.situacao !== 'ok');
  const novidades = resultados.filter((r) => r.resumo.novos.length || r.resumo.atualizados.length);
  if (problemas.length || novidades.length) await notificar(`Rastreador de Tabelas\n${linhas.join('\n')}`);
  // Falhas isoladas ficam no relatório; o processo só falha se nenhuma construtora foi lida.
  if (resultados.every((r) => r.resumo.paginas === 0)) process.exitCode = 1;
}

async function onboard(construtoras, opcoes) {
  if (!opcoes.id && !opcoes.todas) throw new Error('Informe --id <construtora> ou --todas');
  const browser = await abrirNavegador();
  try {
    const resultados = await executarOnboarding(browser, construtoras.filter((c) => c.status === 'ativo' || opcoes.id), {
      simular: opcoes.simular,
      forcar: opcoes.forcar,
      aguardar: aguardarEntreAcessos,
    });
    logger.info('=== Cadastros ===');
    for (const r of resultados) logger.info(`${r.id}: ${r.status}${r.motivo ? ` (${r.motivo})` : ''}`);
  } finally {
    await browser.close();
  }
}

async function checkSessions(construtoras, { manual, id }) {
  const alvos = construtoras.filter((c) => c.tipoAcesso !== 'publico' && (c.status === 'ativo' || id));
  if (manual) {
    if (!id) throw new Error('--manual exige --id <construtora>');
    if (!alvos.length) throw new Error(`${id} não tem área com login`);
    if (!(await loginManual(alvos[0]))) process.exitCode = 1;
    return;
  }
  const browser = await abrirNavegador();
  try {
    for (const construtora of alvos) {
      try {
        const contexto = await abrirContexto(browser, construtora);
        const sessao = await garantirSessao(contexto, await contexto.newPage(), construtora);
        await contexto.close();
        logger.info(`${construtora.nome}: ${sessao.acesso ? 'sessão válida' : `sem acesso (${sessao.motivo})`}`);
      } catch (erro) {
        criarLogger(construtora.id).erro(erro);
      }
    }
  } finally {
    await browser.close();
  }
}

async function principal() {
  const { values: opcoes, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      id: { type: 'string' },
      todas: { type: 'boolean', default: false },
      simular: { type: 'boolean', default: false },
      forcar: { type: 'boolean', default: false },
      manual: { type: 'boolean', default: false },
      ajuda: { type: 'boolean', short: 'h', default: false },
    },
  });
  const comando = positionals[0] ?? 'scrape';
  const comandos = { scrape, onboard, 'check-sessions': checkSessions };
  if (opcoes.ajuda || !comandos[comando]) {
    console.log(AJUDA);
    if (!opcoes.ajuda) process.exitCode = 1;
    return;
  }
  validarEnv();
  obterLLM();
  let construtoras = carregarConstrutoras();
  if (opcoes.id) {
    construtoras = construtoras.filter((c) => c.id === opcoes.id);
    if (!construtoras.length) throw new Error(`Construtora "${opcoes.id}" não existe em config/construtoras.json`);
  }
  await comandos[comando](construtoras, opcoes);
}

principal().catch((erro) => {
  logger.erro(erro);
  process.exitCode = 1;
});
