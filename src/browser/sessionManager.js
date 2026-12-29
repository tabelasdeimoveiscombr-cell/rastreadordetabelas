import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { env, credenciais } from '../config/env.js';
import { capturarTela, criarLogger } from '../utils/logger.js';
import { lerStatus, salvarStatus } from '../storage/manifest.js';
import { enviarFormulario, lerFormularios, localizar, mapearFormulario, preencherCampo, semAcento } from './forms.js';

/** Interrupção que exige uma pessoa: CAPTCHA, 2FA, aceite de termos etc. */
export class IntervencaoNecessaria extends Error {
  constructor(motivo) {
    super(motivo);
    this.name = 'IntervencaoNecessaria';
  }
}

export class LoginRecusado extends Error {
  constructor(mensagem, pendente = false) {
    super(mensagem);
    this.name = 'LoginRecusado';
    this.pendente = pendente;
  }
}

const caminhoSessao = (id) => path.join(env.dirs.sessions, `${id}.json`);

export async function abrirNavegador({ headless = env.navegador.headless } = {}) {
  try {
    return await chromium.launch({ headless });
  } catch (erro) {
    if (/Executable doesn't exist|missing dependencies/.test(erro.message)) throw new Error('Chromium não instalado. Rode: npm run install:browsers');
    if (!headless && /XServer|DISPLAY/.test(erro.message)) throw new Error('Não há tela para abrir a janela do navegador. Rode este comando no seu computador, e não no Codespaces.');
    throw new Error(`Não foi possível abrir o navegador: ${erro.message.split('\n')[0]}`);
  }
}

export async function abrirContexto(browser, construtora) {
  const opcoes = { locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', viewport: { width: 1366, height: 900 }, acceptDownloads: true };
  const arquivo = caminhoSessao(construtora.id);
  let contexto;
  if (fs.existsSync(arquivo)) {
    try {
      contexto = await browser.newContext({ ...opcoes, storageState: arquivo });
    } catch (erro) {
      criarLogger(construtora.id).aviso(`Sessão salva inválida, será refeita: ${erro.message.split('\n')[0]}`);
      fs.rmSync(arquivo, { force: true });
    }
  }
  contexto ??= await browser.newContext(opcoes);
  contexto.setDefaultTimeout(15000);
  contexto.setDefaultNavigationTimeout(env.navegador.timeoutMs);
  return contexto;
}

export async function salvarSessao(contexto, id) {
  fs.mkdirSync(env.dirs.sessions, { recursive: true, mode: 0o700 });
  const arquivo = caminhoSessao(id);
  await contexto.storageState({ path: arquivo, indexedDB: true });
  fs.chmodSync(arquivo, 0o600);
}

/** Abre a URL e espera a página (inclusive SPA) assentar. */
export async function navegar(page, url) {
  const resposta = await page.goto(url, { waitUntil: 'domcontentloaded' });
  await assentar(page);
  return resposta;
}

export async function assentar(page) {
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(500);
}

const FRAMES_CAPTCHA = [
  [/google\.com\/recaptcha\/.*\/bframe|recaptcha\.net\/recaptcha\/.*\/bframe/, 'reCAPTCHA', 200],
  [/recaptcha\/(api2|enterprise)\/anchor(?!.*size=invisible)/, 'reCAPTCHA', 60],
  [/hcaptcha\.com/, 'hCaptcha', 60],
  [/challenges\.cloudflare\.com/, 'Cloudflare Turnstile', 60],
];

/**
 * Detecta CAPTCHA/2FA visível. Nunca tenta resolver nem contornar.
 * Devolve a descrição do desafio ou null.
 */
export async function detectarDesafio(page, { leitura = false } = {}) {
  // Um widget dentro de um formulário de contato não impede ler a página pública; só importa ao enviar algo.
  const legivel = leitura && (await page.evaluate(() => document.body.innerText.trim().length > 600).catch(() => false));
  for (const frame of legivel ? [] : page.frames()) {
    const regra = FRAMES_CAPTCHA.find(([padrao]) => padrao.test(frame.url()));
    if (!regra) continue;
    const caixa = await frame
      .frameElement()
      .then(async (el) => ((await el.isVisible()) ? el.boundingBox() : null))
      .catch(() => null);
    if (!caixa || caixa.height < regra[2] || caixa.y + caixa.height < 0) continue;
    // O próprio widget pode liberar o visitante sozinho; nesse caso o token já está preenchido.
    const liberado = await page
      .evaluate(() =>
        [...document.querySelectorAll('[name="g-recaptcha-response"],[name="h-captcha-response"],[name="cf-turnstile-response"],[name="_wpcf7_turnstile_response"]')].some((el) => el.value),
      )
      .catch(() => false);
    if (!liberado) return `CAPTCHA (${regra[1]})`;
  }

  return page
    .evaluate((soBloqueio) => {
      const visivel = (el) => el && el.getBoundingClientRect().height > 0;
      const texto = (document.body?.innerText ?? '').slice(0, 5000).toLowerCase();
      if (/just a moment|um momento|attention required/i.test(document.title) && /cloudflare|verif/i.test(document.documentElement.innerHTML)) {
        return 'Verificação anti-robô (Cloudflare)';
      }
      if (soBloqueio) return null;
      if (visivel(document.querySelector('input[autocomplete="one-time-code"]'))) return 'Código de verificação (2FA)';
      const temCampo = [...document.querySelectorAll('input:not([type=hidden])')].some(visivel);
      if (temCampo && /c[oó]digo de verifica[cç][aã]o|autentica[cç][aã]o (em|de) (dois|duas)|two-factor|digite o c[oó]digo (enviado|que enviamos)/.test(texto)) {
        return 'Código de verificação (2FA)';
      }
      const imagem = [...document.querySelectorAll('img')].find((i) => visivel(i) && /captcha/i.test(`${i.src} ${i.id} ${i.alt} ${i.className}`));
      return imagem ? 'CAPTCHA de imagem' : null;
    }, legivel)
    .catch(() => null);
}

/** Dá alguns segundos para verificações automáticas terminarem e só então pede intervenção. */
export async function exigirSemDesafio(page, opcoes) {
  for (let i = 0; i < 4; i += 1) {
    if (!(await detectarDesafio(page, opcoes))) return;
    await page.waitForTimeout(1500);
  }
  const desafio = await detectarDesafio(page, opcoes);
  if (desafio) throw new IntervencaoNecessaria(desafio);
}

async function temCampoSenha(page) {
  return (await page.locator('input[type=password]:visible').count()) > 0;
}

/** A sessão expirou quando a área protegida mostra campo de senha ou redireciona para o login. */
export async function sessaoExpirada(page, construtora) {
  if (await temCampoSenha(page)) return true;
  const login = new URL(construtora.urlLogin);
  const protegida = construtora.urlsTabelas[0];
  const atual = new URL(page.url());
  return Boolean(protegida) && new URL(protegida).pathname !== login.pathname && atual.origin === login.origin && atual.pathname === login.pathname;
}

const dominio = (host) => host.replace(/^www\./, '');

/** A senha só é digitada em HTTPS e no domínio configurado para a construtora. */
function exigirDestinoSeguro(page, urlEsperada) {
  const atual = new URL(page.url());
  const esperada = new URL(urlEsperada);
  const local = ['localhost', '127.0.0.1'].includes(atual.hostname);
  if (atual.protocol !== 'https:' && !local) throw new Error(`Página sem HTTPS (${atual.origin}): dados não enviados`);
  const [a, e] = [dominio(atual.hostname), dominio(esperada.hostname)];
  if (a !== e && !a.endsWith(`.${e}`)) throw new Error(`Redirecionado para outro domínio (${a}): dados não enviados. Confira a URL na configuração.`);
}
export { exigirDestinoSeguro };

export async function mensagensDaPagina(page) {
  const texto = await page.evaluate(() => {
    const avisos = [...document.querySelectorAll('[role=alert],[role=status],[class*=error],[class*=erro],[class*=alert],[class*=toast],[class*=message],[class*=response]')]
      .filter((el) => el.getBoundingClientRect().height > 0)
      .map((el) => el.innerText.trim())
      .filter(Boolean);
    return [...new Set(avisos)].join(' | ');
  });
  return texto.replace(/\s+/g, ' ').slice(0, 400);
}

async function fazerLogin(page, construtora) {
  const log = criarLogger(construtora.id);
  const { usuario, senha, prefixo } = credenciais(construtora.id);
  await navegar(page, construtora.urlLogin);
  await exigirSemDesafio(page);
  if (!(await temCampoSenha(page))) {
    if (await sessaoExpirada(page, construtora)) throw new Error('Formulário de login não encontrado em urlLogin');
    return;
  }
  exigirDestinoSeguro(page, construtora.urlLogin);

  const custom = construtora.seletoresCustomizados.login ?? {};
  const precisaUsuario = construtora.tipoAcesso === 'login';
  const formularios = await lerFormularios(page);
  const formulario = formularios.find((f) => f.campos.some((c) => c.tipo === 'password')) ?? formularios[0];
  if (!formulario) throw new Error('Formulário de login não encontrado');

  const mapa = await mapearFormulario({
    id: construtora.id,
    finalidade: 'login',
    campos: formulario.campos,
    chaves: ['usuario', 'senha'],
    precisaLLM: (m) => (m.senha === undefined && !custom.senha) || (precisaUsuario && m.usuario === undefined && !custom.usuario),
  });
  const alvo = (chave) => (custom[chave] ? page.locator(custom[chave]).first() : mapa[chave] === undefined ? null : localizar(page, mapa[chave]));

  const campoSenha = alvo('senha');
  if (!campoSenha) throw new Error('Campo de senha não identificado. Defina seletoresCustomizados.login.senha');
  if (precisaUsuario) {
    const campoUsuario = alvo('usuario');
    if (!campoUsuario) throw new Error('Campo de usuário não identificado. Defina seletoresCustomizados.login.usuario');
    if (!usuario) throw new Error(`Falta ${prefixo}_USUARIO no .env`);
    await preencherCampo(campoUsuario, 'usuario', usuario);
  }
  await preencherCampo(campoSenha, 'senha', senha);
  await enviarFormulario(page, formulario, /entrar|acessar|login|enviar|submit/, custom.enviar, campoSenha);

  // Aguarda o campo de senha sumir; se continuar visível, o portal recusou ou pediu outra etapa.
  await page.waitForFunction(() => ![...document.querySelectorAll('input[type=password]')].some((e) => e.getBoundingClientRect().height > 0), null, { timeout: 15000 }).catch(() => {});
  await assentar(page);
  await exigirSemDesafio(page);
  if (await temCampoSenha(page)) {
    const aviso = await mensagensDaPagina(page);
    const pendente = /aprova|analise|pendente|aguard/.test(semAcento(aviso));
    throw new LoginRecusado(`Login não aceito${aviso ? `: ${aviso}` : ''}`, pendente);
  }
  log.info('Login realizado');
}

/**
 * Garante acesso à área protegida: reaproveita a sessão salva e refaz o login se expirou.
 * Devolve { acesso: boolean, motivo?, tela? } e nunca derruba a coleta das páginas públicas.
 */
export async function garantirSessao(contexto, page, construtora) {
  if (construtora.tipoAcesso === 'publico') return { acesso: false };
  const log = criarLogger(construtora.id);
  const { usuario, senha, prefixo } = credenciais(construtora.id);
  const temSessao = fs.existsSync(caminhoSessao(construtora.id));
  const faltam = [!senha && `${prefixo}_SENHA`, construtora.tipoAcesso === 'login' && !usuario && `${prefixo}_USUARIO`].filter(Boolean);

  try {
    if (temSessao) {
      await navegar(page, construtora.urlsTabelas[0] ?? construtora.urlLogin);
      await exigirSemDesafio(page);
      if (!(await sessaoExpirada(page, construtora))) {
        log.info('Sessão salva ainda válida');
        await salvarSessao(contexto, construtora.id);
        salvarStatus(construtora.id, 'ativo');
        return { acesso: true };
      }
      log.info('Sessão expirada');
    }
    if (faltam.length) {
      return { acesso: false, motivo: `sem credenciais (${faltam.join(' e ')})` };
    }
    await fazerLogin(page, construtora);
    await salvarSessao(contexto, construtora.id);
    salvarStatus(construtora.id, 'ativo');
    return { acesso: true };
  } catch (erro) {
    const tela = await capturarTela(page, `${construtora.id}-login`);
    // Enquanto a construtora não aprova o cadastro, é normal o portal recusar o login.
    const pendente = erro instanceof LoginRecusado && (erro.pendente || lerStatus(construtora.id)?.status === 'pendente_aprovacao');
    const status = erro instanceof IntervencaoNecessaria ? 'aguardando_captcha' : pendente ? 'pendente_aprovacao' : 'erro';
    const motivo = erro.message.split('\n')[0];
    salvarStatus(construtora.id, status, motivo);
    log.aviso(`Sem acesso à área protegida (${status}): ${motivo}${tela ? `. Tela: ${tela}` : ''}`);
    return { acesso: false, motivo, status, tela };
  }
}

/** Abre um navegador visível para a pessoa resolver CAPTCHA/2FA e salva a sessão resultante. */
export async function loginManual(construtora) {
  const log = criarLogger(construtora.id);
  const browser = await abrirNavegador({ headless: false });
  try {
    const contexto = await abrirContexto(browser, construtora);
    const page = await contexto.newPage();
    await navegar(page, construtora.urlLogin);
    log.info('Faça o login na janela aberta. Tempo limite: 10 minutos.');
    const limite = Date.now() + 10 * 60 * 1000;
    while (Date.now() < limite) {
      await page.waitForTimeout(2000);
      const pronto = await Promise.all([temCampoSenha(page), detectarDesafio(page), sessaoExpirada(page, construtora)]).catch(() => [true]);
      if (!pronto.some(Boolean)) {
        await assentar(page);
        await salvarSessao(contexto, construtora.id);
        salvarStatus(construtora.id, 'ativo');
        log.info('Sessão salva');
        return true;
      }
    }
    log.aviso('Tempo esgotado sem login');
    return false;
  } finally {
    await browser.close();
  }
}
