import fs from 'node:fs';
import path from 'node:path';

const RAIZ = process.cwd();
const ARQUIVO_ENV = path.join(RAIZ, '.env');
if (fs.existsSync(ARQUIVO_ENV)) process.loadEnvFile(ARQUIVO_ENV);

const erros = [];

function texto(nome, padrao = '') {
  const valor = process.env[nome]?.trim();
  return valor ? valor : padrao;
}

function inteiro(nome, padrao, minimo = 0) {
  const bruto = texto(nome);
  if (!bruto) return padrao;
  const valor = Number(bruto);
  if (!Number.isInteger(valor) || valor < minimo) {
    erros.push(`${nome} deve ser um número inteiro >= ${minimo} (recebido: "${bruto}")`);
    return padrao;
  }
  return valor;
}

function booleano(nome, padrao) {
  const bruto = texto(nome).toLowerCase();
  if (!bruto) return padrao;
  if (['true', '1', 'sim'].includes(bruto)) return true;
  if (['false', '0', 'nao', 'não'].includes(bruto)) return false;
  erros.push(`${nome} deve ser true ou false (recebido: "${bruto}")`);
  return padrao;
}

function opcao(nome, opcoes, padrao) {
  const valor = texto(nome, padrao).toLowerCase();
  if (opcoes.includes(valor)) return valor;
  erros.push(`${nome} deve ser um destes: ${opcoes.join(', ')} (recebido: "${valor}")`);
  return padrao;
}

function url(nome, padrao = '') {
  const valor = texto(nome, padrao);
  if (valor && !/^https?:\/\//.test(valor)) erros.push(`${nome} deve começar com http:// ou https://`);
  return valor.replace(/\/+$/, '');
}

const dir = (nome, padrao) => path.resolve(RAIZ, texto(nome, padrao));

export const env = Object.freeze({
  llm: Object.freeze({
    provider: opcao('LLM_PROVIDER', ['openrouter', 'anthropic', 'gemini'], 'openrouter'),
    openrouterKey: texto('OPENROUTER_API_KEY'),
    openrouterModel: texto('OPENROUTER_MODEL', 'openrouter/auto'),
    openrouterBaseUrl: url('OPENROUTER_BASE_URL', 'https://openrouter.ai/api/v1'),
    maxChamadas: inteiro('LLM_MAX_CHAMADAS', 150),
    timeoutMs: inteiro('LLM_TIMEOUT_MS', 60000, 1000),
  }),
  perfil: Object.freeze({
    nome: texto('PERFIL_NOME'),
    email: texto('PERFIL_EMAIL'),
    telefone: texto('PERFIL_TELEFONE'),
    creci: texto('PERFIL_CRECI'),
    cpf: texto('PERFIL_CPF'),
    cnpj: texto('PERFIL_CNPJ'),
    imobiliaria: texto('PERFIL_IMOBILIARIA'),
    tipo: opcao('PERFIL_TIPO', ['corretor', 'imobiliaria'], 'corretor'),
    cidade: texto('PERFIL_CIDADE'),
    uf: texto('PERFIL_UF'),
    cep: texto('PERFIL_CEP'),
    endereco: texto('PERFIL_ENDERECO'),
    site: texto('PERFIL_SITE'),
  }),
  aceitarTermos: booleano('ONBOARDING_ACEITAR_TERMOS', false),
  navegador: Object.freeze({
    headless: booleano('HEADLESS', true),
    timeoutMs: inteiro('NAVEGACAO_TIMEOUT_MS', 45000, 1000),
  }),
  atraso: Object.freeze({
    min: inteiro('ATRASO_MIN_MS', 5000),
    max: inteiro('ATRASO_MAX_MS', 20000),
    paginaMin: inteiro('ATRASO_PAGINA_MIN_MS', 1000),
    paginaMax: inteiro('ATRASO_PAGINA_MAX_MS', 3000),
  }),
  limites: Object.freeze({
    paginas: inteiro('MAX_PAGINAS', 40, 1),
    imagensPorPagina: inteiro('MAX_IMAGENS_POR_PAGINA', 80),
    arquivoBytes: inteiro('MAX_ARQUIVO_MB', 100, 1) * 1024 * 1024,
    construtoraMs: inteiro('TIMEOUT_CONSTRUTORA_MIN', 30, 1) * 60 * 1000,
  }),
  rebaixarAusentes: booleano('REBAIXAR_AUSENTES', !process.env.GITHUB_ACTIONS),
  dirs: Object.freeze({
    downloads: dir('DIR_DOWNLOADS', 'downloads'),
    data: dir('DIR_DATA', 'data'),
    sessions: dir('DIR_SESSIONS', 'sessions'),
    logs: dir('DIR_LOGS', 'logs'),
  }),
  webhookUrl: url('WEBHOOK_URL'),
});

if (env.atraso.min > env.atraso.max) erros.push('ATRASO_MIN_MS não pode ser maior que ATRASO_MAX_MS');
if (env.atraso.paginaMin > env.atraso.paginaMax) erros.push('ATRASO_PAGINA_MIN_MS não pode ser maior que ATRASO_PAGINA_MAX_MS');

/** Interrompe a execução com todos os problemas de configuração de uma vez. */
export function validarEnv() {
  if (erros.length) throw new Error(`Configuração inválida no .env:\n  - ${erros.join('\n  - ')}`);
}

const prefixo = (id) => id.toUpperCase().replace(/[^A-Z0-9]+/g, '_');

/** Credenciais de uma construtora: <ID>_USUARIO (ou PERFIL_EMAIL, usado no cadastro) e <ID>_SENHA. */
export function credenciais(id) {
  const p = prefixo(id);
  return { usuario: texto(`${p}_USUARIO`) || texto('PERFIL_EMAIL'), senha: texto(`${p}_SENHA`), prefixo: p };
}

/** Valores que nunca podem aparecer em logs. */
export function valoresSecretos() {
  return Object.entries(process.env)
    .filter(([nome, valor]) => /(_SENHA|_USUARIO|_API_KEY|WEBHOOK_URL|PERFIL_(CPF|CNPJ|EMAIL|TELEFONE))$/.test(nome) && valor?.trim().length >= 4)
    .map(([, valor]) => valor.trim())
    .sort((a, b) => b.length - a.length);
}

const STATUS = ['ativo', 'inativo'];
const TIPOS_ACESSO = ['publico', 'login', 'senha'];

/** Lê e valida config/construtoras.json. */
export function carregarConstrutoras() {
  const arquivo = path.join(RAIZ, 'config', 'construtoras.json');
  let lista;
  try {
    lista = JSON.parse(fs.readFileSync(arquivo, 'utf8')).construtoras;
  } catch (erro) {
    throw new Error(`Não foi possível ler config/construtoras.json: ${erro.message}`);
  }
  if (!Array.isArray(lista)) throw new Error('config/construtoras.json precisa ter a lista "construtoras"');

  const problemas = [];
  const ids = new Set();
  const lerUrl = (valor, campo, quem) => {
    if (valor === null || valor === undefined || valor === '') return null;
    if (typeof valor === 'string' && URL.canParse(valor) && /^https?:/.test(valor)) return valor;
    problemas.push(`${quem}: ${campo} não é uma URL válida`);
    return null;
  };

  const construtoras = lista.map((c, i) => {
    const quem = c.id || `item ${i + 1}`;
    if (!/^[a-z0-9][a-z0-9-]*$/.test(c.id ?? '')) problemas.push(`${quem}: id deve ter só letras minúsculas, números e hífen`);
    if (ids.has(c.id)) problemas.push(`${quem}: id repetido`);
    ids.add(c.id);
    if (!c.nome) problemas.push(`${quem}: falta nome`);
    if (!STATUS.includes(c.status)) problemas.push(`${quem}: status deve ser ${STATUS.join(' ou ')}`);
    if (!TIPOS_ACESSO.includes(c.tipoAcesso)) problemas.push(`${quem}: tipoAcesso deve ser ${TIPOS_ACESSO.join(', ')}`);
    const resultado = {
      id: c.id,
      nome: c.nome,
      status: c.status,
      tipoAcesso: c.tipoAcesso,
      requerAprovacao: c.requerAprovacao !== false,
      urlBase: lerUrl(c.urlBase, 'urlBase', quem),
      urlLogin: lerUrl(c.urlLogin, 'urlLogin', quem),
      urlCadastro: lerUrl(c.urlCadastro, 'urlCadastro', quem),
      urlsTabelas: [c.urlTabelas ?? []].flat().map((u) => lerUrl(u, 'urlTabelas', quem)).filter(Boolean),
      urlsPublicas: [c.urlsPublicas ?? []].flat().map((u) => lerUrl(u, 'urlsPublicas', quem)).filter(Boolean),
      seletoresCustomizados: c.seletoresCustomizados ?? {},
      camposExtras: c.camposExtras ?? [],
    };
    if (!resultado.urlBase) problemas.push(`${quem}: falta urlBase`);
    if (c.tipoAcesso !== 'publico' && !resultado.urlLogin) problemas.push(`${quem}: tipoAcesso "${c.tipoAcesso}" exige urlLogin`);
    try {
      new RegExp(resultado.seletoresCustomizados.padraoEmpreendimento ?? '');
    } catch {
      problemas.push(`${quem}: seletoresCustomizados.padraoEmpreendimento não é uma expressão regular válida`);
    }
    return resultado;
  });

  if (problemas.length) throw new Error(`config/construtoras.json inválido:\n  - ${problemas.join('\n  - ')}`);
  return construtoras;
}
