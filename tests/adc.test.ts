import { describe, expect, it } from 'vitest';
import {
  ADC_TETO_1E6,
  calcularVolumeAdc,
  descobrirCandidatosDwi,
  ehMapaDifusaoDerivado,
  ehPilhaAdc1e6,
  escalaSinalInstancia,
  extrairSinalIsotropicoCorte,
  parearCortesDwi,
  sugerirValorBDeTexto,
} from '../src/dwi/adc';
import { construirSerieDicomDerivada } from '../src/dwi/dicomDerivado';
import { buildIndex } from '../src/io/organize';
import { parseHeader } from '../src/io/readHeader';
import type { InstanceMeta } from '../src/io/types';

function criarInstanciaMr(
  corteIdx: number,
  opcoes: {
    seriesUid?: string;
    seriesNumber?: number;
    seriesDescription?: string;
    b?: number;
    zMm?: number;
    te?: number;
    philipsSS?: number;
    rescaleSlope?: number;
    imageType?: string[];
  } = {},
): InstanceMeta {
  const z = opcoes.zMm ?? corteIdx * 4;
  return {
    fileId: `${opcoes.seriesUid ?? 's1'}_b${opcoes.b ?? 'x'}_${corteIdx}`,
    sopInstanceUid: `1.2.3.${opcoes.seriesNumber ?? 1}.${opcoes.b ?? 99}.${corteIdx}.${Math.random()}`,
    sopClassUid: '1.2.840.10008.5.1.4.1.1.4',
    studyInstanceUid: '1.2.840.10008.999.1',
    studyDate: '20261217',
    studyTime: '183000',
    studyDescription: 'RM PELVE PROSTATA',
    seriesInstanceUid: opcoes.seriesUid ?? '1.2.840.10008.999.1.10',
    seriesNumber: opcoes.seriesNumber ?? 10,
    seriesDescription: opcoes.seriesDescription ?? 'ep2d_diff_b50_400_800',
    modality: 'MR',
    patientId: 'PAC001',
    patientName: 'SILVA^JOSÉ',
    instanceNumber: corteIdx + 1,
    imageType: opcoes.imageType ?? ['ORIGINAL', 'PRIMARY', 'DIFFUSION', 'NONE', 'TRACEW'],
    rows: 8,
    columns: 8,
    pixelSpacing: [1.5, 1.5],
    sliceThickness: 3.5,
    spacingBetweenSlices: 4,
    imagePositionPatient: [-60, -60, z],
    imageOrientationPatient: [1, 0, 0, 0, 1, 0],
    frameOfReferenceUid: '1.2.840.10008.999.1.99',
    echoTime: opcoes.te ?? 72,
    ...(opcoes.b !== undefined ? { diffusionBValue: opcoes.b } : {}),
    ...(opcoes.rescaleSlope !== undefined ? { rescaleSlope: opcoes.rescaleSlope } : {}),
    ...(opcoes.philipsSS !== undefined ? { mr: { philipsScaleSlope: opcoes.philipsSS, philipsScaleIntercept: 0 } } : {}),
    windowCenter: [500],
    windowWidth: [1000],
  };
}

describe('calcularVolumeAdc (ajuste monoexponencial e DWI sintético)', () => {
  it('recupera valores exatos de ADC (2 valores de b e 3 valores de b por mínimos quadrados) e mascara o fundo', () => {
    const rows = 4;
    const columns = 4;
    const total = rows * columns;

    // 4 regiões conhecidas:
    // idx 0..3: ar/ruído de fundo (S0 = 15, abaixo de 4% de 1000 = 40) -> ADC = 0
    // idx 4..7: lesão com restrição (ADC = 750 × 10⁻⁶ mm²/s = 0.00075 mm²/s, S0 = 900)
    // idx 8..11: parênquima normal (ADC = 1450 × 10⁻⁶ mm²/s = 0.00145 mm²/s, S0 = 800)
    // idx 12..15: líquido livre / cisto (ADC = 2950 × 10⁻⁶ mm²/s = 0.00295 mm²/s, S0 = 1000)
    const sZero = [
      15, 12, 10, 8,
      900, 900, 900, 900,
      800, 800, 800, 800,
      1000, 1000, 1000, 1000,
    ];
    const dReal = [
      0, 0, 0, 0,
      0.00075, 0.00075, 0.00075, 0.00075,
      0.00145, 0.00145, 0.00145, 0.00145,
      0.00295, 0.00295, 0.00295, 0.00295,
    ];

    const gerarSinal = (b: number): Float32Array => {
      const arr = new Float32Array(total);
      for (let i = 0; i < total; i++) {
        arr[i] = i < 4 ? sZero[i]! : sZero[i]! * Math.exp(-b * dReal[i]!);
      }
      return arr;
    };

    // Caso 2 pontos: b = 50 e b = 800
    const res2 = calcularVolumeAdc({
      rows,
      columns,
      fatias: [
        [
          { valorB: 50, sinal: gerarSinal(50) },
          { valorB: 800, sinal: gerarSinal(800) },
        ],
      ],
      limiarFundoPct: 4,
      bSintetico: 1400,
    });

    const adc2 = res2.fatiasAdc[0]!;
    expect(adc2[0]).toBe(0);
    expect(adc2[3]).toBe(0);
    expect(adc2[4]).toBe(750);
    expect(adc2[8]).toBe(1450);
    expect(adc2[12]).toBe(2950);

    // DWI sintético b=1400: fundo zerado, lesão restrita muito mais brilhante que parênquima e cisto
    const sint2 = res2.dwiSintetico!;
    expect(sint2.valorB).toBe(1400);
    const pxSint = sint2.fatias[0]!;
    expect(pxSint[0]).toBe(0);
    expect(pxSint[4]!).toBeGreaterThan(pxSint[8]! * 2.5);
    expect(pxSint[8]!).toBeGreaterThan(pxSint[12]! * 5);

    // Caso 3 pontos (OLS): b = 50, 400, 1000
    const res3 = calcularVolumeAdc({
      rows,
      columns,
      fatias: [
        [
          { valorB: 50, sinal: gerarSinal(50) },
          { valorB: 400, sinal: gerarSinal(400) },
          { valorB: 1000, sinal: gerarSinal(1000) },
        ],
      ],
      limiarFundoPct: 4,
      bSintetico: 1500,
    });
    const adc3 = res3.fatiasAdc[0]!;
    expect(adc3[0]).toBe(0);
    expect(adc3[4]).toBe(750);
    expect(adc3[8]).toBe(1450);
    expect(adc3[12]).toBe(2950);
    expect(res3.dwiSintetico?.fatias[0]![4]!).toBeGreaterThan(res3.dwiSintetico!.fatias[0]![8]! * 2.5);
  });

  it('trunca valores não físicos (S1 >= S0 -> 0 e outliers acima do teto)', () => {
    const s0 = new Float32Array([1000, 1000, 1000]);
    // p=0: S1 > S0 (artefato de movimento, D < 0 -> 0)
    // p=1: queda extrema (D = 0.012 mm²/s = 12000 -> truncado em ADC_TETO_1E6)
    // p=2: normal (D = 0.001 mm²/s = 1000)
    const s1 = new Float32Array([1150, 1000 * Math.exp(-800 * 0.012), 1000 * Math.exp(-800 * 0.001)]);
    const res = calcularVolumeAdc({
      rows: 1,
      columns: 3,
      fatias: [
        [
          { valorB: 0, sinal: s0 },
          { valorB: 800, sinal: s1 },
        ],
      ],
      limiarFundoPct: 0,
      bSintetico: 1400,
    });

    expect(res.fatiasAdc[0]![0]).toBe(0);
    expect(res.fatiasAdc[0]![1]).toBe(ADC_TETO_1E6);
    expect(res.fatiasAdc[0]![2]).toBe(1000);
    // Garante que D < 0 não explodiu exponencialmente no DWI sintético
    expect(res.dwiSintetico!.fatias[0]![0]!).toBeLessThanOrEqual(4095);
  });

  it('corrige escala quantitativa Philips (ScaleSlope diferente por valor de b) com ou sem pré-escala do loader', () => {
    // Verdade física: FP(b=0) = 500, ADC = 1000 × 10⁻⁶ => FP(b=800) = 500 * exp(-0.8) ≈ 224.6645
    // A Philips reescala cada b para encher 12 bits:
    // b=0 tem SS0 = 4.0, RS0 = 1.5 -> PV0 = 2000, DV0 = 3000
    // b=800 tem SS1 = 10.0, RS1 = 2.0 -> PV1 = 2246.645, DV1 = 4493.29
    // Se usássemos DV direto (3000 -> 4493), pareceria que o sinal SUBIU no b=800 (ADC = 0 errado!).
    const fp0 = 500;
    const fp1 = 500 * Math.exp(-800 * 0.001);
    const meta0 = criarInstanciaMr(0, { b: 0, rescaleSlope: 1.5, philipsSS: 4.0 });
    const meta1 = criarInstanciaMr(0, { b: 800, rescaleSlope: 2.0, philipsSS: 10.0 });

    const pv0 = new Float32Array([fp0 * 4.0]);
    const pv1 = new Float32Array([fp1 * 10.0]);
    const dv0 = new Float32Array([pv0[0]! * 1.5]);
    const dv1 = new Float32Array([pv1[0]! * 2.0]);

    const s0DeBruto = extrairSinalIsotropicoCorte(
      [{ pixels: pv0, escala: escalaSinalInstancia(meta0, false) }],
      1,
    );
    const s1DeBruto = extrairSinalIsotropicoCorte(
      [{ pixels: pv1, escala: escalaSinalInstancia(meta1, false) }],
      1,
    );
    const s0DePreEscalado = extrairSinalIsotropicoCorte(
      [{ pixels: dv0, escala: escalaSinalInstancia(meta0, true) }],
      1,
    );
    const s1DePreEscalado = extrairSinalIsotropicoCorte(
      [{ pixels: dv1, escala: escalaSinalInstancia(meta1, true) }],
      1,
    );

    expect(s0DeBruto[0]).toBeCloseTo(fp0, 3);
    expect(s0DePreEscalado[0]).toBeCloseTo(fp0, 3);
    expect(s1DeBruto[0]).toBeCloseTo(fp1, 3);
    expect(s1DePreEscalado[0]).toBeCloseTo(fp1, 3);

    const res = calcularVolumeAdc({
      rows: 1,
      columns: 1,
      fatias: [
        [
          { valorB: 0, sinal: s0DePreEscalado },
          { valorB: 800, sinal: s1DePreEscalado },
        ],
      ],
      limiarFundoPct: 0,
    });
    expect(res.fatiasAdc[0]![0]).toBe(1000);
  });

  it('combina 3 direções ortogonais de difusão por média geométrica (trace isotrópico)', () => {
    // Dxx = 600, Dyy = 1000, Dzz = 1400 -> D_medio (trace/3) = 1000 × 10⁻⁶ mm²/s
    const s0 = 1000;
    const b = 800;
    const escala = { fator: 1, offset: 0, usouEscalaPhilips: false };
    const sx = new Float32Array([s0 * Math.exp(-b * 0.0006)]);
    const sy = new Float32Array([s0 * Math.exp(-b * 0.001)]);
    const sz = new Float32Array([s0 * Math.exp(-b * 0.0014)]);

    const trace = extrairSinalIsotropicoCorte(
      [
        { pixels: sx, escala },
        { pixels: sy, escala },
        { pixels: sz, escala },
      ],
      1,
    );

    const res = calcularVolumeAdc({
      rows: 1,
      columns: 1,
      fatias: [
        [
          { valorB: 0, sinal: new Float32Array([s0]) },
          { valorB: b, sinal: trace },
        ],
      ],
      limiarFundoPct: 0,
    });
    expect(res.fatiasAdc[0]![0]).toBe(1000);
  });
});

describe('descobrirCandidatosDwi e parearCortesDwi', () => {
  it('descobre subpilhas multi-b, ignora mapas ADC existentes e sugere valor de b de descrições inequívocas', () => {
    expect(sugerirValorBDeTexto('AX DWI b800')).toBe(800);
    expect(sugerirValorBDeTexto('DIFUSAO B=50')).toBe(50);
    expect(sugerirValorBDeTexto('ep2d_diff_b50_800_ADC')).toBeUndefined();

    const metas: InstanceMeta[] = [
      // Série T2 anatômica
      ...[0, 1, 2].map((i) =>
        criarInstanciaMr(i, {
          seriesUid: 's.t2',
          seriesNumber: 3,
          seriesDescription: 'AX T2 TSE',
          imageType: ['ORIGINAL', 'PRIMARY', 'M', 'ND'],
        }),
      ),
      // Série DWI multi-b (50 e 800)
      ...[0, 1, 2].map((i) => criarInstanciaMr(i, { seriesUid: 's.dwi', seriesNumber: 7, b: 50 })),
      ...[0, 1, 2].map((i) => criarInstanciaMr(i, { seriesUid: 's.dwi', seriesNumber: 7, b: 800 })),
      // Mapa ADC já existente no estudo (deve ser ignorado como entrada)
      ...[0, 1, 2].map((i) =>
        criarInstanciaMr(i, {
          seriesUid: 's.adc',
          seriesNumber: 8,
          seriesDescription: 'ep2d_diff_ADC',
          imageType: ['DERIVED', 'PRIMARY', 'DIFFUSION', 'ADC'],
        }),
      ),
    ];

    const index = buildIndex(metas);
    const estudo = index.patients[0]!.studies[0]!;
    const pilhaT2 = estudo.series.find((s) => s.seriesInstanceUid === 's.t2')!.stacks[0]!;

    // Mesmo abrindo a ferramenta a partir do T2, deve encontrar e pré-selecionar as 2 pilhas DWI
    const candidatos = descobrirCandidatosDwi(estudo, pilhaT2);
    const selecionados = candidatos.filter((c) => c.selecionadaPorPadrao);
    expect(selecionados).toHaveLength(2);
    expect(selecionados.map((c) => c.valorB)).toEqual([50, 800]);
    expect(candidatos.some((c) => c.serie.seriesInstanceUid === 's.adc')).toBe(false);

    const pareado = parearCortesDwi(
      selecionados.map((c) => ({ pilha: c.pilha, valorB: c.valorB! })),
    );
    expect(pareado.ok).toBe(true);
    if (!pareado.ok) return;
    expect(pareado.valoresB).toEqual([50, 800]);
    expect(pareado.cortes).toHaveLength(3);
  });

  it('pareia cortes pela posição espacial em mm mesmo com ordens invertidas e avisa sobre TE divergente', () => {
    const sLow = [0, 1, 2].map((i) =>
      criarInstanciaMr(i, { seriesUid: 's.b50', seriesNumber: 5, b: 50, zMm: i * 5, te: 65 }),
    );
    const sHigh = [2, 1, 0].map((i, ord) =>
      criarInstanciaMr(ord, { seriesUid: 's.b1000', seriesNumber: 6, b: 1000, zMm: i * 5, te: 82 }),
    );
    const estudo = buildIndex([...sLow, ...sHigh]).patients[0]!.studies[0]!;
    const pLow = estudo.series[0]!.stacks[0]!;
    const pHigh = estudo.series[1]!.stacks[0]!;

    const res = parearCortesDwi([
      { pilha: pLow, valorB: 50 },
      { pilha: pHigh, valorB: 1000 },
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.cortes).toHaveLength(3);
    for (const c of res.cortes) {
      const z0 = c.amostras[0]!.instancias[0]!.imagePositionPatient![2];
      const z1 = c.amostras[1]!.instancias[0]!.imagePositionPatient![2];
      expect(z0).toBe(z1);
    }
    expect(res.avisos.some((a) => a.code === 'TE_DIFERENTE')).toBe(true);
  });
});

describe('construirSerieDicomDerivada', () => {
  it('gera arquivos DICOM Part 10 válidos (ADC e DWI sintético) que reindexam no mesmo estudo com UTF-8 e geometria preservada', () => {
    const ancoras = [0, 1, 2].map((i) => criarInstanciaMr(i, { b: 50, zMm: -20 + i * 4 }));
    const fatia0 = new Uint16Array(64).fill(850);
    const fatia1 = new Uint16Array(64).fill(1350);
    const fatia2 = new Uint16Array(64).fill(1800);

    let seq = 1;
    const gerarUid = () => `2.25.9000.${seq++}`;

    const serieAdc = construirSerieDicomDerivada({
      tipo: 'adc',
      ancoras,
      fatiasPixels: [fatia0, fatia1, fatia2],
      rows: 8,
      columns: 8,
      seriesDescription: 'Mapa ADC (b=50, 800)',
      seriesNumber: 801,
      janela: { center: 1400, width: 2400 },
      gerarUid,
      agora: { data: '20261217', hora: '203500' },
    });

    const serieSint = construirSerieDicomDerivada({
      tipo: 'dwi-sintetico',
      ancoras,
      fatiasPixels: [fatia0, fatia1, fatia2],
      rows: 8,
      columns: 8,
      seriesDescription: 'DWI Calculado b=1400',
      seriesNumber: 802,
      janela: { center: 900, width: 1800 },
      valorBSintetico: 1400,
      gerarUid,
      agora: { data: '20261217', hora: '203500' },
    });

    const lidas: InstanceMeta[] = [...ancoras];
    for (const arq of [...serieAdc.arquivos, ...serieSint.arquivos]) {
      const parsed = parseHeader(arq.bytes, arq.nomeArquivo);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.complete).toBe(true);
      expect(parsed.meta.patientName).toBe('SILVA^JOSÉ');
      lidas.push(parsed.meta);
    }

    const index = buildIndex(lidas);
    expect(index.patients).toHaveLength(1);
    const estudo = index.patients[0]!.studies[0]!;
    expect(estudo.series).toHaveLength(3);

    const nodeAdc = estudo.series.find((s) => s.seriesNumber === 801)!;
    expect(nodeAdc.description).toBe('Mapa ADC (b=50, 800)');
    expect(nodeAdc.stacks).toHaveLength(1);
    expect(nodeAdc.stacks[0]!.geometry.volumeOk).toBe(true);
    expect(ehPilhaAdc1e6(nodeAdc.stacks[0]!)).toBe(true);
    expect(ehMapaDifusaoDerivado(nodeAdc.stacks[0]!)).toBe(true);

    const nodeSint = estudo.series.find((s) => s.seriesNumber === 802)!;
    expect(nodeSint.description).toBe('DWI Calculado b=1400');
    expect(nodeSint.stacks[0]!.instances[0]!.diffusionBValue).toBe(1400);
    expect(ehPilhaAdc1e6(nodeSint.stacks[0]!)).toBe(false);
    expect(ehMapaDifusaoDerivado(nodeSint.stacks[0]!)).toBe(true);
  });
});
