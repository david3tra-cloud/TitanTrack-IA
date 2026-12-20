export interface ParsedRoutineCsvExercise {
  name: string;
  sets: number;
  reps: string;
  restTime: string;
}

export interface ParseRoutineCsvResult {
  exercises: ParsedRoutineCsvExercise[];
  errors: string[];
}

export const ROUTINE_CSV_TEMPLATE =
  '\uFEFF' +
  [
    'ejercicio;series;repeticiones;descanso',
    'Press banca;4;8-10;90s',
    'Sentadilla;4;6-8;120s',
    'Remo con barra;3;10-12;60s',
  ].join('\r\n');

const MAX_ROUTINE_CSV_ROWS = 30;
const MAX_NAME_LENGTH = 100;
const MAX_REPS_LENGTH = 20;
const MAX_REST_LENGTH = 20;

type ColumnKey = 'name' | 'sets' | 'reps' | 'restTime';

const HEADER_ALIASES: Record<string, ColumnKey> = {
  ejercicio: 'name',
  exercise: 'name',
  nombre: 'name',
  series: 'sets',
  sets: 'sets',
  repeticiones: 'reps',
  reps: 'reps',
  descanso: 'restTime',
  rest: 'restTime',
  resttime: 'restTime',
};

function normalizeHeader(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function sanitizeCsvText(value: string): string {
  const trimmed = value.trim();
  if (/^[=+\-@]/.test(trimmed)) {
    return trimmed.slice(1).trim();
  }
  return trimmed;
}

function detectSeparator(input: string): ';' | ',' {
  let inQuotes = false;
  let semicolons = 0;
  let commas = 0;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') i++;
        else inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ';') {
      semicolons++;
    } else if (ch === ',') {
      commas++;
    } else if (ch === '\r' || ch === '\n') {
      break;
    }
  }

  return commas > semicolons ? ',' : ';';
}

function parseCsvRows(
  input: string,
  separator: ';' | ','
): { rows: Array<{ line: number; cells: string[] }>; error?: string } {
  const rows: Array<{ line: number; cells: string[] }> = [];
  let currentRow: string[] = [];
  let currentCell = '';
  let inQuotes = false;
  let currentLine = 1;
  let rowStartLine = 1;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          currentCell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else if (ch === '\r') {
        if (input[i + 1] === '\n') i++;
        currentCell += '\n';
        currentLine++;
      } else if (ch === '\n') {
        currentCell += '\n';
        currentLine++;
      } else {
        currentCell += ch;
      }
      continue;
    }

    if (ch === '"' && currentCell.length === 0) {
      inQuotes = true;
    } else if (ch === separator) {
      currentRow.push(currentCell);
      currentCell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') i++;
      currentRow.push(currentCell);
      rows.push({ line: rowStartLine, cells: currentRow });
      currentRow = [];
      currentCell = '';
      currentLine++;
      rowStartLine = currentLine;
    } else {
      currentCell += ch;
    }
  }

  if (inQuotes) {
    return { rows: [], error: `Línea ${rowStartLine}: comillas dobles sin cerrar` };
  }

  if (currentCell.length > 0 || currentRow.length > 0) {
    currentRow.push(currentCell);
    rows.push({ line: rowStartLine, cells: currentRow });
  }

  return {
    rows: rows.filter((row) => row.cells.some((cell) => cell.trim() !== '')),
  };
}

export function parseRoutineCsv(text: string): ParseRoutineCsvResult {
  const withoutBom = text.startsWith('\uFEFF') ? text.slice(1) : text;
  if (withoutBom.trim().length === 0) {
    return { exercises: [], errors: ['El archivo CSV está vacío'] };
  }

  const separator = detectSeparator(withoutBom);
  const parsed = parseCsvRows(withoutBom, separator);
  if (parsed.error) {
    return { exercises: [], errors: [parsed.error] };
  }

  if (parsed.rows.length === 0) {
    return { exercises: [], errors: ['El archivo CSV está vacío'] };
  }

  const [headerRow, ...dataRows] = parsed.rows;
  const colIndex: Partial<Record<ColumnKey, number>> = {};

  headerRow.cells.forEach((cell, idx) => {
    const key = HEADER_ALIASES[normalizeHeader(cell)];
    if (key && colIndex[key] === undefined) {
      colIndex[key] = idx;
    }
  });

  const errors: string[] = [];
  if (colIndex.name === undefined || colIndex.sets === undefined || colIndex.reps === undefined) {
    errors.push(
      `Línea ${headerRow.line}: faltan cabeceras obligatorias (ejercicio, series, repeticiones)`
    );
    return { exercises: [], errors };
  }

  if (dataRows.length === 0) {
    return { exercises: [], errors: ['El archivo CSV no contiene filas de ejercicios'] };
  }

  if (dataRows.length > MAX_ROUTINE_CSV_ROWS) {
    return {
      exercises: [],
      errors: [`El archivo supera el máximo de ${MAX_ROUTINE_CSV_ROWS} ejercicios`],
    };
  }

  const exercises: ParsedRoutineCsvExercise[] = [];

  for (const row of dataRows) {
    const rawName = row.cells[colIndex.name] ?? '';
    const rawSets = (row.cells[colIndex.sets] ?? '').trim();
    const rawReps = row.cells[colIndex.reps] ?? '';
    const rawRest = colIndex.restTime !== undefined ? (row.cells[colIndex.restTime] ?? '') : '';

    const name = sanitizeCsvText(rawName);
    const reps = sanitizeCsvText(rawReps);
    const restSanitized = sanitizeCsvText(rawRest);
    const restTime = restSanitized.length > 0 ? restSanitized : '60s';

    let rowHasError = false;

    if (name.length === 0) {
      errors.push(`Línea ${row.line}: el nombre del ejercicio es obligatorio`);
      rowHasError = true;
    } else if (name.length > MAX_NAME_LENGTH) {
      errors.push(`Línea ${row.line}: el nombre supera los ${MAX_NAME_LENGTH} caracteres`);
      rowHasError = true;
    }

    const setsNumber = /^\d+$/.test(rawSets) ? Number(rawSets) : NaN;
    if (!Number.isInteger(setsNumber) || setsNumber < 1 || setsNumber > 100) {
      errors.push(`Línea ${row.line}: series debe ser un número entre 1 y 100`);
      rowHasError = true;
    }

    if (reps.length === 0) {
      errors.push(`Línea ${row.line}: repeticiones es obligatorio`);
      rowHasError = true;
    } else if (reps.length > MAX_REPS_LENGTH) {
      errors.push(`Línea ${row.line}: repeticiones supera los ${MAX_REPS_LENGTH} caracteres`);
      rowHasError = true;
    }

    if (restTime.length > MAX_REST_LENGTH) {
      errors.push(`Línea ${row.line}: descanso supera los ${MAX_REST_LENGTH} caracteres`);
      rowHasError = true;
    }

    if (!rowHasError) {
      exercises.push({
        name,
        sets: setsNumber,
        reps,
        restTime,
      });
    }
  }

  if (errors.length > 0) {
    return { exercises: [], errors };
  }

  return { exercises, errors: [] };
}
