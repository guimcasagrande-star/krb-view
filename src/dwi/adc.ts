/**
 * Cálculo puro de Mapa ADC (10⁻⁶ mm²/s) e DWI Sintético (alto valor de b) a partir de pilhas DWI.
 *
 * Sem dependências de DOM ou Cornerstone, para que toda a física, pareamento espacial,
 * desescala quantitativa (incluindo Philips 2005,100D/100E) e ajuste monoexponencial
 * sejam verificados em testes unitários.
 */

import { dot, sameOrientation, sliceNormal } from '../io/geometry';
import type { SeriesNode, StackNode, StudyNode } from '../io/organize';
import type { InstanceMeta, Issue } from '../io/types';

/** Teto físico para armazenamento inteiro em 10⁻⁶ mm²/s (5,0 × 10⁻³ mm²/s; água livre a 37 °C ≈ 3000). */
export const ADC_TETO_1E6 = 5000;

/** Limiar padrão de máscara de fundo (% do percentil 98 do menor valor de b). */
export const LIMIAR_FUNDO_PADRAO_PCT = 4;

/** Marcador colocado em ImageType dos mapas ADC gerados pelo app (garante unidade 10⁻⁶ mm²/s conhecida). */
export const TOKEN_ADC_1E6 = 'VISU_ADC_1E6';

/** Marcador colocado em ImageType dos DWIs sintéticos gerados pelo app. */
export const TOKEN_DWI_SINTETICO = 'VISU_CDWI';

const TOKENS_MAPA_DERIVADO = new Set([
  'ADC',
  'DADC',
  'EADC',
  'EXP',
  'FA',
  'COLORFA',
  TOKEN_ADC_1E6,
  TOKEN_DWI_SINTETICO,
]);

export type OrigemValorB = 'cabecalho' | 'descricao' | 'manual';

export interface CandidatoPilhaDwi {
  pilha: StackNode;
  serie: SeriesNode;
  /** Valor de b detectado ou sugerido (undefined quando exige preenchimento manual). */
  valorB?: number;
  origemB: OrigemValorB;
  /** Verdadeiro se pertence ao grupo principal pré-selecionado para o cálculo. */
  selecionadaPorPadrao: boolean;
}

export interface EntradaPilhaSelecionada {
  pilha: StackNode;
  valorB: number;
}

export interface GrupoValorBCorte {
  valorB: number;
  /** Uma instância (trace/isotrópico) ou múltiplas direções na mesma posição espacial. */
  instancias: InstanceMeta[];
}

export interface CortePareadoDwi {
  /** Instância âncora (menor valor de b), da qual o corte derivado herda a geometria espacial. */
  ancora: InstanceMeta;
  /** Posição em mm ao longo da normal do corte (quando há geometria 3D). */
  posicaoMm?: number;
  /** Amostras ordenadas por valor de b crescente. */
  amostras: GrupoValorBCorte[];
}

export type ResultadoPareamentoDwi =
  | {
      ok: true;
      valoresB: number[];
      cortes: CortePareadoDwi[];
      avisos: Issue[];
    }
  | {
      ok: false;
      erro: Issue;
    };

export interface EscalaLinearSinal {
  /** sinalFisico = pixel * fator + offset */
  fator: number;
  offset: number;
  usouEscalaPhilips: boolean;
}

export interface AmostraSinalCorte {
  valorB: number;
  /** Sinal físico já normalizado (ou média geométrica das direções naquele corte e b). */
  sinal: Float32Array;
}

export interface OpcoesCalculoVolumeAdc {
  rows: number;
  columns: number;
  /** Fatias pareadas, cada uma com as matrizes 2D de sinal físico ordenadas por b crescente. */
  fatias: AmostraSinalCorte[][];
  /** Limiar de fundo como % do percentil 98 do sinal no menor valor de b (0 a 40). */
  limiarFundoPct?: number;
  /** Teto em 10⁻⁶ mm²/s (padrão 5000). */
  tetoAdc1e6?: number;
  /** Se informado (ex.: 1400 ou 1500), calcula também o volume de DWI sintético nesse valor de b. */
  bSintetico?: number;
}

export interface ResultadoVolumeAdc {
  /** Pixels inteiros de cada fatia de ADC em 10⁻⁶ mm²/s. */
  fatiasAdc: Uint16Array[];
  janelaAdc: { center: number; width: number };
  /** Limiar absoluto aplicado sobre o sinal do menor valor de b. */
  limiarSinalAbsoluto: number;
  /** Presente quando `bSintetico` foi solicitado. */
  dwiSintetico?: {
    valorB: number;
    fatias: Uint16Array[];
    janela: { center: number; width: number };
  };
}

// ---------------------------------------------------------------------------
// Identificação de mapas ADC e candidatos DWI
// ---------------------------------------------------------------------------

/** Verdadeiro quando a pilha é um mapa ADC com unidade confirmada em 10⁻⁶ mm²/s. */
export function ehPilhaAdc1e6(stack: StackNode): boolean {
  const inst = stack.instances[0];
  if (!inst) return false;
  if (inst.imageType.some((t) => t.trim().toUpperCase() === TOKEN_ADC_1E6)) return true;
  const rt = inst.rescaleType?.trim().toLowerCase().replace(/\s+/g, '');
  return rt === '10^-6mm2/s' || rt === '10-6mm2/s' || rt === '10^-6mm^2/s';
}

/** Verdadeiro se a pilha já é um mapa derivado de difusão (ADC, eADC, FA...), não devendo entrar como entrada DWI. */
export function ehMapaDifusaoDerivado(stack: StackNode): boolean {
  if (ehPilhaAdc1e6(stack)) return true;
  for (const inst of stack.instances) {
    if (inst.imageType.some((t) => TOKENS_MAPA_DERIVADO.has(t.trim().toUpperCase()))) {
      return true;
    }
  }
  return false;
}

/** Sugere um valor de b a partir de um rótulo/descrição quando houver um único padrão inequívoco `b=800` / `b800`. */
export function sugerirValorBDeTexto(texto: string | undefined): number | undefined {
  if (!texto) return undefined;
  // Nunca sugere valor de b para descrições de mapas derivados (ADC, eADC, FA) ou faixas "b50_800" / "b50/800"
  if (/(?:^|[^a-z])(adc|dadc|eadc|colorfa)(?:$|[^a-z])/i.test(texto)) return undefined;
  if (/(?:^|[\s([,;/_-])b\s*[=:_]?\s*\d{1,4}\s*[/\\_-]\s*(?:b\s*[=:_]?\s*)?\d{2,4}(?=$|[\s)\],;/_-])/i.test(texto)) {
    return undefined;
  }
  const regex = /(?:^|[\s([,;/_-])b\s*[=:_]?\s*(\d{1,4})(?=$|[\s)\],;/_-])/gi;
  const encontrados = new Set<number>();
  let m: RegExpExecArray | null;
  while ((m = regex.exec(texto)) !== null) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n >= 0 && n <= 10_000) encontrados.add(n);
  }
  if (encontrados.size !== 1) return undefined;
  return [...encontrados][0];
}

function extrairValorBDaPilha(
  pilha: StackNode,
  serie: SeriesNode,
): { valorB?: number; origemB: OrigemValorB } {
  const valoresCabecalho = new Set<number>();
  let todosTem = pilha.instances.length > 0;
  for (const inst of pilha.instances) {
    if (inst.diffusionBValue === undefined) {
      todosTem = false;
    } else {
      valoresCabecalho.add(inst.diffusionBValue);
    }
  }
  if (todosTem && valoresCabecalho.size === 1) {
    return { valorB: [...valoresCabecalho][0]!, origemB: 'cabecalho' };
  }

  const deRotulo = sugerirValorBDeTexto(pilha.label) ?? sugerirValorBDeTexto(serie.description);
  if (deRotulo !== undefined) {
    return { valorB: deRotulo, origemB: 'descricao' };
  }
  return { origemB: 'manual' };
}

function temPistaDwiNaSerie(serie: SeriesNode, pilha: StackNode): boolean {
  if (pilha.instances.some((i) => i.diffusionBValue !== undefined)) return true;
  if (pilha.instances.some((i) => i.imageType.some((t) => /DIFF|DWI|TRACEW|ISOTROPIC/i.test(t)))) {
    return true;
  }
  if (/\b(DWI|DIFF|DIFUS[AÃ]O|EP2D|RESOLVE|FOCUS|TRACE)\b/i.test(serie.description)) return true;
  if (sugerirValorBDeTexto(serie.description) !== undefined) return true;
  if (sugerirValorBDeTexto(pilha.label) !== undefined) return true;
  return false;
}

function geometriasCompativeis(a: StackNode, b: StackNode): boolean {
  const ia = a.instances[0];
  const ib = b.instances[0];
  if (!ia || !ib) return false;
  if (!ia.rows || !ia.columns || ia.rows !== ib.rows || ia.columns !== ib.columns) return false;
  if ((ia.samplesPerPixel ?? 1) !== 1 || (ib.samplesPerPixel ?? 1) !== 1) return false;
  if (ia.imageOrientationPatient && ib.imageOrientationPatient) {
    if (!sameOrientation(ia.imageOrientationPatient, ib.imageOrientationPatient)) return false;
  }
  if (ia.pixelSpacing && ib.pixelSpacing) {
    const dr = Math.abs(ia.pixelSpacing[0] - ib.pixelSpacing[0]) / Math.max(ia.pixelSpacing[0], 1e-6);
    const dc = Math.abs(ia.pixelSpacing[1] - ib.pixelSpacing[1]) / Math.max(ia.pixelSpacing[1], 1e-6);
    if (dr > 0.02 || dc > 0.02) return false;
  }
  return true;
}

/**
 * Descobre pilhas MR candidatas a DWI dentro do estudo, ancorando na geometria da série
 * DWI ativa (ou na melhor série DWI do estudo quando o usuário abriu a ferramenta a partir de um T2/T1).
 */
export function descobrirCandidatosDwi(
  estudo: StudyNode,
  pilhaAtiva?: StackNode | null,
): CandidatoPilhaDwi[] {
  const todasMr: Array<{ serie: SeriesNode; pilha: StackNode }> = [];
  for (const serie of estudo.series) {
    if (serie.kind !== 'imagem' || serie.modality !== 'MR') continue;
    for (const pilha of serie.stacks) {
      if (pilha.instances.length === 0) continue;
      if ((pilha.instances[0]?.samplesPerPixel ?? 1) !== 1) continue;
      if (ehMapaDifusaoDerivado(pilha)) continue;
      todasMr.push({ serie, pilha });
    }
  }
  if (todasMr.length === 0) return [];

  const entradaAtiva = pilhaAtiva ? todasMr.find((e) => e.pilha.id === pilhaAtiva.id) : undefined;
  let ancora = entradaAtiva;

  // Se a pilha ativa não parece DWI (ex.: usuário está olhando o T2 axial), procura a melhor série DWI do estudo
  const ativaEhDwi =
    entradaAtiva &&
    (temPistaDwiNaSerie(entradaAtiva.serie, entradaAtiva.pilha) || entradaAtiva.serie.stacks.length >= 2);
  if (!ativaEhDwi) {
    const comDwi = todasMr.filter((e) => temPistaDwiNaSerie(e.serie, e.pilha));
    if (comDwi.length > 0) {
      ancora = comDwi[0];
    }
  }
  ancora ??= todasMr[0]!;

  const compativeis = todasMr.filter((e) => geometriasCompativeis(ancora!.pilha, e.pilha));
  const mesmaSerieAncora = compativeis.filter(
    (e) => e.serie.seriesInstanceUid === ancora!.serie.seriesInstanceUid,
  );

  // Se a própria série âncora já tem >= 2 subpilhas (ex.: b=50, b=400, b=800), pré-seleciona só elas;
  // caso contrário (séries DWI separadas por valor de b), pré-seleciona todas as compatíveis com pista DWI.
  const usarSoMesmaSerie = mesmaSerieAncora.length >= 2;

  return compativeis.map(({ serie, pilha }) => {
    const { valorB, origemB } = extrairValorBDaPilha(pilha, serie);
    const selecionadaPorPadrao = usarSoMesmaSerie
      ? serie.seriesInstanceUid === ancora!.serie.seriesInstanceUid
      : temPistaDwiNaSerie(serie, pilha) || serie.seriesInstanceUid === ancora!.serie.seriesInstanceUid;
    return {
      pilha,
      serie,
      ...(valorB !== undefined ? { valorB } : {}),
      origemB,
      selecionadaPorPadrao,
    };
  });
}

// ---------------------------------------------------------------------------
// Pareamento espacial corte a corte
// ---------------------------------------------------------------------------

function temGeometriaCompleta(pilha: StackNode): boolean {
  return pilha.instances.every(
    (i) =>
      i.imagePositionPatient !== undefined &&
      i.imageOrientationPatient !== undefined &&
      i.rows !== undefined &&
      i.columns !== undefined,
  );
}

/**
 * Emparelha as fatias das pilhas selecionadas pela posição espacial em mm ao longo da normal
 * (ou por ordem na pilha apenas quando não há ImagePositionPatient e a contagem é idêntica).
 */
export function parearCortesDwi(entradas: EntradaPilhaSelecionada[]): ResultadoPareamentoDwi {
  if (entradas.length < 2) {
    return {
      ok: false,
      erro: {
        code: 'POUCOS_VALORES_B',
        message: 'Selecione pelo menos 2 pilhas com valores de b distintos.',
      },
    };
  }

  for (const e of entradas) {
    if (!Number.isFinite(e.valorB) || e.valorB < 0 || e.valorB > 50_000) {
      return {
        ok: false,
        erro: {
          code: 'VALOR_B_INVALIDO',
          message: 'Todos os valores de b selecionados precisam ser números válidos (≥ 0 s/mm²).',
        },
      };
    }
  }

  // Agrupa entradas com mesmo valor de b (ex.: direções separadas do mesmo b)
  const porB = new Map<number, StackNode[]>();
  for (const e of entradas) {
    const b = Math.abs(e.valorB - Math.round(e.valorB)) < 1e-3 ? Math.round(e.valorB) : e.valorB;
    const lista = porB.get(b);
    if (lista) lista.push(e.pilha);
    else porB.set(b, [e.pilha]);
  }

  const valoresB = [...porB.keys()].sort((a, b) => a - b);
  if (valoresB.length < 2) {
    return {
      ok: false,
      erro: {
        code: 'VALORES_B_IGUAIS',
        message: 'Os valores de b selecionados são iguais. Informe pelo menos 2 valores de b diferentes.',
      },
    };
  }

  const deltaBTotal = valoresB[valoresB.length - 1]! - valoresB[0]!;
  if (deltaBTotal < 20) {
    return {
      ok: false,
      erro: {
        code: 'DELTA_B_PEQUENO',
        message: `Diferença muito pequena entre os valores de b (${deltaBTotal} s/mm²).`,
      },
    };
  }

  const todasPilhas = entradas.map((e) => e.pilha);
  const ref = porB.get(valoresB[0]!)![0]!;
  const refInst0 = ref.instances[0];
  if (!refInst0?.rows || !refInst0.columns) {
    return {
      ok: false,
      erro: { code: 'SEM_DIMENSOES', message: 'Série sem dimensões de matriz (Rows/Columns).' },
    };
  }

  for (const p of todasPilhas) {
    const i0 = p.instances[0];
    if (!i0 || i0.rows !== refInst0.rows || i0.columns !== refInst0.columns) {
      return {
        ok: false,
        erro: {
          code: 'DIMENSOES_DIFERENTES',
          message: 'As pilhas selecionadas têm matrizes (Rows × Columns) diferentes e não podem ser combinadas.',
        },
      };
    }
    if (
      refInst0.imageOrientationPatient &&
      i0.imageOrientationPatient &&
      !sameOrientation(refInst0.imageOrientationPatient, i0.imageOrientationPatient)
    ) {
      return {
        ok: false,
        erro: {
          code: 'ORIENTACAO_DIFERENTE',
          message: 'As pilhas selecionadas têm orientações espaciais diferentes.',
        },
      };
    }
  }

  const avisos: Issue[] = [];

  // Verifica consistência de TE e TR entre pilhas
  const tes = todasPilhas
    .map((p) => p.instances[0]?.echoTime)
    .filter((v): v is number => v !== undefined && Number.isFinite(v));
  if (tes.length >= 2 && Math.max(...tes) - Math.min(...tes) > 2.5) {
    avisos.push({
      code: 'TE_DIFERENTE',
      message: `Tempo de eco (TE) varia entre ${Math.min(...tes).toFixed(1)} e ${Math.max(...tes).toFixed(1)} ms nas pilhas selecionadas; diferenças de ponderação T2 podem enviesar o ADC.`,
    });
  }
  const trs = todasPilhas
    .map((p) => p.instances[0]?.mr?.repetitionTimeMs)
    .filter((v): v is number => v !== undefined && Number.isFinite(v));
  if (trs.length >= 2 && Math.max(...trs) - Math.min(...trs) > 100) {
    avisos.push({
      code: 'TR_DIFERENTE',
      message: `Tempo de repetição (TR) varia entre ${Math.round(Math.min(...trs))} e ${Math.round(Math.max(...trs))} ms nas pilhas selecionadas.`,
    });
  }

  const usarGeometria = todasPilhas.every(temGeometriaCompleta);

  if (!usarGeometria) {
    const n = ref.instances.length;
    if (!todasPilhas.every((p) => p.instances.length === n)) {
      return {
        ok: false,
        erro: {
          code: 'SEM_GEOMETRIA_CONTAGEM_DIFERENTE',
          message:
            'Faltam posições espaciais (ImagePositionPatient) e as pilhas têm números diferentes de cortes.',
        },
      };
    }
    avisos.push({
      code: 'PAREAMENTO_POR_INDICE',
      message: 'ImagePositionPatient ausente: cortes pareados pela ordem na pilha.',
    });
    const cortes: CortePareadoDwi[] = [];
    for (let idx = 0; idx < n; idx++) {
      cortes.push({
        ancora: ref.instances[idx]!,
        amostras: valoresB.map((b) => ({
          valorB: b,
          instancias: porB.get(b)!.map((p) => p.instances[idx]!),
        })),
      });
    }
    return { ok: true, valoresB, cortes, avisos };
  }

  const normal = sliceNormal(refInst0.imageOrientationPatient!);
  const posicoesAncora = ref.instances.map((inst) => ({
    inst,
    pos: dot(inst.imagePositionPatient!, normal),
  }));

  let menorPasso = Number.POSITIVE_INFINITY;
  for (let i = 1; i < posicoesAncora.length; i++) {
    const d = Math.abs(posicoesAncora[i]!.pos - posicoesAncora[i - 1]!.pos);
    if (d > 0.05 && d < menorPasso) menorPasso = d;
  }
  const espessuraRef = refInst0.spacingBetweenSlices ?? refInst0.sliceThickness ?? 4;
  const passoBase = Number.isFinite(menorPasso) ? menorPasso : espessuraRef;
  const toleranciaMm = Math.max(0.25, Math.min(2.0, passoBase * 0.4));

  // Agrupa deduplicando posições âncora caso a própria pilha menor-b tenha direções na mesma posição
  const ancorasUnicas: Array<{ inst: InstanceMeta; pos: number }> = [];
  for (const item of posicoesAncora) {
    if (!ancorasUnicas.some((u) => Math.abs(u.pos - item.pos) <= 0.1)) {
      ancorasUnicas.push(item);
    }
  }

  let combinouDirecoes = false;
  const cortes: CortePareadoDwi[] = [];

  for (const anc of ancorasUnicas) {
    const amostras: GrupoValorBCorte[] = [];
    let faltouEmAlgumB = false;

    for (const b of valoresB) {
      const pilhasDoB = porB.get(b)!;
      const encontradas: InstanceMeta[] = [];
      for (const p of pilhasDoB) {
        let melhorDist = Number.POSITIVE_INFINITY;
        const noMesmoNivel: InstanceMeta[] = [];
        for (const inst of p.instances) {
          const pos = dot(inst.imagePositionPatient!, normal);
          const dist = Math.abs(pos - anc.pos);
          if (dist <= toleranciaMm) {
            if (dist + 0.1 < melhorDist) {
              melhorDist = dist;
              noMesmoNivel.length = 0;
              noMesmoNivel.push(inst);
            } else if (Math.abs(dist - melhorDist) <= 0.1) {
              noMesmoNivel.push(inst);
            }
          }
        }
        encontradas.push(...noMesmoNivel);
      }

      if (encontradas.length === 0) {
        faltouEmAlgumB = true;
        break;
      }
      if (encontradas.length > 1) combinouDirecoes = true;
      amostras.push({ valorB: b, instancias: encontradas });
    }

    if (!faltouEmAlgumB) {
      cortes.push({ ancora: anc.inst, posicaoMm: anc.pos, amostras });
    }
  }

  if (cortes.length === 0) {
    return {
      ok: false,
      erro: {
        code: 'SEM_INTERSECAO_ESPACIAL',
        message: 'Nenhum corte coincidiu na mesma posição espacial entre os valores de b selecionados.',
      },
    };
  }

  if (cortes.length < ancorasUnicas.length) {
    avisos.push({
      code: 'COBERTURA_PARCIAL',
      message: `${cortes.length} de ${ancorasUnicas.length} posições de corte coincidiram entre todos os valores de b.`,
    });
  }

  if (combinouDirecoes) {
    avisos.push({
      code: 'MEDIA_GEOMETRICA_DIRECOES',
      message:
        'Múltiplas imagens direcionais na mesma posição e valor de b foram combinadas por média geométrica (trace isotrópico).',
    });
  }

  return { ok: true, valoresB, cortes, avisos };
}

// ---------------------------------------------------------------------------
// Normalização de sinal físico (incluindo escala quantitativa Philips)
// ---------------------------------------------------------------------------

/**
 * Determina a transformação linear `sinal = pixel * fator + offset` para recuperar o sinal
 * físico comparável entre valores de b:
 * - Se `philipsScaleSlope` (2005,100E) > 0 estiver presente: `FP = (PV - SI) / SS`
 *   (desfazendo `DV = PV * RS + RI` caso o loader já tenha pré-escalado).
 * - Caso contrário: `DV = PV * RS + RI` (sem aplicar duas vezes quando `preEscaladoPeloLoader`).
 */
export function escalaSinalInstancia(
  meta: InstanceMeta,
  preEscaladoPeloLoader: boolean,
  slopeLoader?: number,
  interceptLoader?: number,
): EscalaLinearSinal {
  const rsBruto = meta.rescaleSlope ?? slopeLoader ?? 1;
  const rs = Number.isFinite(rsBruto) && rsBruto !== 0 ? rsBruto : 1;
  const riBruto = meta.rescaleIntercept ?? interceptLoader ?? 0;
  const ri = Number.isFinite(riBruto) ? riBruto : 0;

  const ss = meta.mr?.philipsScaleSlope;
  if (ss !== undefined && Number.isFinite(ss) && ss > 0) {
    const si = meta.mr?.philipsScaleIntercept ?? 0;
    if (preEscaladoPeloLoader) {
      // pixel = PV * rs + ri => PV = (pixel - ri) / rs => FP = ((pixel - ri) / rs - si) / ss
      return {
        fator: 1 / (rs * ss),
        offset: (-ri / rs - si) / ss,
        usouEscalaPhilips: true,
      };
    }
    return {
      fator: 1 / ss,
      offset: -si / ss,
      usouEscalaPhilips: true,
    };
  }

  if (preEscaladoPeloLoader) {
    return { fator: 1, offset: 0, usouEscalaPhilips: false };
  }
  return { fator: rs, offset: ri, usouEscalaPhilips: false };
}

/**
 * Converte um ou mais buffers de pixels (mesma posição e mesmo valor de b) num único
 * `Float32Array` de sinal físico isotrópico (média geométrica quando houver > 1 direção).
 */
export function extrairSinalIsotropicoCorte(
  camadas: Array<{ pixels: ArrayLike<number>; escala: EscalaLinearSinal }>,
  totalPixels: number,
): Float32Array {
  const saida = new Float32Array(totalPixels);
  if (camadas.length === 0) return saida;

  if (camadas.length === 1) {
    const { pixels, escala } = camadas[0]!;
    const { fator, offset } = escala;
    const n = Math.min(totalPixels, pixels.length);
    for (let i = 0; i < n; i++) {
      const v = Number(pixels[i]!) * fator + offset;
      saida[i] = v > 0 && Number.isFinite(v) ? v : 0;
    }
    return saida;
  }

  const k = camadas.length;
  const invK = 1 / k;
  for (let i = 0; i < totalPixels; i++) {
    let somaLn = 0;
    let valido = true;
    for (let c = 0; c < k; c++) {
      const { pixels, escala } = camadas[c]!;
      const v = i < pixels.length ? Number(pixels[i]!) * escala.fator + escala.offset : 0;
      if (!(v > 0) || !Number.isFinite(v)) {
        valido = false;
        break;
      }
      somaLn += Math.log(v);
    }
    saida[i] = valido ? Math.exp(somaLn * invK) : 0;
  }
  return saida;
}

// ---------------------------------------------------------------------------
// Ajuste monoexponencial (ADC + DWI sintético)
// ---------------------------------------------------------------------------

function percentilPositivos(fatias: Float32Array[], p: number): number {
  const totalElementos = fatias.reduce((acc, f) => acc + f.length, 0);
  const passoAmostra = totalElementos > 200_000 ? 4 : 1;
  const amostra: number[] = [];
  for (const f of fatias) {
    for (let i = 0; i < f.length; i += passoAmostra) {
      const v = f[i]!;
      if (v > 0 && Number.isFinite(v)) amostra.push(v);
    }
  }
  if (amostra.length === 0 && passoAmostra > 1) {
    for (const f of fatias) {
      for (let i = 0; i < f.length; i++) {
        const v = f[i]!;
        if (v > 0 && Number.isFinite(v)) amostra.push(v);
      }
    }
  }
  if (amostra.length === 0) return 0;
  amostra.sort((a, b) => a - b);
  const pos = (Math.max(0, Math.min(100, p)) / 100) * (amostra.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return amostra[lo]!;
  const frac = pos - lo;
  return amostra[lo]! * (1 - frac) + amostra[hi]! * frac;
}

function janelaPorPercentisUint16(
  fatias: Uint16Array[],
  pMin: number,
  pMax: number,
  fallback: { center: number; width: number },
): { center: number; width: number } {
  const positivos: number[] = [];
  const total = fatias.reduce((acc, f) => acc + f.length, 0);
  const passo = total > 400_000 ? 4 : 1;
  for (const f of fatias) {
    for (let i = 0; i < f.length; i += passo) {
      const v = f[i]!;
      if (v > 0) positivos.push(v);
    }
  }
  if (positivos.length < 16) return fallback;
  positivos.sort((a, b) => a - b);
  const lo = positivos[Math.floor((pMin / 100) * (positivos.length - 1))]!;
  const hi = positivos[Math.floor((pMax / 100) * (positivos.length - 1))]!;
  const width = Math.max(50, Math.round(hi - lo));
  const center = Math.round((lo + hi) / 2);
  return { center, width };
}

/**
 * Calcula o volume inteiro de Mapa ADC (em 10⁻⁶ mm²/s) e, opcionalmente, o volume de DWI
 * sintético para `bSintetico` (normalizado em 12 bits [0..4095] para contraste uniforme).
 */
export function calcularVolumeAdc(opcoes: OpcoesCalculoVolumeAdc): ResultadoVolumeAdc {
  const { rows, columns, fatias } = opcoes;
  const totalPixels = rows * columns;
  const limiarPct = Math.max(0, Math.min(40, opcoes.limiarFundoPct ?? LIMIAR_FUNDO_PADRAO_PCT));
  const tetoAdc1e6 = Math.max(500, Math.min(65535, Math.round(opcoes.tetoAdc1e6 ?? ADC_TETO_1E6)));
  const calcularSintetico =
    opcoes.bSintetico !== undefined && Number.isFinite(opcoes.bSintetico) && opcoes.bSintetico >= 0;
  const bAlvo = calcularSintetico ? opcoes.bSintetico! : 0;

  const sinaisMenorB = fatias.map((amostras) => amostras[0]?.sinal ?? new Float32Array(0));
  const refP98 = percentilPositivos(sinaisMenorB, 98);
  const limiarSinalAbsoluto = refP98 > 0 ? (limiarPct / 100) * refP98 : 0;

  const fatiasAdc: Uint16Array[] = [];
  const fatiasSintFloat: Float32Array[] = [];

  for (const amostras of fatias) {
    const outAdc = new Uint16Array(totalPixels);
    const outSint = calcularSintetico ? new Float32Array(totalPixels) : null;
    const mTotal = amostras.length;

    if (mTotal === 2) {
      // Caminho rápido exato para 2 valores de b
      const b0 = amostras[0]!.valorB;
      const b1 = amostras[1]!.valorB;
      const s0Arr = amostras[0]!.sinal;
      const s1Arr = amostras[1]!.sinal;
      const invDeltaB = b1 > b0 ? 1 / (b1 - b0) : 0;

      if (invDeltaB > 0) {
        for (let p = 0; p < totalPixels; p++) {
          const s0 = s0Arr[p]!;
          if (!(s0 > limiarSinalAbsoluto)) continue;
          const s1 = s1Arr[p]!;
          if (!(s1 > 0)) continue;

          const d = Math.log(s0 / s1) * invDeltaB;
          if (d > 0) {
            const adcInt = Math.round(d * 1_000_000);
            outAdc[p] = adcInt > tetoAdc1e6 ? tetoAdc1e6 : adcInt;
          }
          if (outSint) {
            const dNaoNeg = d > 0 ? d : 0;
            const sint = s0 * Math.exp(-dNaoNeg * (bAlvo - b0));
            outSint[p] = Number.isFinite(sint) && sint > 0 ? sint : 0;
          }
        }
      }
    } else if (mTotal >= 3) {
      // Mínimos quadrados ordinários (OLS) de ln(S(b)) vs b
      const bs = new Float64Array(mTotal);
      const ys = new Float64Array(mTotal);

      for (let p = 0; p < totalPixels; p++) {
        const s0 = amostras[0]!.sinal[p]!;
        if (!(s0 > limiarSinalAbsoluto)) continue;

        let k = 0;
        let somaB = 0;
        let somaY = 0;
        for (let m = 0; m < mTotal; m++) {
          const sm = amostras[m]!.sinal[p]!;
          if (sm > 0) {
            const bm = amostras[m]!.valorB;
            const ym = Math.log(sm);
            bs[k] = bm;
            ys[k] = ym;
            somaB += bm;
            somaY += ym;
            k++;
          }
        }
        if (k < 2) continue;

        const mediaB = somaB / k;
        const mediaY = somaY / k;
        let num = 0;
        let den = 0;
        for (let j = 0; j < k; j++) {
          const db = bs[j]! - mediaB;
          num += db * (ys[j]! - mediaY);
          den += db * db;
        }
        if (!(den > 0)) continue;

        const d = -num / den;
        if (d > 0) {
          const adcInt = Math.round(d * 1_000_000);
          outAdc[p] = adcInt > tetoAdc1e6 ? tetoAdc1e6 : adcInt;
        }
        if (outSint) {
          const dNaoNeg = d > 0 ? d : 0;
          const lnSZero = mediaY + dNaoNeg * mediaB;
          const tetoSinal = s0 * 1.5;
          const sint = Math.min(tetoSinal, Math.exp(lnSZero - dNaoNeg * bAlvo));
          outSint[p] = Number.isFinite(sint) && sint > 0 ? sint : 0;
        }
      }
    }

    fatiasAdc.push(outAdc);
    if (outSint) fatiasSintFloat.push(outSint);
  }

  const janelaAdc = janelaPorPercentisUint16(fatiasAdc, 2, 98, { center: 1400, width: 2400 });

  let dwiSintetico: ResultadoVolumeAdc['dwiSintetico'];
  if (calcularSintetico && fatiasSintFloat.length > 0) {
    const p999 = percentilPositivos(fatiasSintFloat, 99.9);
    const maxGlobal = p999 > 0 ? p999 * 1.25 : 1;
    const escala12Bits = 4095 / maxGlobal;

    const fatiasUint16 = fatiasSintFloat.map((fl) => {
      const u16 = new Uint16Array(fl.length);
      for (let i = 0; i < fl.length; i++) {
        const v = Math.round(fl[i]! * escala12Bits);
        u16[i] = v <= 0 ? 0 : v > 65535 ? 65535 : v;
      }
      return u16;
    });

    const p995 = janelaPorPercentisUint16(fatiasUint16, 1, 99.5, { center: 900, width: 1800 });
    const ww = Math.max(100, p995.center + Math.round(p995.width / 2));
    dwiSintetico = {
      valorB: bAlvo,
      fatias: fatiasUint16,
      janela: { center: Math.round(ww / 2), width: ww },
    };
  }

  return {
    fatiasAdc,
    janelaAdc,
    limiarSinalAbsoluto,
    ...(dwiSintetico ? { dwiSintetico } : {}),
  };
}
