import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';

const root = path.resolve(import.meta.dirname, '..');

test('Edge recommendations sends sanitized real profile and workouts and preserves controlled errors', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = {
    VITE_SUPABASE_URL: process.env.VITE_SUPABASE_URL,
    VITE_SUPABASE_ANON_KEY: process.env.VITE_SUPABASE_ANON_KEY,
    VITE_AI_RECOMMENDATIONS_PILOT: process.env.VITE_AI_RECOMMENDATIONS_PILOT,
  };
  const tempEnvDir = await mkdtemp(path.join(os.tmpdir(), 'titantrack-vite-test-'));
  process.env.VITE_SUPABASE_URL = 'https://fake-project.supabase.co';
  process.env.VITE_SUPABASE_ANON_KEY = 'offline-fake-anon-key';
  process.env.VITE_AI_RECOMMENDATIONS_PILOT = 'true';

  const calls = [];
  let responseStatus = 200;
  let rejectFetch = false;
  let supabaseClient;
  let originalGetSession;
  globalThis.fetch = async (input, init) => {
    if (rejectFetch) throw new TypeError('simulated offline network failure');
    calls.push({
      url: String(input),
      method: init?.method,
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    });
    return new Response(
      JSON.stringify(
        responseStatus === 200
          ? { data: [{ title: 'Consejo ficticio', description: 'Contenido de prueba', category: 'strength' }], credits: { remaining: 7, reset_at: '2027-01-01T00:00:00Z', unlimited: false } }
          : responseStatus === 429
            ? { error: 'Cuota agotada', code: 'DAILY_QUOTA_EXHAUSTED', remaining: 7, reset_at: '2027-01-01T00:00:00Z' }
            : { error: 'internal provider details must not be surfaced' }
      ),
      { status: responseStatus, headers: { 'Content-Type': 'application/json' } }
    );
  };

  let server;
  try {
    server = await createServer({
      configFile: false,
      root,
      envDir: tempEnvDir,
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'silent',
    });
    ({ supabase: supabaseClient } = await server.ssrLoadModule(
      '/src/lib/supabaseClient.ts'
    ));
    originalGetSession = supabaseClient.auth.getSession;
    supabaseClient.auth.getSession = async () => ({
      data: {
        session: {
          access_token: 'offline.fake.access-token',
        },
      },
      error: null,
    });
    const service = await server.ssrLoadModule('/services/aiService.edge.ts');
    const componentModule = await server.ssrLoadModule('/components/Recommendations.tsx');
    assert.equal(componentModule.isRecommendationsPilotEnabled(true, false, 'true', 'http://localhost:3001', true), true);
    assert.equal(componentModule.isRecommendationsPilotEnabled(false, true, 'true', 'https://titantrack-clean.vercel.app', true), true);
    assert.equal(componentModule.isRecommendationsPilotEnabled(true, false, 'true', 'http://localhost:3000', true), false);
    assert.equal(componentModule.isRecommendationsPilotEnabled(false, true, 'true', 'https://preview-titantrack.vercel.app', true), false);
    assert.equal(componentModule.isRecommendationsPilotEnabled(false, true, 'true', 'https://titantrack-clean.vercel.app.evil.test', true), false);
    assert.equal(componentModule.isRecommendationsPilotEnabled(true, false, 'false', 'http://localhost:3001', true), false);
    assert.equal(componentModule.isRecommendationsPilotEnabled(false, true, 'true', 'https://titantrack-clean.vercel.app', false), false);

    const sampleWorkouts = [
      {
        id: 'w1',
        date: '2026-12-01',
        name: 'Empuje',
        exercises: [
          {
            id: 'e1',
            name: 'Press banca',
            category: 'strength',
            sets: [{ id: 's1', reps: 8, weight: 80, completed: true, restTime: '90s' }],
          },
        ],
      },
    ];
    const sampleProfile = {
      displayName: 'Alex',
      plan: 'pro',
      userId: 'u-123',
      user_id: 'u-123',
      email: 'alex@example.com',
      birthYear: 1995,
      sex: 'male',
      goal: 'strength',
      level: 'intermediate',
      weightKg: 78,
      heightCm: 178,
      trainingDaysPerWeek: 4,
      sessionMinutes: 60,
      preferredStyle: 'upper_lower',
      equipment: ['Barra', 'Mancuernas'],
      limitations: 'Ninguna',
      measurements: { waistCm: 80 },
    };

    const result = await service.getPersonalizedRecommendationsGroq(sampleWorkouts, sampleProfile);
    assert.deepEqual(result, {
      recommendations: [{ title: 'Consejo ficticio', description: 'Contenido de prueba', category: 'strength' }],
      credits: { remaining: 7, reset_at: '2027-01-01T00:00:00Z', unlimited: false },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://aziowzwhizjytzcqfent.supabase.co/functions/v1/groq-recommendations');
    assert.equal(calls[0].method, 'POST');
    assert.deepEqual(calls[0].body, service.buildRecommendationRequest(sampleWorkouts, sampleProfile));
    assert.equal(calls[0].headers.has('Authorization'), true);
    assert.equal(calls[0].headers.get('Content-Type'), 'application/json');
    assert.equal(calls[0].headers.has('apikey'), false);
    assert.equal(calls[0].headers.has('x-client-info'), false);

    for (const status of [401, 403, 429, 500, 502, 503, 504]) {
      responseStatus = status;
      await assert.rejects(service.getPersonalizedRecommendationsGroq(sampleWorkouts, sampleProfile), (error) => {
        assert.equal(error instanceof service.EdgeRecommendationsError, true);
        assert.equal(error.status, status);
        assert.equal(error.message.includes('internal provider details'), false);
        return true;
      });
    }

    rejectFetch = true;
    await assert.rejects(service.getPersonalizedRecommendationsGroq(sampleWorkouts, sampleProfile), (error) => {
      assert.equal(error instanceof service.EdgeRecommendationsError, true);
      assert.equal(error.status, null);
      assert.equal(error.message.includes('No se reintentó'), true);
      return true;
    });

    const component = await readFile(
      path.join(root, 'components', 'Recommendations.tsx'),
      'utf8'
    );
    assert.match(component, /from '\.\.\/services\/aiService\.edge'/);
    assert.doesNotMatch(component, /from '\.\.\/services\/aiService'/);
    assert.doesNotMatch(component, /\buseEffect\b/);
    assert.match(component, /import\.meta\.env\.VITE_AI_RECOMMENDATIONS_PILOT/);
    assert.match(component, /import\.meta\.env\.DEV === true/);
    assert.match(component, /import\.meta\.env\.PROD === true/);
    assert.match(component, /window\.confirm\(/);
    assert.match(component, /!pilotEnabled \|\| !isLoggedIn \|\| requestInFlightRef\.current/);
    assert.match(component, /disabled=\{!pilotEnabled \|\| !isLoggedIn \|\| loading\}/);
    assert.match(component, /Se enviarán tu perfil y tus últimos entrenamientos al servicio de IA para generar recomendaciones\. Consume 1 crédito\. ¿Continuar\?/);
    assert.match(component, /Recomendaciones basadas en tu perfil y tus últimos entrenamientos\./);
    assert.match(component, /Registra entrenamientos para obtener recomendaciones más precisas\./);
    assert.match(component, /La generación con IA no está disponible en este momento\./);
    assert.doesNotMatch(component, /consejos personalizados/);
    assert.match(component, /if \(!pilotEnabled \|\| !isLoggedIn \|\| requestInFlightRef\.current\) return/);
    assert.match(component, /requestInFlightRef\.current = true/);
    assert.match(component, /finally\s*\{[\s\S]*requestInFlightRef\.current = false/);
    assert.ok(
      component.indexOf('if (!window.confirm(') <
        component.indexOf('getPersonalizedRecommendationsGroq(workouts, profile);')
    );
    assert.match(component, /setPilotRecommendations\(result\.recommendations\)/);
    assert.doesNotMatch(component, /setRecommendations\(recs\)/);
    assert.doesNotMatch(component, /generateRoutineGroq/);
    assert.match(component, /getPersonalizedRecommendationsGroq\(workouts, profile\)/);
    assert.match(component, /Generar recomendaciones/);
    assert.match(component, /GENERANDO\.\.\./);
    assert.match(component, /Tus recomendaciones/);
    for (const message of [
      'La sesión no es válida o ha caducado.',
      'El acceso a esta prueba no está permitido.',
      'Has usado tus 8 créditos Free de este mes.',
      'El servicio de IA no está disponible temporalmente.',
      'El proveedor de IA devolvió una respuesta no válida.',
      'La solicitud superó el tiempo de espera.',
      'No se pudo confirmar el resultado. No se reintentó la solicitud.',
    ]) {
      assert.ok(component.includes(message), `Missing controlled UI message: ${message}`);
    }
  } finally {
    if (supabaseClient && originalGetSession) {
      supabaseClient.auth.getSession = originalGetSession;
    }
    if (server) await server.close();
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(tempEnvDir, { recursive: true, force: true });
  }
});

test('Edge recommendations accepts legacy direct array response format', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = {
    VITE_SUPABASE_URL: process.env.VITE_SUPABASE_URL,
    VITE_SUPABASE_ANON_KEY: process.env.VITE_SUPABASE_ANON_KEY,
  };
  const tempEnvDir = await mkdtemp(path.join(os.tmpdir(), 'titantrack-vite-test-'));
  process.env.VITE_SUPABASE_URL = 'https://fake-project.supabase.co';
  process.env.VITE_SUPABASE_ANON_KEY = 'offline-fake-anon-key';

  let supabaseClient;
  let originalGetSession;
  let server;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify([{ title: 'Consejo legado', description: 'Formato directo', category: 'recovery' }]),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );

  try {
    server = await createServer({
      configFile: false,
      root,
      envDir: tempEnvDir,
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'silent',
    });
    ({ supabase: supabaseClient } = await server.ssrLoadModule('/src/lib/supabaseClient.ts'));
    originalGetSession = supabaseClient.auth.getSession;
    supabaseClient.auth.getSession = async () => ({
      data: { session: { access_token: 'offline.fake.access-token' } },
      error: null,
    });
    const service = await server.ssrLoadModule('/services/aiService.edge.ts');
    const result = await service.getPersonalizedRecommendationsGroq([], {
      displayName: 'Alex',
      plan: 'free',
      sex: '',
      goal: '',
      level: '',
      preferredStyle: '',
      equipment: [],
      limitations: '',
      measurements: {},
    });
    assert.deepEqual(result, {
      recommendations: [{ title: 'Consejo legado', description: 'Formato directo', category: 'recovery' }],
      credits: null,
    });
  } finally {
    if (supabaseClient && originalGetSession) {
      supabaseClient.auth.getSession = originalGetSession;
    }
    if (server) await server.close();
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(tempEnvDir, { recursive: true, force: true });
  }
});

test('buildRecommendationRequest enforces limits, omits forbidden keys, drops 0-rep sets, and fills empty strings', async () => {
  const originalEnv = {
    VITE_SUPABASE_URL: process.env.VITE_SUPABASE_URL,
    VITE_SUPABASE_ANON_KEY: process.env.VITE_SUPABASE_ANON_KEY,
  };
  const tempEnvDir = await mkdtemp(path.join(os.tmpdir(), 'titantrack-vite-test-'));
  process.env.VITE_SUPABASE_URL = 'https://fake-project.supabase.co';
  process.env.VITE_SUPABASE_ANON_KEY = 'offline-fake-anon-key';

  let server;
  try {
    server = await createServer({
      configFile: false,
      root,
      envDir: tempEnvDir,
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'silent',
    });
    const service = await server.ssrLoadModule('/services/aiService.edge.ts');

    const longText = 'x'.repeat(600);
    const workouts = Array.from({ length: 12 }, (_, idx) => ({
      id: idx === 11 ? '   ' : `w-${idx + 1}`,
      date: idx === 11 ? '' : `2026-12-${String(12 - idx).padStart(2, '0')}`,
      name: idx === 11 ? '' : `Entreno ${idx + 1} ${longText}`,
      exercises: Array.from({ length: idx === 0 ? 35 : 1 }, (__, exIdx) => ({
        id: exIdx === 0 && idx === 11 ? '' : `e-${exIdx + 1}`,
        name: exIdx === 0 && idx === 11 ? '  ' : `Ejercicio ${exIdx + 1}`,
        category: exIdx === 0 && idx === 11 ? '' : 'strength',
        sets: [
          { id: 's-drop', reps: 0, weight: 50, completed: true, restTime: '60s' },
          { id: 's-ok', reps: 10, weight: Number.NaN, completed: 'yes', restTime: '90s' },
        ],
      })),
    }));

    const profile = {
      displayName: 'Nombre privado',
      plan: 'infinity',
      userId: 'user-1',
      user_id: 'user-1',
      email: 'user@example.com',
      birthYear: 1990,
      sex: 'female',
      goal: 'muscle_gain',
      level: 'advanced',
      weightKg: 65,
      heightCm: 170,
      trainingDaysPerWeek: 5,
      sessionMinutes: 75,
      preferredStyle: 'push_pull_legs',
      equipment: ['  ', 'Barra', 'y'.repeat(150)],
      limitations: longText,
      measurements: { waistCm: 70 },
    };

    const payload = service.buildRecommendationRequest(workouts, profile);

    assert.equal(payload.workouts.length, 10);
    assert.equal(payload.workouts[0].id, 'w-10');
    assert.equal(payload.workouts[9].id, 'w-1');
    assert.equal(payload.workouts[9].exercises.length, 30);

    const serialized = JSON.stringify(payload);
    assert.ok(new TextEncoder().encode(serialized).length < 100000);

    for (const forbiddenKey of ['plan', 'userId', 'user_id', 'email', 'birthYear']) {
      assert.equal(forbiddenKey in payload, false);
      assert.equal(forbiddenKey in payload.profile, false);
    }

    assert.equal(payload.profile.displayName, '');
    assert.equal(payload.profile.equipment.length, 2);
    assert.equal(payload.profile.equipment[1].length, 100);
    assert.equal(payload.profile.limitations.length, 500);

    const firstExerciseSets = payload.workouts[0].exercises[0].sets;
    assert.equal(firstExerciseSets.length, 1);
    assert.equal(firstExerciseSets[0].id, 's-ok');
    assert.equal(firstExerciseSets[0].weight, 0);
    assert.equal('completed' in firstExerciseSets[0], false);
    assert.equal('restTime' in firstExerciseSets[0], false);

    const emptyTextPayload = service.buildRecommendationRequest(
      [
        {
          id: '',
          date: '   ',
          name: '',
          exercises: [{ id: '', name: '', category: '', sets: [] }],
        },
      ],
      profile
    );
    assert.equal(emptyTextPayload.workouts[0].id, 'Entrenamiento');
    assert.equal(emptyTextPayload.workouts[0].name, 'Entrenamiento');
    assert.equal(emptyTextPayload.workouts[0].date, 'sin fecha');
    assert.equal(emptyTextPayload.workouts[0].exercises[0].id, 'Ejercicio');
    assert.equal(emptyTextPayload.workouts[0].exercises[0].name, 'Ejercicio');
    assert.equal(emptyTextPayload.workouts[0].exercises[0].category, 'general');
  } finally {
    if (server) await server.close();
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(tempEnvDir, { recursive: true, force: true });
  }
});
