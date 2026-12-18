/**
 * Geração pura de arquivos DICOM Part 10 (Explicit VR Little Endian, MR Image Storage)
 * para séries derivadas de difusão: Mapa ADC (em 10⁻⁶ mm²/s) e DWI Sintético (alto valor de b).
 *
 * Preserva toda a geometria 3D corte a corte (`ImagePositionPatient`, `ImageOrientationPatient`,
 * `PixelSpacing`, `SliceThickness`, `SpacingBetweenSlices`, `FrameOfReferenceUID`) e a identidade
 * do estudo/paciente para que MPR, Comparação, Sonda, ROIs e Exportação funcionem nativamente.
 */

import { gerarUidDicom } from '../export/anonimizarDicom';
import type { InstanceMeta } from '../io/types';
import { buildPart10 } from '../pacs/part10';
import { concat } from '../pacs/pdu';
import { TOKEN_ADC_1E6, TOKEN_DWI_SINTETICO } from './adc';

const SOP_CLASS_MR_IMAGE_STORAGE = '1.2.840.10008.5.1.4.1.1.4';
const EXPLICIT_VR_LITTLE_ENDIAN = '1.2.840.10008.1.2.1';

const VRS_CABECALHO_LONGO = new Set([
  'OB',
  'OD',
  'OF',
  'OL',
  'OV',
  'OW',
  'SQ',
  'SV',
  'UC',
  'UN',
  'UR',
  'UT',
  'UV',
]);

export type TipoSerieDerivadaDwi = 'adc' | 'dwi-sintetico';

export interface OpcoesSerieDerivadaDwi {
  tipo: TipoSerieDerivadaDwi;
  /** Instâncias âncora (uma por corte, já na ordem da série derivada). */
  ancoras: InstanceMeta[];
  /** Pixels inteiros 16-bit sem sinal correspondentes a cada corte âncora. */
  fatiasPixels: Uint16Array[];
  rows: number;
  columns: number;
  seriesDescription: string;
  seriesNumber: number;
  janela: { center: number; width: number };
  /** Obrigatório quando `tipo === 'dwi-sintetico'`. */
  valorBSintetico?: number;
  /** Permite UIDs determinísticos nos testes. */
  gerarUid?: () => string;
  /** Data/hora opcional nos testes (formato AAAAMMDD e HHMMSS). */
  agora?: { data: string; hora: string };
}

export interface ArquivoDicomDerivado {
  nomeArquivo: string;
  sopInstanceUid: string;
  bytes: Uint8Array;
}

export interface ResultadoSerieDerivadaDwi {
  seriesInstanceUid: string;
  seriesNumber: number;
  seriesDescription: string;
  arquivos: ArquivoDicomDerivado[];
}

interface ElementoBruto {
  tag: string;
  vr: string;
  valor: Uint8Array;
}

const utf8Encoder = new TextEncoder();

function padBytes(bytes: Uint8Array, padByte: number): Uint8Array {
  if (bytes.length % 2 === 0) return bytes;
  const out = new Uint8Array(bytes.length + 1);
  out.set(bytes);
  out[bytes.length] = padByte;
  return out;
}

function bytesTexto(texto: string, vr: string): Uint8Array {
  const bruto = utf8Encoder.encode(texto);
  return padBytes(bruto, vr === 'UI' ? 0x00 : 0x20);
}

function bytesUint16(valor: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, valor, true);
  return b;
}

function bytesFloat64(valor: number): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setFloat64(0, valor, true);
  return b;
}

function bytesPixelsUint16Le(pixels: Uint16Array): Uint8Array {
  const out = new Uint8Array(pixels.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < pixels.length; i++) {
    view.setUint16(i * 2, pixels[i]!, true);
  }
  return out;
}

function codificarElementoExplicitLe(el: ElementoBruto): Uint8Array {
  const longo = VRS_CABECALHO_LONGO.has(el.vr);
  const cab = new Uint8Array(longo ? 12 : 8);
  const view = new DataView(cab.buffer);
  view.setUint16(0, parseInt(el.tag.slice(0, 4), 16), true);
  view.setUint16(2, parseInt(el.tag.slice(4, 8), 16), true);
  cab[4] = el.vr.charCodeAt(0);
  cab[5] = el.vr.charCodeAt(1);
  if (longo) {
    view.setUint16(6, 0, true);
    view.setUint32(8, el.valor.length, true);
  } else {
    view.setUint16(6, el.valor.length, true);
  }
  return concat([cab, el.valor]);
}

function fmtDs(n: number): string {
  if (!Number.isFinite(n)) return '0';
  // DS aceita até 16 caracteres por valor
  const s = Number(n.toPrecision(10)).toString();
  return s.length <= 16 ? s : n.toFixed(6);
}

function dataHoraAtual(): { data: string; hora: string } {
  const d = new Date();
  const pad2 = (n: number) => String(n).padStart(2, '0');
  return {
    data: `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`,
    hora: `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`,
  };
}

/**
 * Monta os arquivos DICOM Part 10 de uma série derivada (Mapa ADC ou DWI Sintético).
 */
export function construirSerieDicomDerivada(opcoes: OpcoesSerieDerivadaDwi): ResultadoSerieDerivadaDwi {
  const {
    tipo,
    ancoras,
    fatiasPixels,
    rows,
    columns,
    seriesDescription,
    seriesNumber,
    janela,
    valorBSintetico,
  } = opcoes;

  if (ancoras.length === 0 || ancoras.length !== fatiasPixels.length) {
    throw new Error('Quantidade de cortes âncora incompatível com as fatias calculadas.');
  }

  const uid = opcoes.gerarUid ?? gerarUidDicom;
  const seriesInstanceUid = uid();
  const { data: contentDate, hora: contentTime } = opcoes.agora ?? dataHoraAtual();

  const imageType =
    tipo === 'adc'
      ? `DERIVED\\SECONDARY\\DIFFUSION\\ADC\\${TOKEN_ADC_1E6}`
      : `DERIVED\\SECONDARY\\DIFFUSION\\TRACEW\\${TOKEN_DWI_SINTETICO}`;
  const rescaleType = tipo === 'adc' ? '10^-6 mm2/s' : 'US';
  const prefixoArquivo = tipo === 'adc' ? 'ADC' : `CDWI_b${Math.round(valorBSintetico ?? 0)}`;

  const arquivos: ArquivoDicomDerivado[] = [];

  for (let idx = 0; idx < ancoras.length; idx++) {
    const anc = ancoras[idx]!;
    const pixels = fatiasPixels[idx]!;
    if (pixels.length !== rows * columns) {
      throw new Error(`Fatia ${idx + 1} com tamanho inesperado (${pixels.length} != ${rows * columns}).`);
    }

    const sopInstanceUid = uid();
    const studyUid = anc.studyInstanceUid ?? uid();
    const els: ElementoBruto[] = [];

    const addTxt = (tag: string, vr: string, texto: string | undefined, obrigatorioVazio = false) => {
      if (texto === undefined) {
        if (obrigatorioVazio) els.push({ tag, vr, valor: new Uint8Array(0) });
        return;
      }
      els.push({ tag, vr, valor: bytesTexto(texto, vr) });
    };

    addTxt('00080005', 'CS', 'ISO_IR 192');
    addTxt('00080008', 'CS', imageType);
    addTxt('00080016', 'UI', SOP_CLASS_MR_IMAGE_STORAGE);
    addTxt('00080018', 'UI', sopInstanceUid);
    addTxt('00080020', 'DA', anc.studyDate, true);
    addTxt('00080021', 'DA', anc.seriesDate ?? contentDate);
    addTxt('00080023', 'DA', contentDate);
    addTxt('00080030', 'TM', anc.studyTime, true);
    addTxt('00080031', 'TM', anc.seriesTime ?? contentTime);
    addTxt('00080033', 'TM', contentTime);
    addTxt('00080050', 'SH', anc.accessionNumber, true);
    addTxt('00080060', 'CS', 'MR');
    addTxt('00080070', 'LO', anc.manufacturer ?? 'VISU');
    addTxt('00080201', 'SH', anc.timezoneOffsetFromUtc);
    addTxt('00081030', 'LO', anc.studyDescription);
    addTxt('0008103E', 'LO', seriesDescription);
    addTxt('00081090', 'LO', anc.manufacturerModelName);

    addTxt('00100010', 'PN', anc.patientName, true);
    addTxt('00100020', 'LO', anc.patientId, true);
    addTxt('00100030', 'DA', anc.patientBirthDate, true);
    addTxt('00100040', 'CS', anc.patientSex, true);
    if (anc.patientSizeM !== undefined) addTxt('00101020', 'DS', fmtDs(anc.patientSizeM));
    if (anc.patientWeightKg !== undefined) addTxt('00101030', 'DS', fmtDs(anc.patientWeightKg));

    addTxt('00180015', 'CS', anc.bodyPartExamined);
    addTxt('00180020', 'CS', 'EP');
    addTxt('00180021', 'CS', 'NONE');
    addTxt('00180022', 'CS', 'SP');
    addTxt('00180023', 'CS', '2D');
    if (anc.sliceThickness !== undefined) addTxt('00180050', 'DS', fmtDs(anc.sliceThickness));
    if (anc.mr?.repetitionTimeMs !== undefined) addTxt('00180080', 'DS', fmtDs(anc.mr.repetitionTimeMs));
    if (anc.echoTime !== undefined) addTxt('00180081', 'DS', fmtDs(anc.echoTime));
    if (anc.spacingBetweenSlices !== undefined) addTxt('00180088', 'DS', fmtDs(anc.spacingBetweenSlices));
    if (tipo === 'dwi-sintetico' && valorBSintetico !== undefined) {
      els.push({ tag: '00189087', vr: 'FD', valor: bytesFloat64(valorBSintetico) });
    }

    addTxt('0020000D', 'UI', studyUid);
    addTxt('0020000E', 'UI', seriesInstanceUid);
    addTxt('00200010', 'SH', '1');
    addTxt('00200011', 'IS', String(Math.round(seriesNumber)));
    addTxt('00200013', 'IS', String(idx + 1));
    if (anc.imagePositionPatient) {
      addTxt('00200032', 'DS', anc.imagePositionPatient.map(fmtDs).join('\\'));
    }
    if (anc.imageOrientationPatient) {
      addTxt('00200037', 'DS', anc.imageOrientationPatient.map(fmtDs).join('\\'));
    }
    addTxt('00200052', 'UI', anc.frameOfReferenceUid);
    addTxt('00201040', 'LO', undefined, true);
    if (anc.sliceLocation !== undefined) addTxt('00201041', 'DS', fmtDs(anc.sliceLocation));

    els.push({ tag: '00280002', vr: 'US', valor: bytesUint16(1) });
    addTxt('00280004', 'CS', 'MONOCHROME2');
    els.push({ tag: '00280010', vr: 'US', valor: bytesUint16(rows) });
    els.push({ tag: '00280011', vr: 'US', valor: bytesUint16(columns) });
    if (anc.pixelSpacing) {
      addTxt('00280030', 'DS', `${fmtDs(anc.pixelSpacing[0])}\\${fmtDs(anc.pixelSpacing[1])}`);
    }
    els.push({ tag: '00280100', vr: 'US', valor: bytesUint16(16) });
    els.push({ tag: '00280101', vr: 'US', valor: bytesUint16(16) });
    els.push({ tag: '00280102', vr: 'US', valor: bytesUint16(15) });
    els.push({ tag: '00280103', vr: 'US', valor: bytesUint16(0) });
    addTxt('00281050', 'DS', String(Math.round(janela.center)));
    addTxt('00281051', 'DS', String(Math.max(1, Math.round(janela.width))));
    addTxt('00281052', 'DS', '0');
    addTxt('00281053', 'DS', '1');
    addTxt('00281054', 'LO', rescaleType);

    els.push({ tag: '7FE00010', vr: 'OW', valor: bytesPixelsUint16Le(pixels) });

    els.sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
    const dataset = concat(els.map(codificarElementoExplicitLe));
    const bytes = buildPart10({
      sopClassUid: SOP_CLASS_MR_IMAGE_STORAGE,
      sopInstanceUid,
      transferSyntaxUid: EXPLICIT_VR_LITTLE_ENDIAN,
      dataset,
    });

    arquivos.push({
      nomeArquivo: `${prefixoArquivo}_${String(idx + 1).padStart(4, '0')}.dcm`,
      sopInstanceUid,
      bytes,
    });
  }

  return {
    seriesInstanceUid,
    seriesNumber,
    seriesDescription,
    arquivos,
  };
}
