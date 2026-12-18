/**
 * Janela de geração de Mapa ADC (10⁻⁶ mm²/s) e DWI Sintético (alto valor de b) a partir de séries DWI.
 *
 * Gera séries DICOM Part 10 derivadas 100% em memória local e insere na árvore do estudo atual,
 * permitindo usar Sonda, ROIs, MPR, Comparação e Exportação diretamente sobre o mapa calculado.
 */

import { imageLoader } from '@cornerstonejs/core';
import { wadouri } from '@cornerstonejs/dicom-image-loader';
import {
  type AmostraSinalCorte,
  calcularVolumeAdc,
  type CandidatoPilhaDwi,
  descobrirCandidatosDwi,
  type EntradaPilhaSelecionada,
  escalaSinalInstancia,
  extrairSinalIsotropicoCorte,
  LIMIAR_FUNDO_PADRAO_PCT,
  parearCortesDwi,
} from '../dwi/adc';
import { construirSerieDicomDerivada } from '../dwi/dicomDerivado';
import { formatDatePtBr } from '../io/dicomTime';
import type { PatientNode, StackNode, StudyNode } from '../io/organize';
import type { InstanceMeta } from '../io/types';
import { estado } from '../state/store';
import {
  abrirPilha2d,
  abrirPilhaEmSlotDisponivel,
  definirLayout,
  geometriaLayout,
  obterLayoutAtual,
} from '../viewer/viewport2d';
import { ehJanelaSecundaria, sincronizarCatalogoComSegundaJanela } from '../viewer/segundaJanela';
import { adicionarArquivosEmMemoria } from './abrirPasta';
import { marcarPilhaAtiva, renderizarPainelEstudos } from './painelEstudos';

export interface OpcoesDialogoMapaAdc {
  pilhaReferencia?: StackNode | null;
  obterImageIdDaInstancia?: (pilha: StackNode, indiceNaPilha: number) => string | null;
}

const DECODIFICACOES_SIMULTANEAS = 6;
const PRESETS_B_SINTETICO = [1400, 1500, 2000] as const;

const cacheImageIdPorFileId = new Map<string, string>();

let dialogo: HTMLDialogElement | undefined;

function localizarEstudoParaDwi(
  pilhaRef: StackNode | null | undefined,
): { paciente: PatientNode; estudo: StudyNode } | null {
  const pacientes = estado.resultado?.index.patients ?? [];
  if (pilhaRef) {
    for (const paciente of pacientes) {
      for (const estudo of paciente.studies) {
        if (estudo.series.some((s) => s.stacks.some((st) => st.id === pilhaRef.id))) {
          return { paciente, estudo };
        }
      }
    }
  }
  for (const paciente of pacientes) {
    for (const estudo of paciente.studies) {
      if (estudo.series.some((s) => s.modality === 'MR' && s.kind === 'imagem')) {
        return { paciente, estudo };
      }
    }
  }
  return null;
}

function obterImageId(
  inst: InstanceMeta,
  candidatos: CandidatoPilhaDwi[],
  arquivos: Map<string, File>,
  obterImageIdDaInstancia?: OpcoesDialogoMapaAdc['obterImageIdDaInstancia'],
): string | null {
  if (obterImageIdDaInstancia) {
    for (const c of candidatos) {
      const idx = c.pilha.instances.indexOf(inst);
      if (idx >= 0) {
        const idExistente = obterImageIdDaInstancia(c.pilha, idx);
        if (idExistente) return idExistente;
      }
    }
  }
  const emCache = cacheImageIdPorFileId.get(inst.fileId);
  if (emCache) return emCache;
  const arq = arquivos.get(inst.fileId);
  if (!arq) return null;
  const novoId = wadouri.fileManager.add(arq);
  cacheImageIdPorFileId.set(inst.fileId, novoId);
  return novoId;
}

function bytesParaFileDicom(bytes: Uint8Array, nome: string): File {
  const copia = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copia).set(bytes);
  return new File([copia], nome, { type: 'application/dicom' });
}

function encontrarPilhaDaSerie(seriesUid: string): StackNode | null {
  const pacientes = estado.resultado?.index.patients ?? [];
  for (const pac of pacientes) {
    for (const est of pac.studies) {
      const ser = est.series.find((s) => s.seriesInstanceUid === seriesUid);
      if (ser?.stacks[0]) return ser.stacks[0];
    }
  }
  return null;
}

function criarDialogo(): HTMLDialogElement {
  const d = document.createElement('dialog');
  d.id = 'dialogo-mapa-adc';
  d.setAttribute('aria-label', 'Gerar Mapa ADC e DWI Sintético');
  d.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') e.stopPropagation();
  });
  d.addEventListener('click', (e) => {
    if (e.target === d) d.close();
  });
  document.body.append(d);
  dialogo = d;
  return d;
}

export function abrirDialogoMapaAdc(opcoes: OpcoesDialogoMapaAdc = {}): void {
  const d = dialogo ?? criarDialogo();
  d.replaceChildren();

  const cab = document.createElement('div');
  cab.className = 'adc-cabecalho';
  const h2 = document.createElement('h2');
  h2.textContent = 'Mapa ADC e DWI Sintético';
  const btnFecharTopo = document.createElement('button');
  btnFecharTopo.type = 'button';
  btnFecharTopo.className = 'adc-fechar';
  btnFecharTopo.textContent = '✕';
  btnFecharTopo.title = 'Fechar (Esc)';
  btnFecharTopo.addEventListener('click', () => d.close());
  cab.append(h2, btnFecharTopo);
  d.append(cab);

  const contexto = localizarEstudoParaDwi(opcoes.pilhaReferencia ?? estado.pilhaAtiva);
  if (!contexto || !estado.resultado) {
    const msg = document.createElement('p');
    msg.className = 'cfg-aviso';
    msg.textContent =
      'Nenhum estudo de Ressonância Magnética (MR) aberto. Abra uma série de difusão (DWI) para calcular o mapa ADC.';
    const rod = document.createElement('div');
    rod.className = 'dados-pet-botoes';
    const fechar = document.createElement('button');
    fechar.type = 'button';
    fechar.textContent = 'Fechar';
    fechar.addEventListener('click', () => d.close());
    rod.append(fechar);
    d.append(msg, rod);
    if (!d.open) d.showModal();
    return;
  }

  const { paciente, estudo } = contexto;
  const candidatos = descobrirCandidatosDwi(estudo, opcoes.pilhaReferencia ?? estado.pilhaAtiva);

  if (candidatos.length === 0) {
    const msg = document.createElement('p');
    msg.className = 'cfg-aviso';
    msg.textContent =
      'Nenhuma pilha de RM monocromática compatível foi encontrada neste estudo para cálculo de difusão.';
    const rod = document.createElement('div');
    rod.className = 'dados-pet-botoes';
    const fechar = document.createElement('button');
    fechar.type = 'button';
    fechar.textContent = 'Fechar';
    fechar.addEventListener('click', () => d.close());
    rod.append(fechar);
    d.append(msg, rod);
    if (!d.open) d.showModal();
    return;
  }

  const subtitulo = document.createElement('p');
  subtitulo.className = 'adc-subtitulo';
  const dataTxt = formatDatePtBr(estudo.date);
  subtitulo.textContent = [paciente.name, dataTxt, estudo.description].filter(Boolean).join(' · ');
  d.append(subtitulo);

  // Lista de pilhas candidatas com checkbox + input de valor de b
  const secaoPilhasTitulo = document.createElement('div');
  secaoPilhasTitulo.className = 'adc-secao-titulo';
  const lblPilhas = document.createElement('span');
  lblPilhas.textContent = 'Pilhas DWI e valores de b (s/mm²)';
  secaoPilhasTitulo.append(lblPilhas);

  const btnSemB0 = document.createElement('button');
  btnSemB0.type = 'button';
  btnSemB0.className = 'adc-chip';
  btnSemB0.textContent = 'Ignorar b=0';
  btnSemB0.title = 'Desmarca b=0 quando já há outro b baixo (ex.: b=50), reduzindo o efeito de perfusão capilar';
  btnSemB0.hidden = true;
  secaoPilhasTitulo.append(btnSemB0);
  d.append(secaoPilhasTitulo);

  const listaPilhasEl = document.createElement('div');
  listaPilhasEl.className = 'adc-lista-pilhas';

  interface LinhaControlePilha {
    candidato: CandidatoPilhaDwi;
    check: HTMLInputElement;
    inputB: HTMLInputElement;
    linhaEl: HTMLElement;
  }

  const linhasControle: LinhaControlePilha[] = candidatos.map((cand) => {
    const linha = document.createElement('div');
    linha.className = 'adc-linha-pilha';

    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = cand.selecionadaPorPadrao;

    const info = document.createElement('label');
    info.className = 'adc-pilha-info';
    const numTxt = cand.serie.seriesNumber !== undefined ? `#${cand.serie.seriesNumber} · ` : '';
    const descTxt = cand.serie.description || 'RM';
    const subTxt = cand.pilha.label ? ` · ${cand.pilha.label}` : '';
    const inst0 = cand.pilha.instances[0];
    const matrizTxt = inst0?.columns && inst0.rows ? ` · ${inst0.columns}×${inst0.rows}` : '';

    const nomeSpan = document.createElement('span');
    nomeSpan.className = 'adc-pilha-nome';
    nomeSpan.textContent = `${numTxt}${descTxt}${subTxt}`;

    const metaSpan = document.createElement('span');
    metaSpan.className = 'adc-pilha-meta';
    metaSpan.textContent = `${cand.pilha.instances.length} cortes${matrizTxt}`;
    info.append(nomeSpan, metaSpan);
    info.addEventListener('click', () => {
      check.checked = !check.checked;
      atualizarValidacao();
    });

    const blocoB = document.createElement('div');
    blocoB.className = 'adc-bloco-b';
    const prefixoB = document.createElement('span');
    prefixoB.className = 'adc-prefixo-b';
    prefixoB.textContent = 'b =';

    const inputB = document.createElement('input');
    inputB.type = 'number';
    inputB.min = '0';
    inputB.max = '20000';
    inputB.step = '10';
    inputB.placeholder = 's/mm²';
    if (cand.valorB !== undefined) inputB.value = String(cand.valorB);

    const badge = document.createElement('span');
    badge.className =
      cand.origemB === 'cabecalho' ? 'adc-badge ok' : 'adc-badge atencao';
    badge.textContent =
      cand.origemB === 'cabecalho'
        ? 'DICOM'
        : cand.origemB === 'descricao'
          ? 'descrição'
          : 'manual';
    badge.title =
      cand.origemB === 'cabecalho'
        ? 'Valor de b lido diretamente do cabeçalho DICOM'
        : cand.origemB === 'descricao'
          ? 'Valor de b sugerido pela descrição da série — confira antes de gerar'
          : 'Tag de valor de b ausente no DICOM — informe manualmente';

    blocoB.append(prefixoB, inputB, badge);
    linha.append(check, info, blocoB);
    listaPilhasEl.append(linha);

    check.addEventListener('change', () => atualizarValidacao());
    inputB.addEventListener('input', () => {
      if (!check.checked && inputB.value.trim() !== '') check.checked = true;
      atualizarValidacao();
    });

    return { candidato: cand, check, inputB, linhaEl: linha };
  });

  d.append(listaPilhasEl);

  btnSemB0.addEventListener('click', () => {
    for (const l of linhasControle) {
      const b = Number(l.inputB.value);
      if (l.check.checked && l.inputB.value.trim() !== '' && b === 0) {
        l.check.checked = false;
      }
    }
    atualizarValidacao();
  });

  // Parâmetros do cálculo
  const gradeOpcoes = document.createElement('div');
  gradeOpcoes.className = 'adc-opcoes';

  // 1. Limiar de ruído de fundo
  const linhaLimiar = document.createElement('div');
  linhaLimiar.className = 'adc-opcao-linha';
  const rotLimiar = document.createElement('label');
  rotLimiar.textContent = 'Máscara de fundo (ar/ruído)';
  rotLimiar.title = 'Zera voxels cujo sinal no menor valor de b esteja abaixo desta porcentagem';
  const ctrlLimiar = document.createElement('div');
  ctrlLimiar.className = 'adc-slider-wrap';
  const sliderLimiar = document.createElement('input');
  sliderLimiar.type = 'range';
  sliderLimiar.min = '0';
  sliderLimiar.max = '25';
  sliderLimiar.step = '0.5';
  sliderLimiar.value = String(LIMIAR_FUNDO_PADRAO_PCT);
  const valLimiar = document.createElement('span');
  valLimiar.className = 'adc-slider-val';
  valLimiar.textContent = `${LIMIAR_FUNDO_PADRAO_PCT}%`;
  sliderLimiar.addEventListener('input', () => {
    valLimiar.textContent = `${Number(sliderLimiar.value).toLocaleString('pt-BR')}%`;
  });
  ctrlLimiar.append(sliderLimiar, valLimiar);
  linhaLimiar.append(rotLimiar, ctrlLimiar);

  // 2. DWI sintético (alto b)
  const linhaSintetico = document.createElement('div');
  linhaSintetico.className = 'adc-opcao-linha';
  const lblSintetico = document.createElement('label');
  lblSintetico.className = 'adc-check-inline';
  const checkSintetico = document.createElement('input');
  checkSintetico.type = 'checkbox';
  checkSintetico.checked = false;
  const txtSintetico = document.createElement('span');
  txtSintetico.textContent = 'Gerar também DWI sintético (alto b)';
  lblSintetico.append(checkSintetico, txtSintetico);

  const ctrlSintetico = document.createElement('div');
  ctrlSintetico.className = 'adc-sintetico-ctrl';
  const inputBSintetico = document.createElement('input');
  inputBSintetico.type = 'number';
  inputBSintetico.min = '100';
  inputBSintetico.max = '10000';
  inputBSintetico.step = '50';
  inputBSintetico.value = '1400';
  inputBSintetico.title = 'Valor de b extrapolado (s/mm²)';
  inputBSintetico.addEventListener('focus', () => {
    checkSintetico.checked = true;
  });

  const chipsSintetico = document.createElement('div');
  chipsSintetico.className = 'adc-chips';
  for (const presetB of PRESETS_B_SINTETICO) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'adc-chip';
    chip.textContent = `b=${presetB}`;
    chip.addEventListener('click', () => {
      checkSintetico.checked = true;
      inputBSintetico.value = String(presetB);
      atualizarEstiloChips();
    });
    chipsSintetico.append(chip);
  }
  const atualizarEstiloChips = () => {
    const valAtual = Number(inputBSintetico.value);
    const botoes = chipsSintetico.querySelectorAll<HTMLButtonElement>('button');
    botoes.forEach((btn, i) => {
      btn.classList.toggle(
        'ativo',
        checkSintetico.checked && PRESETS_B_SINTETICO[i] === valAtual,
      );
    });
  };
  checkSintetico.addEventListener('change', atualizarEstiloChips);
  inputBSintetico.addEventListener('input', atualizarEstiloChips);
  atualizarEstiloChips();

  ctrlSintetico.append(inputBSintetico, chipsSintetico);
  linhaSintetico.append(lblSintetico, ctrlSintetico);

  // 3. Abrir lado a lado
  const linhaLadoALado = document.createElement('div');
  linhaLadoALado.className = 'adc-opcao-linha';
  const lblLadoALado = document.createElement('label');
  lblLadoALado.className = 'adc-check-inline';
  const checkLadoALado = document.createElement('input');
  checkLadoALado.type = 'checkbox';
  checkLadoALado.checked = true;
  const txtLadoALado = document.createElement('span');
  txtLadoALado.textContent = 'Abrir série(s) gerada(s) lado a lado com o exame atual';
  lblLadoALado.append(checkLadoALado, txtLadoALado);
  linhaLadoALado.append(lblLadoALado);

  gradeOpcoes.append(linhaLimiar, linhaSintetico, linhaLadoALado);
  d.append(gradeOpcoes);

  // Resumo / avisos em tempo real
  const caixaStatus = document.createElement('div');
  caixaStatus.className = 'adc-status';
  d.append(caixaStatus);

  const barraProgresso = document.createElement('progress');
  barraProgresso.className = 'adc-progresso';
  barraProgresso.hidden = true;
  d.append(barraProgresso);

  const botoes = document.createElement('div');
  botoes.className = 'dados-pet-botoes';
  const btnGerar = document.createElement('button');
  btnGerar.type = 'button';
  btnGerar.className = 'primario';
  btnGerar.textContent = 'Gerar Mapa ADC';
  const btnCancelar = document.createElement('button');
  btnCancelar.type = 'button';
  btnCancelar.textContent = 'Cancelar';
  btnCancelar.addEventListener('click', () => d.close());
  botoes.append(btnGerar, btnCancelar);
  d.append(botoes);

  function obterEntradasSelecionadas(): { entradas: EntradaPilhaSelecionada[]; faltaValorB: boolean } {
    const entradas: EntradaPilhaSelecionada[] = [];
    let faltaValorB = false;
    for (const l of linhasControle) {
      l.linhaEl.classList.toggle('desmarcada', !l.check.checked);
      if (!l.check.checked) continue;
      const bruto = l.inputB.value.trim().replace(',', '.');
      if (bruto === '') {
        faltaValorB = true;
        continue;
      }
      const b = Number(bruto);
      if (!Number.isFinite(b) || b < 0) {
        faltaValorB = true;
        continue;
      }
      entradas.push({ pilha: l.candidato.pilha, valorB: b });
    }
    return { entradas, faltaValorB };
  }

  function atualizarTextoBotaoGerar(): void {
    btnGerar.textContent = checkSintetico.checked
      ? 'Gerar ADC + DWI Sintético'
      : 'Gerar Mapa ADC';
  }
  checkSintetico.addEventListener('change', atualizarTextoBotaoGerar);

  function atualizarValidacao(): ReturnType<typeof parearCortesDwi> | null {
    atualizarTextoBotaoGerar();
    const { entradas, faltaValorB } = obterEntradasSelecionadas();

    const bsMarcados = entradas.map((e) => e.valorB);
    const temB0 = bsMarcados.includes(0);
    const naoZero = new Set(bsMarcados.filter((b) => b > 0));
    const temBBaixoNaoZero = [...naoZero].some((b) => b <= 150);
    btnSemB0.hidden = !(temB0 && naoZero.size >= 2 && temBBaixoNaoZero);

    caixaStatus.replaceChildren();
    if (faltaValorB) {
      caixaStatus.className = 'adc-status erro';
      caixaStatus.textContent = 'Informe o valor de b (s/mm²) para todas as pilhas marcadas.';
      btnGerar.disabled = true;
      return null;
    }

    const pareado = parearCortesDwi(entradas);
    if (!pareado.ok) {
      caixaStatus.className = 'adc-status erro';
      caixaStatus.textContent = pareado.erro.message;
      btnGerar.disabled = true;
      return pareado;
    }

    btnGerar.disabled = false;
    caixaStatus.className = pareado.avisos.length > 0 ? 'adc-status aviso' : 'adc-status ok';
    const resumo = document.createElement('div');
    const metodoTxt =
      pareado.valoresB.length === 2 ? '2 pontos' : `mínimos quadrados (${pareado.valoresB.length} valores de b)`;
    resumo.textContent = `✓ ${pareado.cortes.length} cortes pareados · b = ${pareado.valoresB.join(', ')} s/mm² (${metodoTxt}) · Unidade: 10⁻⁶ mm²/s`;
    caixaStatus.append(resumo);

    for (const av of pareado.avisos) {
      const linhaAv = document.createElement('div');
      linhaAv.className = 'adc-aviso-item';
      linhaAv.textContent = `⚠ ${av.message}`;
      caixaStatus.append(linhaAv);
    }
    return pareado;
  }

  atualizarValidacao();

  btnGerar.addEventListener('click', () => {
    void executarGeracao();
  });

  async function executarGeracao(): Promise<void> {
    const pareado = atualizarValidacao();
    if (!pareado || !pareado.ok || !estado.resultado) return;

    let bSintetico: number | undefined;
    if (checkSintetico.checked) {
      const n = Number(inputBSintetico.value.trim().replace(',', '.'));
      if (!Number.isFinite(n) || n < 50 || n > 20_000) {
        caixaStatus.className = 'adc-status erro';
        caixaStatus.textContent = 'Informe um valor de b sintético válido (entre 50 e 20.000 s/mm²).';
        return;
      }
      bSintetico = Math.round(n);
    }

    const arquivosAtuais = estado.resultado.arquivos;
    const todasInstanciasUnicas = new Map<string, InstanceMeta>();
    for (const corte of pareado.cortes) {
      for (const grupo of corte.amostras) {
        for (const inst of grupo.instancias) {
          todasInstanciasUnicas.set(inst.fileId, inst);
        }
      }
    }

    const listaParaCarregar = [...todasInstanciasUnicas.values()];
    const totalImgs = listaParaCarregar.length;

    btnGerar.disabled = true;
    btnCancelar.disabled = true;
    barraProgresso.hidden = false;
    barraProgresso.max = Math.max(1, totalImgs);
    barraProgresso.value = 0;

    interface DadosDecodificados {
      pixels: ArrayLike<number>;
      jaEscalado: boolean;
      slope?: number;
      intercept?: number;
    }
    const decodificados = new Map<string, DadosDecodificados>();

    try {
      let cursor = 0;
      let concluidas = 0;

      const trabalhador = async (): Promise<void> => {
        for (;;) {
          const i = cursor++;
          if (i >= totalImgs) return;
          const inst = listaParaCarregar[i]!;
          const imageId = obterImageId(
            inst,
            candidatos,
            arquivosAtuais,
            opcoes.obterImageIdDaInstancia,
          );
          if (!imageId) {
            throw new Error(`Arquivo da imagem "${inst.fileId}" não encontrado em memória.`);
          }
          const img = await imageLoader.loadAndCacheImage(imageId);
          const pixels = img.getPixelData();
          const jaEscalado = Boolean(
            (img as { isPreScaled?: boolean; preScale?: { scaled?: boolean } }).isPreScaled ||
              (img as { preScale?: { scaled?: boolean } }).preScale?.scaled,
          );
          decodificados.set(inst.fileId, {
            pixels,
            jaEscalado,
            ...(typeof img.slope === 'number' ? { slope: img.slope } : {}),
            ...(typeof img.intercept === 'number' ? { intercept: img.intercept } : {}),
          });
          concluidas++;
          barraProgresso.value = concluidas;
          btnGerar.textContent = `Lendo DWI (${concluidas}/${totalImgs})…`;
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(DECODIFICACOES_SIMULTANEAS, totalImgs) }, () => trabalhador()),
      );

      btnGerar.textContent = 'Calculando ADC…';
      await new Promise((r) => setTimeout(r, 0));

      const refAncora0 = pareado.cortes[0]!.ancora;
      const rows = refAncora0.rows!;
      const columns = refAncora0.columns!;
      const totalPixels = rows * columns;

      const fatiasSinal: AmostraSinalCorte[][] = pareado.cortes.map((corte) =>
        corte.amostras.map((amostra) => {
          const camadas = amostra.instancias.map((inst) => {
            const dec = decodificados.get(inst.fileId)!;
            return {
              pixels: dec.pixels,
              escala: escalaSinalInstancia(inst, dec.jaEscalado, dec.slope, dec.intercept),
            };
          });
          return {
            valorB: amostra.valorB,
            sinal: extrairSinalIsotropicoCorte(camadas, totalPixels),
          };
        }),
      );

      const limiarFundoPct = Number(sliderLimiar.value);
      const volumeCalculado = calcularVolumeAdc({
        rows,
        columns,
        fatias: fatiasSinal,
        limiarFundoPct,
        ...(bSintetico !== undefined ? { bSintetico } : {}),
      });

      const maiorNumeroSerie = estudo.series.reduce(
        (acc, s) => Math.max(acc, s.seriesNumber ?? 0),
        0,
      );
      const proximoNumeroBase = Math.max(maiorNumeroSerie + 1, 901);
      const ancoras = pareado.cortes.map((c) => c.ancora);
      const rotuloBs = pareado.valoresB.map((b) => `b${b}`).join('/');

      const serieAdc = construirSerieDicomDerivada({
        tipo: 'adc',
        ancoras,
        fatiasPixels: volumeCalculado.fatiasAdc,
        rows,
        columns,
        seriesDescription: `Mapa ADC (${rotuloBs})`,
        seriesNumber: proximoNumeroBase,
        janela: volumeCalculado.janelaAdc,
      });

      const candidatosDicom: Array<{ path: string; obter(): Promise<File> }> = serieAdc.arquivos.map(
        (arq) => {
          const f = bytesParaFileDicom(arq.bytes, arq.nomeArquivo);
          return { path: `derivados/${serieAdc.seriesInstanceUid}/${arq.nomeArquivo}`, obter: async () => f };
        },
      );

      let uidSerieSintetica: string | undefined;
      if (volumeCalculado.dwiSintetico) {
        const serieSint = construirSerieDicomDerivada({
          tipo: 'dwi-sintetico',
          ancoras,
          fatiasPixels: volumeCalculado.dwiSintetico.fatias,
          rows,
          columns,
          seriesDescription: `DWI Calculado b=${volumeCalculado.dwiSintetico.valorB} (${rotuloBs})`,
          seriesNumber: proximoNumeroBase + 1,
          janela: volumeCalculado.dwiSintetico.janela,
          valorBSintetico: volumeCalculado.dwiSintetico.valorB,
        });
        uidSerieSintetica = serieSint.seriesInstanceUid;
        for (const arq of serieSint.arquivos) {
          const f = bytesParaFileDicom(arq.bytes, arq.nomeArquivo);
          candidatosDicom.push({
            path: `derivados/${serieSint.seriesInstanceUid}/${arq.nomeArquivo}`,
            obter: async () => f,
          });
        }
      }

      const novoResultado = await adicionarArquivosEmMemoria(candidatosDicom, estado.resultado);
      if (estado.resultado !== novoResultado) {
        estado.resultado = novoResultado;
        const listaEl = document.getElementById('lista-estudos');
        if (listaEl) {
          renderizarPainelEstudos(listaEl, novoResultado.index);
          marcarPilhaAtiva(listaEl, estado.pilhaAtiva?.id ?? null);
        }
        if (!ehJanelaSecundaria()) sincronizarCatalogoComSegundaJanela();
      }

      const pilhaAdc = encontrarPilhaDaSerie(serieAdc.seriesInstanceUid);
      const pilhaSint = uidSerieSintetica ? encontrarPilhaDaSerie(uidSerieSintetica) : null;

      d.close();

      if (pilhaAdc) {
        if (checkLadoALado.checked) {
          const { colunas, linhas } = geometriaLayout(obterLayoutAtual());
          const quadrosAtuais = colunas * linhas;
          const necessarios = pilhaSint ? 3 : 2;
          if (quadrosAtuais < necessarios) {
            await definirLayout(necessarios >= 3 ? '1x3' : '1x2');
          }
          await abrirPilhaEmSlotDisponivel(pilhaAdc);
          if (pilhaSint) {
            await abrirPilhaEmSlotDisponivel(pilhaSint);
          }
        } else {
          await abrirPilha2d(pilhaAdc);
        }
        const listaEl = document.getElementById('lista-estudos');
        if (listaEl) marcarPilhaAtiva(listaEl, estado.pilhaAtiva?.id ?? null);
      }
    } catch (e) {
      caixaStatus.className = 'adc-status erro';
      caixaStatus.textContent = `Falha ao gerar o mapa ADC: ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      barraProgresso.hidden = true;
      btnGerar.disabled = false;
      btnCancelar.disabled = false;
      atualizarTextoBotaoGerar();
    }
  }

  if (!d.open) d.showModal();
}
