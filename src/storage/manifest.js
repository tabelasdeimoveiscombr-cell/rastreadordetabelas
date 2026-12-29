import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../config/env.js';

export const sha256 = (conteudo) => crypto.createHash('sha256').update(conteudo).digest('hex');

export function slug(texto, padrao = 'geral') {
  const s = String(texto ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 60)
    .replace(/^-+|-+$/g, '');
  return s || padrao;
}

/** Lê um JSON de data/. Arquivo corrompido gera erro, para nunca apagar o histórico em silêncio. */
export function lerDados(nome, padrao) {
  const arquivo = path.join(env.dirs.data, nome);
  if (!fs.existsSync(arquivo)) return padrao;
  try {
    return JSON.parse(fs.readFileSync(arquivo, 'utf8'));
  } catch (erro) {
    throw new Error(`${path.relative(process.cwd(), arquivo)} está corrompido (${erro.message}). Restaure pelo histórico do Git.`);
  }
}

/** Escrita atômica: uma interrupção nunca deixa o arquivo pela metade. */
export function salvarDados(nome, dados) {
  fs.mkdirSync(env.dirs.data, { recursive: true });
  const arquivo = path.join(env.dirs.data, nome);
  fs.writeFileSync(`${arquivo}.tmp`, `${JSON.stringify(dados, null, 2)}\n`);
  fs.renameSync(`${arquivo}.tmp`, arquivo);
}

export const lerStatus = (id) => lerDados('status.json', {})[id];

/** status: pendente_aprovacao | aguardando_captcha | ativo | erro */
export function salvarStatus(id, status, motivo = null) {
  const todos = lerDados('status.json', {});
  if (todos[id]?.status === status && todos[id]?.motivo === motivo) return;
  todos[id] = { status, motivo, atualizadoEm: new Date().toISOString() };
  salvarDados('status.json', todos);
}

const PARAMETROS_VOLATEIS = /^(x-amz-|x-goog-|utm_)|^(token|signature|sig|expires|expiry|key-pair-id|policy|awsaccesskeyid|googleaccessid|se|sp|sv|sr|st|v|ver|t|ts|_|w|h|q|width|height|quality|fit|auto|dpr|fbclid|gclid)$/i;

/** URL sem fragmento, tokens temporários e parâmetros de redimensionamento. Identifica o arquivo no manifesto. */
export function normalizarUrl(url) {
  const u = new URL(url);
  u.hash = '';
  // No YouTube o parâmetro v é o próprio vídeo.
  if (/(^|\.)youtube\.com$/.test(u.hostname)) return u.toString();
  for (const nome of [...u.searchParams.keys()]) if (PARAMETROS_VOLATEIS.test(nome)) u.searchParams.delete(nome);
  return u.toString();
}

export class Manifesto {
  constructor() {
    this.dados = lerDados('manifest.json', { versao: 1, atualizadoEm: null, construtoras: {} });
  }

  salvar() {
    this.dados.atualizadoEm = new Date().toISOString();
    salvarDados('manifest.json', this.dados);
  }

  #construtora(construtora) {
    this.dados.construtoras[construtora.id] ??= { nome: construtora.nome, empreendimentos: {} };
    return this.dados.construtoras[construtora.id];
  }

  empreendimento(construtora, nome) {
    const lista = this.#construtora(construtora).empreendimentos;
    const id = slug(nome);
    lista[id] ??= { nome: nome || 'Geral', informacoes: null, arquivos: {}, videos: {} };
    return { id, dados: lista[id] };
  }

  /** Registro de um arquivo pela URL, em qualquer empreendimento da construtora. */
  buscarArquivo(construtora, url) {
    const chave = normalizarUrl(url);
    for (const e of Object.values(this.#construtora(construtora).empreendimentos)) if (e.arquivos[chave]) return e.arquivos[chave];
    return null;
  }

  #buscarHash(construtora, hash) {
    for (const e of Object.values(this.#construtora(construtora).empreendimentos)) {
      for (const a of Object.values(e.arquivos)) {
        const versao = a.versoes.find((v) => v.sha256 === hash);
        if (versao) return versao;
      }
    }
    return null;
  }

  #gravar(relativo, buffer) {
    const destino = path.join(env.dirs.downloads, relativo);
    fs.mkdirSync(path.dirname(destino), { recursive: true });
    fs.writeFileSync(`${destino}.parte`, buffer);
    fs.renameSync(`${destino}.parte`, destino);
  }

  existeNoDisco(registro) {
    return fs.existsSync(path.join(env.dirs.downloads, registro.caminho));
  }

  /**
   * Registra um arquivo baixado. O nome leva os 8 primeiros caracteres do hash, portanto
   * uma versão nova nunca sobrescreve a anterior.
   * Devolve novo | atualizado | duplicado | inalterado.
   */
  registrarArquivo({ construtora, empreendimento, url, tipo, titulo, buffer, extensao, mime, etag, ultimaModificacao }) {
    const agora = new Date().toISOString();
    const hash = sha256(buffer);
    const chave = normalizarUrl(url);
    const { id, dados } = this.empreendimento(construtora, empreendimento);
    const anterior = this.buscarArquivo(construtora, url);
    const igual = this.#buscarHash(construtora, hash);
    const validadores = { etag: etag ?? null, ultimaModificacao: ultimaModificacao ?? null };

    if (anterior?.sha256 === hash) {
      if (env.rebaixarAusentes && !this.existeNoDisco(anterior)) this.#gravar(anterior.caminho, buffer);
      Object.assign(anterior, validadores);
      return 'inalterado';
    }

    let caminho = igual?.caminho;
    if (!caminho) {
      const base = slug(titulo || path.basename(decodeURIComponent(new URL(url).pathname)).replace(/\.[a-z0-9]{2,5}$/i, ''), tipo);
      caminho = path.posix.join(construtora.id, id, `${base.startsWith(tipo) ? '' : `${tipo}-`}${base}-${hash.slice(0, 8)}.${extensao}`);
      this.#gravar(caminho, buffer);
    } else if (env.rebaixarAusentes && !this.existeNoDisco(igual)) {
      this.#gravar(caminho, buffer);
    }

    const versao = { sha256: hash, caminho, bytes: buffer.length, capturadoEm: agora };
    if (anterior) {
      Object.assign(anterior, { tipo, sha256: hash, caminho, mime, atualizadoEm: agora, ...validadores });
      anterior.versoes.push(versao);
      return 'atualizado';
    }
    dados.arquivos[chave] = { url: chave, tipo, titulo: titulo || null, sha256: hash, caminho, mime, primeiraCaptura: agora, atualizadoEm: agora, ...validadores, versoes: [versao] };
    return igual ? 'duplicado' : 'novo';
  }

  registrarVideo({ construtora, empreendimento, url, plataforma, titulo }) {
    const { dados } = this.empreendimento(construtora, empreendimento);
    const chave = normalizarUrl(url);
    if (dados.videos[chave]) return false;
    dados.videos[chave] = { url: chave, plataforma, titulo: titulo || null, primeiraCaptura: new Date().toISOString() };
    return true;
  }

  /** Atualiza as informações comerciais e guarda a versão anterior quando algo muda. */
  registrarInformacoes({ construtora, empreendimento, url, textoHash, informacoes, origem }) {
    const { dados } = this.empreendimento(construtora, empreendimento);
    const anterior = dados.informacoes;
    const mudou = JSON.stringify(anterior?.valores) !== JSON.stringify(informacoes);
    if (anterior && mudou) {
      dados.historicoInformacoes ??= [];
      dados.historicoInformacoes.push({ valores: anterior.valores, ate: new Date().toISOString() });
    }
    dados.informacoes = {
      url: normalizarUrl(url),
      textoHash,
      origem,
      atualizadoEm: mudou ? new Date().toISOString() : anterior.atualizadoEm,
      valores: informacoes,
    };
    return mudou;
  }
}
