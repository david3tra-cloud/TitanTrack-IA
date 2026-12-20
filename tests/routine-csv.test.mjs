import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';

const root = path.resolve(import.meta.dirname, '..');

async function loadRoutineCsvModule() {
  const tempEnvDir = await mkdtemp(path.join(os.tmpdir(), 'titantrack-csv-test-'));
  const server = await createServer({
    configFile: false,
    root,
    envDir: tempEnvDir,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  });
  const mod = await server.ssrLoadModule('/shared/routineCsv.ts');
  return {
    mod,
    cleanup: async () => {
      await server.close();
      await rm(tempEnvDir, { recursive: true, force: true });
    },
  };
}

test('ROUTINE_CSV_TEMPLATE parses into 3 valid exercises and starts with BOM', async () => {
  const { mod, cleanup } = await loadRoutineCsvModule();
  try {
    assert.equal(mod.ROUTINE_CSV_TEMPLATE.startsWith('\uFEFF'), true);
    assert.equal(mod.ROUTINE_CSV_TEMPLATE.includes('\r\n'), true);

    const result = mod.parseRoutineCsv(mod.ROUTINE_CSV_TEMPLATE);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.exercises, [
      { name: 'Press banca', sets: 4, reps: '8-10', restTime: '90s' },
      { name: 'Sentadilla', sets: 4, reps: '6-8', restTime: '120s' },
      { name: 'Remo con barra', sets: 3, reps: '10-12', restTime: '60s' },
    ]);
  } finally {
    await cleanup();
  }
});

test('parseRoutineCsv supports comma separator, quoted cells with newlines, BOM, and accented/synonym headers', async () => {
  const { mod, cleanup } = await loadRoutineCsvModule();
  try {
    const csv =
      '\uFEFF' +
      [
        'Nómbre,Sets,Repeticiónes,restTime',
        '"Press, ""inclinado""\ncon mancuernas",4,"8-10",',
        'Dominadas,3,al fallo,75s',
      ].join('\n');

    const result = mod.parseRoutineCsv(csv);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.exercises, [
      {
        name: 'Press, "inclinado"\ncon mancuernas',
        sets: 4,
        reps: '8-10',
        restTime: '60s',
      },
      {
        name: 'Dominadas',
        sets: 3,
        reps: 'al fallo',
        restTime: '75s',
      },
    ]);
  } finally {
    await cleanup();
  }
});

test('parseRoutineCsv reports line number when sets is out of range without partial imports', async () => {
  const { mod, cleanup } = await loadRoutineCsvModule();
  try {
    const csv = [
      'ejercicio;series;repeticiones;descanso',
      'Press banca;4;8-10;90s',
      'Sentadilla;101;6-8;120s',
    ].join('\n');

    const result = mod.parseRoutineCsv(csv);
    assert.deepEqual(result.exercises, []);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0], /^Línea 3:.*series.*1 y 100/);
  } finally {
    await cleanup();
  }
});

test('parseRoutineCsv rejects more than 30 exercise rows and empty files', async () => {
  const { mod, cleanup } = await loadRoutineCsvModule();
  try {
    const emptyResult = mod.parseRoutineCsv('\uFEFF   \r\n  ');
    assert.deepEqual(emptyResult.exercises, []);
    assert.equal(emptyResult.errors.length > 0, true);

    const rows = Array.from({ length: 31 }, (_, i) => `Ejercicio ${i + 1};3;10;60s`);
    const tooManyCsv = ['ejercicio;series;repeticiones;descanso', ...rows].join('\n');
    const tooManyResult = mod.parseRoutineCsv(tooManyCsv);
    assert.deepEqual(tooManyResult.exercises, []);
    assert.equal(tooManyResult.errors.length, 1);
    assert.match(tooManyResult.errors[0], /30/);
  } finally {
    await cleanup();
  }
});

test('parseRoutineCsv strips leading formula-injection characters from text fields', async () => {
  const { mod, cleanup } = await loadRoutineCsvModule();
  try {
    const csv = [
      'exercise;sets;reps;rest',
      '=CMD("calc");3;=10;+60s',
      '@Sentadilla;4;-8-10;@90s',
    ].join('\n');

    const result = mod.parseRoutineCsv(csv);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.exercises, [
      { name: 'CMD("calc")', sets: 3, reps: '10', restTime: '60s' },
      { name: 'Sentadilla', sets: 4, reps: '8-10', restTime: '90s' },
    ]);
  } finally {
    await cleanup();
  }
});
