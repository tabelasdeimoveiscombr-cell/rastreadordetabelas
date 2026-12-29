import { env } from '../config/env.js';
import { criarLogger } from '../utils/logger.js';
import { tentarLLM } from '../llm/provider.js';
import { normalizarUrl, sha256 } from '../storage/manifest.js';
import { assentar, exigirSemDesafio, navegar, sessaoExpirada } from '../browser/sessionManager.js';
import { semAcento } from '../browser/forms.js';

const EXT_DOCUMENTO = /\.(pdf|xlsx?|csv|docx?|pptx?|zip)$/i;
const EXT_IMAGEM = /\.(jpe?g|png|webp|avif|gif)$/i;
const EXT_VIDEO = /\.(mp4|webm|mov|m4v)$/i;
const LINK_RELEVANTE = /empreendimento|imove(l|is)|lancamento|em-(obras|construcao)|residencial|edificio|condominio|tabela|preco|material|materiais|download|book|corretor/;
const LINK_PROIBIDO = /logout|signout|\bsair\b|excluir|deletar|remover|cancelar|reserva|proposta|wp-admin|privacidade|termos|blog|noticia|trabalhe|contato|cadastro/;
const TITULO_GENERICO = /^(tabelas?|materia(l|is)|downloads?|documentos?|arquivos?|galeria|fotos|plantas?|videos?|imagens|bem.vindo|ola|area d|portal|corretor|imobiliaria|empreendimentos?|imoveis|menu|contato)/;

const MIME_EXT = {
  'application/pdf': 'pdf',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'text/csv': 'csv',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/zip': 'zip',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif',
};

const pausar = (min, max) => new Promise((r) => setTimeout(r, min + Math.random() * (max - min)));

function caminhoDe(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return '';
  }
}

/** Identifica o formato pelo conteúdo, porque servidores erram o Content-Type com frequência. */
export function detectarFormato(buffer, mime, url) {
  const inicio = buffer.subarray(0, 16);
  const ascii = inicio.toString('latin1');
  if (buffer.subarray(0, 1024).includes('%PDF-')) return { ext: 'pdf', mime: 'application/pdf' };
  if (inicio[0] === 0xff && inicio[1] === 0xd8) return { ext: 'jpg', mime: 'image/jpeg' };
  if (ascii.startsWith('\x89PNG')) return { ext: 'png', mime: 'image/png' };
  if (ascii.startsWith('GIF8')) return { ext: 'gif', mime: 'image/gif' };
  if (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
  if (ascii.slice(4, 12) === 'ftypavif') return { ext: 'avif', mime: 'image/avif' };
  const limpo = (mime ?? '').split(';')[0].trim().toLowerCase();
  const daUrl = caminhoDe(url).match(EXT_DOCUMENTO)?.[1]?.toLowerCase();
  if (ascii.startsWith('PK')) {
    const ext = ['xlsx', 'docx', 'pptx'].includes(MIME_EXT[limpo]) ? MIME_EXT[limpo] : ['xlsx', 'docx', 'pptx'].includes(daUrl) ? daUrl : 'zip';
    return { ext, mime: limpo || 'application/zip' };
  }
  if (inicio[0] === 0xd0 && inicio[1] === 0xcf) return { ext: ['xls', 'doc', 'ppt'].includes(daUrl) ? daUrl : (MIME_EXT[limpo] ?? 'xls'), mime: limpo || 'application/octet-stream' };
  if ((limpo === 'text/csv' || daUrl === 'csv') && !/^\s*</.test(ascii)) return { ext: 'csv', mime: 'text/csv' };
  return null;
}

/** Endereços a tentar, do original em alta para a versão exibida. */
export function candidatosOriginais(url) {
  const lista = [];
  const u = new URL(url);
  const embutida = /\/_next\/image|\/_vercel\/image/.test(u.pathname) ? u.searchParams.get('url') : null;
  const base = embutida ? new URL(embutida, u) : u;
  // WordPress grava miniaturas como nome-300x200.jpg ao lado do original.
  const semTamanho = new URL(base);
  semTamanho.pathname = base.pathname.replace(/-\d{2,4}x\d{2,4}(?=\.[a-z]+$)/i, '');
  lista.push(semTamanho.toString(), base.toString(), url);
  return [...new Set(lista)];
}

export function classificar({ url, texto = '', contexto = '', documento }) {
  const proprio = semAcento(`${decodeURI(caminhoDe(url)).split('/').slice(-2).join(' ')} ${texto}`).replace(/[-_]+/g, ' ');
  const testar = (t) => {
    if (/memorial/.test(t)) return 'memorial';
    if (/tabela|preco|valores|condicoes/.test(t)) return documento ? 'tabela' : null;
    if (/\b(book|folder|folheto|catalogo|apresentacao|revista|e ?book)\b/.test(t)) return documento ? 'book' : null;
    if (/planta|implantacao|pavimento|\btipo \d/.test(t)) return 'planta';
    if (documento) return null;
    if (/decorado/.test(t)) return 'decorado';
    if (/\bobras?\b|construcao|andamento/.test(t)) return 'obra';
    if (/fachada|perspectiva/.test(t)) return 'fachada';
    if (/piscina|academia|fitness|salao|playground|churrasqueira|lazer|rooftop|gourmet|brinquedoteca/.test(t)) return 'lazer';
    if (/banner|slide|hero/.test(t)) return 'banner';
    return null;
  };
  return testar(proprio) ?? testar(semAcento(contexto)) ?? null;
}

export function plataformaVideo(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^(www|m|player)\./, '');
  if (EXT_VIDEO.test(u.pathname)) return { plataforma: 'arquivo', url };
  if (host === 'youtu.be' && u.pathname.length > 1) return { plataforma: 'youtube', url: `https://www.youtube.com/watch?v=${u.pathname.slice(1)}` };
  if (/^youtube(-nocookie)?\.com$/.test(host)) {
    const id = u.searchParams.get('v') ?? u.pathname.match(/\/(?:embed|shorts|live)\/([\w-]{6,})/)?.[1];
    return id && id !== 'videoseries' ? { plataforma: 'youtube', url: `https://www.youtube.com/watch?v=${id}` } : null;
  }
  if (host === 'vimeo.com') {
    const id = u.pathname.match(/\/(?:video\/)?(\d{5,})/)?.[1];
    return id ? { plataforma: 'vimeo', url: `https://vimeo.com/${id}` } : null;
  }
  if (host === 'drive.google.com' && /\/(file\/d|drive\/folders)\/|\/open/.test(u.pathname)) return { plataforma: 'drive', url };
  return null;
}

async function rolarPagina(page) {
  await page.evaluate(async () => {
    const limite = Date.now() + 10000;
    for (let y = 0; y < document.body.scrollHeight && Date.now() < limite; y += 700) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 120));
    }
    window.scrollTo(0, 0);
  });
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
}

async function lerPagina(page) {
  return page.evaluate(() => {
    const limpar = (t, n = 160) => (t ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
    const absoluta = (u) => {
      try {
        const r = new URL(u, document.baseURI);
        return /^https?:$/.test(r.protocol) ? r.href : null;
      } catch {
        return null;
      }
    };
    const titulo = (el) => {
      for (let p = el.parentElement, n = 0; p && n < 7; p = p.parentElement, n += 1) {
        const h = p.querySelector('h1,h2,h3,h4,h5');
        if (h?.innerText?.trim()) return limpar(h.innerText, 80);
      }
      return '';
    };
    const estrutura = (el) => Boolean(el.closest('header, nav, footer, [role=navigation]'));

    const links = [...document.querySelectorAll('a[href]')]
      .map((a) => ({
        url: absoluta(a.getAttribute('href')),
        texto: limpar(a.innerText || a.getAttribute('aria-label') || a.title || a.querySelector('img')?.alt),
        contexto: titulo(a),
        download: a.hasAttribute('download'),
        estrutura: estrutura(a),
      }))
      .filter((l) => l.url);

    const imagens = [];
    const imagem = (url, el, extra = {}) => {
      const abs = url && !url.startsWith('data:') && absoluta(url);
      if (abs) imagens.push({ url: abs, texto: limpar(el?.alt || el?.title || ''), contexto: el ? titulo(el) : '', estrutura: el ? estrutura(el) : false, largura: 0, altura: 0, ...extra });
    };
    const maiorDoSrcset = (s) =>
      (s ?? '')
        .split(/,\s+(?=\S)/)
        .map((p) => p.trim().split(/\s+/))
        .map(([u, d]) => ({ u, n: parseFloat(d) || 1 }))
        .sort((a, b) => b.n - a.n)[0]?.u;
    for (const img of document.querySelectorAll('img')) {
      const maior = maiorDoSrcset(img.srcset || img.dataset.srcset) || img.dataset.src || img.dataset.lazySrc || img.dataset.original || img.dataset.largeImage || img.currentSrc || img.src;
      imagem(maior, img, { largura: img.naturalWidth, altura: img.naturalHeight });
    }
    for (const a of document.querySelectorAll('a[href]')) {
      if (/\.(jpe?g|png|webp|avif)(\?|$)/i.test(a.href)) imagem(a.getAttribute('href'), a.querySelector('img') ?? a, { ampliada: true });
    }
    for (const el of document.querySelectorAll('section, div, figure, li, a, span')) {
      const fundo = getComputedStyle(el).backgroundImage;
      if (!fundo.includes('url(') || el.clientWidth < 300 || el.clientHeight < 150) continue;
      for (const m of fundo.matchAll(/url\(["']?(.*?)["']?\)/g)) imagem(m[1], el, { banner: true });
    }
    imagem(document.querySelector('meta[property="og:image"]')?.content, null);

    const videos = [...document.querySelectorAll('video, video source, iframe')]
      .map((el) => ({ url: absoluta(el.getAttribute('src') || el.dataset.src || ''), texto: limpar(el.title), contexto: titulo(el) }))
      .filter((v) => v.url && v.url !== document.baseURI);

    // Cabeçalho e rodapé trazem o endereço da construtora, e não o do empreendimento.
    let texto = document.body.innerText ?? '';
    for (const e of document.querySelectorAll('header, footer, [data-elementor-type=header], [data-elementor-type=footer]')) {
      if (e.innerText?.trim()) texto = texto.replace(e.innerText.trim(), () => '');
    }

    const jsonLd = [...document.querySelectorAll('script[type="application/ld+json"]')].map((s) => s.textContent.slice(0, 20000));
    return {
      url: location.href,
      titulo: limpar(document.title),
      h1: limpar([...document.querySelectorAll('h1')].map((h) => h.innerText).find((t) => t?.trim()), 80),
      texto: texto.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').slice(0, 30000),
      links,
      imagens,
      videos,
      jsonLd,
    };
  });
}

/** Extração sem LLM: só devolve o que está literalmente na página. */
export function extrairPorHeuristica(pagina, camposExtras = []) {
  const { texto } = pagina;
  const achar = (padrao) => texto.match(padrao)?.[1]?.replace(/\s+/g, ' ').trim().slice(0, 300) ?? null;
  const rotulado = (nomes) => achar(new RegExp(`(?:^|\\n)[ ]*(?:${nomes})[ ]*[:\\n][\\s]*([^\\n]{2,200})`, 'i'));

  let enderecoLd = null;
  for (const bruto of pagina.jsonLd) {
    try {
      const dados = JSON.parse(bruto);
      const itens = [dados, ...(dados['@graph'] ?? [])].flat();
      const comEndereco = itens.find((i) => i?.address && /residence|apartment|realestate|house|accommodation/i.test([i['@type']].flat().join()));
      const e = comEndereco?.address;
      if (e) enderecoLd = typeof e === 'string' ? e : [e.streetAddress, e.addressLocality, e.addressRegion].filter(Boolean).join(', ');
    } catch {
      continue;
    }
  }

  // Quantidade de dormitórios é um número pequeno; metragem capturada por engano é descartada.
  const dormitorios = (v) => (v && !/\d[.,]\d|\d{2}/.test(v) ? v : null);
  const rotulosExtras = { dormitorios: 'dormit[oó]rios?|quartos?', areaPrivativa: '[aá]rea privativa', bairro: 'bairro', cidade: 'cidade' };
  return {
    nome: pagina.h1 || null,
    endereco: enderecoLd || rotulado('endere[cç]o|localiza[cç][aã]o') || achar(/((?:Rua|Avenida|Av\.|R\.|Alameda|Travessa)\s+[A-ZÀ-Ú][^\n]{3,120}?,?\s*(?:n[º°.]?\s*)?\d{1,5}[^\n]{0,60})/),
    statusObra: rotulado('status(?: da obra)?') || achar(/\b(breve lan[cç]amento|lan[cç]amento|em obras|em constru[cç][aã]o|pronto para morar|entregue|100% vendido)\b/i),
    previsaoEntrega: achar(/(?:previs[aã]o de entrega|entrega prevista|entrega)\s*(?:para|em|:)?\s*[:\n]?\s*((?:\d{1,2}\/)?\d{1,2}\/\d{4}|[a-zç]+\s*(?:de|\/)\s*\d{4}|\d{4})/i),
    condicoesPagamento: rotulado('condi[cç][oõ]es(?: de pagamento)?|forma de pagamento'),
    observacoesComerciais: rotulado('observa[cç][oõ]es'),
    extras: Object.fromEntries(camposExtras.map((c) => [c, (c === 'dormitorios' ? dormitorios : (v) => v)(rotulado(rotulosExtras[c] ?? c.replace(/([A-Z])/g, ' $1').replace(/[^\wÀ-ú ]/g, '').toLowerCase()))])),
  };
}

const juntar = (llm, base) =>
  Object.fromEntries(Object.entries(base).map(([k, v]) => [k, k === 'extras' ? juntar(llm.extras ?? {}, v) : (llm[k] ?? v)]));

export class Coletor {
  constructor({ contexto, page, construtora, manifesto, sinal }) {
    Object.assign(this, { contexto, page, construtora, manifesto, sinal });
    this.log = criarLogger(construtora.id);
    this.resumo = { paginas: 0, novos: [], atualizados: [], duplicados: 0, inalterados: 0, videosNovos: 0, informacoesAtualizadas: [], falhas: 0 };
    this.vistas = new Set();
    this.arquivosVistos = new Set();
    const padrao = construtora.seletoresCustomizados.padraoEmpreendimento;
    this.padrao = padrao ? new RegExp(padrao, 'i') : null;
    this.host = new URL(construtora.urlBase).hostname.replace(/^www\./, '');
  }

  #mesmoSite(url) {
    const h = new URL(url).hostname.replace(/^www\./, '');
    return h === this.host || h.endsWith(`.${this.host}`);
  }

  #ehEmpreendimento(url) {
    const caminho = caminhoDe(url);
    if (this.padrao) return this.padrao.test(caminho);
    return /\/(imove(l|is)|empreendimentos?|lancamentos?|residenciais)\/[^/]+\/?$/i.test(caminho);
  }

  /**
   * Visita as páginas a partir das URLs iniciais.
   * jaAberta: a página atual já é a área logada (alguns portais só liberam o conteúdo no próprio envio da senha).
   */
  async coletar(urls, { jaAberta = false, logado = false } = {}) {
    const fila = urls.map((url) => ({ url, nivel: 0 }));
    if (jaAberta) fila.unshift({ url: this.page.url(), nivel: 0, aberta: true });
    while (fila.length) {
      this.sinal.throwIfAborted();
      if (this.resumo.paginas >= env.limites.paginas) {
        this.log.aviso(`Limite de ${env.limites.paginas} páginas atingido (MAX_PAGINAS). Restaram ${fila.length} links.`);
        break;
      }
      const item = fila.shift();
      const chave = normalizarUrl(item.url);
      if (this.vistas.has(chave)) continue;
      this.vistas.add(chave);
      try {
        const novos = await this.#visitar(item, logado);
        if (item.nivel < 3) for (const url of novos) if (!this.vistas.has(normalizarUrl(url))) fila.push({ url, nivel: item.nivel + 1 });
      } catch (erro) {
        this.sinal.throwIfAborted();
        if (erro.name === 'IntervencaoNecessaria' || erro.sessaoPerdida) throw erro;
        this.resumo.falhas += 1;
        this.log.aviso(`Falha em ${item.url}: ${erro.message.split('\n')[0]}`);
      }
    }
    return this.resumo;
  }

  async #visitar({ url, aberta }, logado) {
    const { page, construtora } = this;
    const pdfsDaRede = [];
    const ouvir = (r) => {
      if (/application\/pdf/i.test(r.headers()['content-type'] ?? '')) pdfsDaRede.push(r.url());
    };
    page.on('response', ouvir);
    try {
      if (!aberta) {
        await pausar(env.atraso.paginaMin, env.atraso.paginaMax);
        const resposta = await navegar(page, url);
        await exigirSemDesafio(page, { leitura: true });
        if (resposta && resposta.status() >= 400) throw new Error(`HTTP ${resposta.status()}`);
        if (logado && (await sessaoExpirada(page, construtora))) throw Object.assign(new Error('a sessão expirou durante a coleta'), { sessaoPerdida: true });
      }
      this.resumo.paginas += 1;
      await rolarPagina(page);
      const pagina = await lerPagina(page);
      const { detalhe, links } = await this.#analisar(pagina);

      let empreendimento = null;
      if (detalhe) empreendimento = await this.#informacoes(pagina);
      this.log.info(`${detalhe ? `Empreendimento "${empreendimento}"` : 'Página'}: ${pagina.url}`);

      const nomeDo = (item) => empreendimento ?? (item.contexto && !TITULO_GENERICO.test(semAcento(item.contexto)) ? item.contexto : 'Geral');
      await this.#videos(pagina, nomeDo);
      await this.#documentos(pagina, pdfsDaRede, nomeDo);
      if (detalhe) await this.#imagens(pagina, empreendimento);
      if (logado) await this.#botoesDeDownload(nomeDo);
      return links;
    } finally {
      page.off('response', ouvir);
    }
  }

  async #analisar(pagina) {
    const internos = [];
    const unicos = new Set();
    for (const l of pagina.links) {
      const caminho = caminhoDe(l.url);
      const chave = normalizarUrl(l.url);
      if (!this.#mesmoSite(l.url) || EXT_DOCUMENTO.test(caminho) || EXT_IMAGEM.test(caminho) || EXT_VIDEO.test(caminho) || l.download) continue;
      if (unicos.has(chave) || this.vistas.has(chave) || LINK_PROIBIDO.test(semAcento(`${caminho} ${l.texto}`))) continue;
      unicos.add(chave);
      internos.push(l);
    }
    const certos = internos.filter((l) => this.#ehEmpreendimento(l.url));
    // Com padrão configurado o caminho é determinístico e não gasta LLM.
    if (this.padrao) {
      const tabelas = internos.filter((l) => /tabela|material|materiais|download/.test(semAcento(`${caminhoDe(l.url)} ${l.texto}`)));
      return { detalhe: this.#ehEmpreendimento(pagina.url), links: [...new Set([...certos, ...tabelas].map((l) => l.url))] };
    }
    const provaveis = internos.filter((l) => LINK_RELEVANTE.test(semAcento(`${caminhoDe(l.url)} ${l.texto}`)));
    const analise = await tentarLLM('analisar página', (llm) =>
      llm.analyzePage({ url: normalizarUrl(pagina.url), titulo: pagina.titulo, texto: pagina.texto, links: internos.map((l, i) => ({ i, texto: l.texto, url: normalizarUrl(l.url) })) }),
    );
    if (!analise) return { detalhe: this.#ehEmpreendimento(pagina.url), links: provaveis.map((l) => l.url) };
    const escolhidos = [...certos, ...analise.linksRelevantes.map((i) => internos[i])].map((l) => l.url);
    return { detalhe: analise.tipo === 'empreendimento' || this.#ehEmpreendimento(pagina.url), links: [...new Set(escolhidos)] };
  }

  async #informacoes(pagina) {
    const { construtora, manifesto } = this;
    const base = extrairPorHeuristica(pagina, construtora.camposExtras);
    const doTitulo = pagina.titulo.split(/\s[-–—|]\s/)[0].trim();
    const doCaminho = decodeURIComponent(caminhoDe(pagina.url).split('/').filter(Boolean).at(-1) ?? '').replace(/-/g, ' ');
    // O nome vem sempre da página (e não da LLM) para a pasta não mudar de um dia para o outro.
    const nome = base.nome || doTitulo || doCaminho;
    base.nome = nome;

    const textoHash = sha256(pagina.texto + JSON.stringify(construtora.camposExtras));
    const atual = manifesto.empreendimento(construtora, nome).dados.informacoes;
    if (atual?.textoHash === textoHash && atual.origem === 'llm') return nome;
    const llm = await tentarLLM('extrair informações', (l) =>
      l.extractPropertyData({ url: normalizarUrl(pagina.url), titulo: pagina.titulo, texto: pagina.texto, camposExtras: construtora.camposExtras }),
    );
    if (!llm && atual?.textoHash === textoHash) return nome;
    const mudou = manifesto.registrarInformacoes({
      construtora,
      empreendimento: nome,
      url: pagina.url,
      textoHash,
      informacoes: llm ? { ...juntar(llm, base), nome } : base,
      origem: llm ? 'llm' : 'heuristica',
    });
    if (mudou) this.resumo.informacoesAtualizadas.push(nome);
    return nome;
  }

  async #videos(pagina, nomeDo) {
    for (const v of [...pagina.videos, ...pagina.links]) {
      const video = plataformaVideo(v.url);
      if (!video) continue;
      const novo = this.manifesto.registrarVideo({ construtora: this.construtora, empreendimento: nomeDo(v), url: video.url, plataforma: video.plataforma, titulo: v.texto });
      if (novo) this.resumo.videosNovos += 1;
    }
  }

  async #documentos(pagina, pdfsDaRede, nomeDo) {
    const itens = pagina.links
      .filter((l) => EXT_DOCUMENTO.test(caminhoDe(l.url)) || l.download || (/tabela|\bpdf\b|baixar|download/.test(semAcento(l.texto)) && /drive\.google\.com\/file\/d\//.test(l.url)))
      .map((l) => ({ ...l, documento: true }));
    for (const url of pdfsDaRede) itens.push({ url, texto: '', contexto: pagina.h1, documento: true });
    const proprios = itens.filter((l) => !/politica|privacidade|termos-de-uso|lgpd|igualdade-salarial/.test(semAcento(l.url)));
    await this.#classificarEBaixar(proprios, nomeDo);
  }

  async #imagens(pagina, empreendimento) {
    const vistas = new Set();
    const itens = [];
    for (const img of pagina.imagens.toSorted((a, b) => Number(b.ampliada ?? 0) - Number(a.ampliada ?? 0))) {
      if (/\.svg$/i.test(caminhoDe(img.url)) || img.estrutura) continue;
      if (/logo|icone?s?\b|favicon|sprite|avatar|whatsapp|placeholder|selo|captcha|emoji|gravatar/.test(semAcento(`${caminhoDe(img.url)} ${img.texto}`))) continue;
      if (img.largura && (img.largura < 200 || img.altura < 150) && candidatosOriginais(img.url).length === 1) continue;
      if (/googleusercontent|gstatic|facebook|doubleclick|google-analytics|maps\.google/.test(new URL(img.url).hostname)) continue;
      const chave = normalizarUrl(candidatosOriginais(img.url)[0]);
      if (vistas.has(chave)) continue;
      vistas.add(chave);
      itens.push({ ...img, documento: false });
    }
    if (itens.length > env.limites.imagensPorPagina) this.log.aviso(`${itens.length} imagens na página; baixando as primeiras ${env.limites.imagensPorPagina}`);
    await this.#classificarEBaixar(itens.slice(0, env.limites.imagensPorPagina), () => empreendimento);
  }

  async #classificarEBaixar(itens, nomeDo) {
    const pendentes = [];
    for (const item of itens) {
      item.origens = item.documento ? [this.#urlDireta(item.url)] : candidatosOriginais(item.url);
      const chave = normalizarUrl(item.origens[0]);
      if (this.arquivosVistos.has(chave)) continue;
      this.arquivosVistos.add(chave);
      item.registro = this.manifesto.buscarArquivo(this.construtora, item.origens[0]);
      item.tipo = item.registro?.tipo ?? classificar(item) ?? (item.banner ? 'banner' : null);
      pendentes.push(item);
    }
    const ambiguos = pendentes.filter((i) => !i.tipo);
    for (let n = 0; n < ambiguos.length; n += 40) {
      const lote = ambiguos.slice(n, n + 40);
      const tipos = await tentarLLM('classificar arquivos', (llm) =>
        llm.classifyAssets(lote.map((x, i) => ({ i, arquivo: caminhoDe(x.origens[0]).slice(-120), texto: x.texto, contexto: x.contexto, formato: x.documento ? 'documento' : 'imagem' }))),
      );
      lote.forEach((x, i) => {
        x.tipo = tipos?.get(i) ?? null;
      });
    }
    for (const item of pendentes) {
      this.sinal.throwIfAborted();
      if (item.tipo === 'irrelevante' && !item.documento) continue;
      if (!item.tipo || item.tipo === 'irrelevante') item.tipo = item.documento ? 'documento' : 'imagem';
      try {
        await this.#baixar(item, nomeDo(item));
      } catch (erro) {
        this.sinal.throwIfAborted();
        this.resumo.falhas += 1;
        this.log.aviso(`Não baixado ${item.url}: ${erro.message.split('\n')[0]}`);
      }
    }
  }

  #urlDireta(url) {
    const id = url.match(/drive\.google\.com\/file\/d\/([\w-]+)/)?.[1];
    return id ? `https://drive.google.com/uc?export=download&id=${id}` : url;
  }

  async #baixar(item, empreendimento) {
    const { registro } = item;
    const headers = { Referer: this.page.url() };
    if (registro && (!env.rebaixarAusentes || this.manifesto.existeNoDisco(registro))) {
      if (registro.etag) headers['If-None-Match'] = registro.etag;
      if (registro.ultimaModificacao) headers['If-Modified-Since'] = registro.ultimaModificacao;
    }
    let motivo = 'sem resposta';
    for (const url of item.origens) {
      const resposta = await this.contexto.request.get(url, { headers, timeout: 90000, failOnStatusCode: false });
      try {
        if (resposta.status() === 304) {
          this.resumo.inalterados += 1;
          return;
        }
        if (!resposta.ok()) {
          motivo = `HTTP ${resposta.status()}`;
          continue;
        }
        const h = resposta.headers();
        if (Number(h['content-length']) > env.limites.arquivoBytes) throw new Error(`maior que o limite (${Math.round(h['content-length'] / 1048576)} MB)`);
        const buffer = await resposta.body();
        if (buffer.length > env.limites.arquivoBytes) throw new Error('maior que o limite');
        const formato = detectarFormato(buffer, h['content-type'], url);
        if (!formato || (!item.documento && !formato.mime.startsWith('image/'))) {
          motivo = `conteúdo inesperado (${h['content-type'] ?? 'sem tipo'})`;
          continue;
        }
        // A chave é sempre o primeiro candidato, para o arquivo ser reconhecido na próxima rodada.
        this.#registrar({ ...item, url: item.origens[0], empreendimento, buffer, formato, etag: h.etag, ultimaModificacao: h['last-modified'] });
        return;
      } finally {
        await resposta.dispose();
      }
    }
    throw new Error(motivo);
  }

  #registrar({ url, tipo, texto, empreendimento, buffer, formato, etag, ultimaModificacao }) {
    const nome = /^(baixar|download|clique|ver|abrir|pdf|tabela)?( aqui| pdf| tabela| mais)*$/.test(semAcento(texto)) ? '' : texto;
    const resultado = this.manifesto.registrarArquivo({
      construtora: this.construtora,
      empreendimento,
      url,
      tipo,
      titulo: nome,
      buffer,
      extensao: formato.ext,
      mime: formato.mime,
      etag,
      ultimaModificacao,
    });
    if (resultado === 'novo') this.resumo.novos.push({ tipo, empreendimento });
    else if (resultado === 'atualizado') this.resumo.atualizados.push({ tipo, empreendimento });
    else if (resultado === 'duplicado') this.resumo.duplicados += 1;
    else this.resumo.inalterados += 1;
  }

  /** Portais em SPA costumam baixar a tabela por botão, sem link. Só clica em botões de download explícitos. */
  async #botoesDeDownload(nomeDo) {
    const { page } = this;
    const alvos = await page.evaluate(() => {
      document.querySelectorAll('[data-rt-dl]').forEach((e) => e.removeAttribute('data-rt-dl'));
      const lista = [];
      for (const el of document.querySelectorAll('button, [role=button], a:not([href]), a[href="#"], a[href^="javascript:"]')) {
        const texto = (el.innerText || el.getAttribute('aria-label') || el.title || '').replace(/\s+/g, ' ').trim();
        const t = texto.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
        if (el.getBoundingClientRect().height === 0 || el.closest('form')) continue;
        if (!/\b(baixar|download|pdf)\b/.test(t) || /exclu|remov|cancel|reserv|propost|envi|compart|app\b/.test(t)) continue;
        let contexto = '';
        for (let p = el.parentElement, n = 0; p && n < 7 && !contexto; p = p.parentElement, n += 1) contexto = p.querySelector('h1,h2,h3,h4,h5')?.innerText?.trim().slice(0, 80) ?? '';
        el.setAttribute('data-rt-dl', String(lista.length));
        lista.push({ texto: texto.slice(0, 120), contexto });
      }
      return lista.slice(0, 40);
    });

    for (const [i, alvo] of alvos.entries()) {
      this.sinal.throwIfAborted();
      const origem = page.url();
      const popup = page.waitForEvent('popup', { timeout: 8000 }).catch(() => null);
      const download = page.waitForEvent('download', { timeout: 8000 }).catch(() => null);
      try {
        await page.locator(`[data-rt-dl="${i}"]`).click({ timeout: 5000 });
        const primeiro = await Promise.race([download.then((d) => d ?? popup), popup.then((p) => p ?? download)]);
        if (primeiro && 'suggestedFilename' in primeiro) {
          await this.#salvarDownload(primeiro, alvo, nomeDo(alvo));
        } else if (primeiro) {
          await primeiro.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
          const url = primeiro.url();
          await primeiro.close();
          if (/^https?:/.test(url)) await this.#classificarEBaixar([{ ...alvo, url, documento: true }], nomeDo);
        }
      } catch (erro) {
        this.sinal.throwIfAborted();
        this.resumo.falhas += 1;
        this.log.aviso(`Botão "${alvo.texto}": ${erro.message.split('\n')[0]}`);
      }
      if (page.url() !== origem) {
        await navegar(page, origem);
        break;
      }
      await assentar(page);
    }
  }

  async #salvarDownload(download, alvo, empreendimento) {
    const partes = [];
    let total = 0;
    for await (const parte of await download.createReadStream()) {
      total += parte.length;
      if (total > env.limites.arquivoBytes) throw new Error('maior que o limite');
      partes.push(parte);
    }
    const buffer = Buffer.concat(partes);
    const nomeArquivo = download.suggestedFilename();
    const formato = detectarFormato(buffer, '', `https://x/${encodeURIComponent(nomeArquivo)}`);
    if (!formato) throw new Error('formato de download não reconhecido');
    // Downloads gerados na hora têm URL blob: ou temporária; página + empreendimento + botão identificam o arquivo.
    const chave = new URL(this.page.url());
    chave.searchParams.set('botao', `${alvo.contexto}|${alvo.texto}`);
    const tipo = classificar({ url: `https://x/${encodeURIComponent(nomeArquivo)}`, texto: alvo.texto, contexto: alvo.contexto, documento: true }) ?? 'documento';
    this.#registrar({ url: chave.toString(), tipo, texto: nomeArquivo.replace(/\.[a-z0-9]+$/i, ''), empreendimento, buffer, formato });
  }
}
