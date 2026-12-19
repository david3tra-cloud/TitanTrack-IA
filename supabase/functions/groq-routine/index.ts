/**
 * Edge Function: groq-routine
 * Proxy de generación de rutina IA.
 * Contrato conservado: recibe RoutineParams y devuelve Routine.
 * El handler está separado de Deno.serve para poder importarlo en pruebas.
 */

import { corsCheck, corsOptionsResponse } from '../_shared/cors.ts';
import { validateSession, isPilotUserAllowed } from '../_shared/auth.ts';
import { callGroq, GroqClientError } from '../_shared/groq-client.ts';
import { ServerRateLimiter, RateLimiterNotConfiguredError } from '../_shared/server-rate-limit.ts';
import {
  validateBodySize,
  validateRoutineRequest,
  validateRoutineResponse,
  ValidationErrorImpl,
  type ValidatedRoutineRequest,
} from '../_shared/validate.ts';
import { ROUTINE_FOCUSES } from '../../../shared/routine.ts';
import { MonthlyCreditService, MonthlyCreditServiceNotConfiguredError, newReservationId } from '../_shared/monthly-credits.ts';

const ALLOWED_ORIGINS: Record<string, string> = {
  'http://localhost:3001': 'http://localhost:3001',
  'https://titantrack-clean.vercel.app': 'https://titantrack-clean.vercel.app',
} as const;

function allowedOriginHeader(origin: string | null): string {
  return origin && origin in ALLOWED_ORIGINS ? ALLOWED_ORIGINS[origin] : '';
}

type HandlerDeps = {
  validateSession?: typeof validateSession;
  callGroq?: typeof callGroq;
  RateLimiter?: new () => { check(userId: string, functionName: string): Promise<{ allowed: boolean; remaining: number; resetAt: Date }> };
  isPilotUserAllowed?: typeof isPilotUserAllowed;
  MonthlyCredits?: new () => any;
};

function buildPrompt(req: ValidatedRoutineRequest): string {
  const outputFormat = `Devuelve SOLO un JSON con estas claves exactas:
{
  "name": "string",
  "description": "string",
  "exercises": [
    { "name": "string", "sets": number, "reps": "string", "restTime": "string" }
  ]
}
No traduzcas ni cambies las claves JSON. Todo el texto visible de los valores debe estar en español: nombre y descripción de la rutina, nombres de ejercicios e indicaciones de repeticiones y descanso.`;

  if (req.mode === 'pro_plan') {
    return `Eres un entrenador personal especializado en planificación de entrenamiento.
Crea un plan de entrenamiento de gimnasio con estos parámetros:
- Días por semana: ${req.daysPerWeek}
- Objetivo principal: ${req.objective}
- Nivel: ${req.level}
- Equipamiento: ${req.equipment || 'ninguno especificado'}
- Duración de sesión: ${req.sessionMinutes ?? 60} minutos

${outputFormat}

MODO PLAN SEMANAL: El plan debe cubrir exactamente ${req.daysPerWeek} días. Usa días en español (Lunes, Martes, Miércoles, Jueves, Viernes, Sábado, Domingo) y en orden.`;
  }

  return `Eres un entrenador personal especializado en planificación de entrenamiento.
Crea UNA sola sesión de gimnasio, sin dividirla en días, con estos parámetros:
- Objetivo principal: ${req.objective}
- Nivel: ${req.level}
- Equipamiento: ${req.equipment || 'ninguno especificado'}
- Duración de la sesión: ${req.sessionMinutes ?? 60} minutos
- Grupos musculares o enfoques seleccionados: ${ROUTINE_FOCUSES
    .filter((option) => req.focuses.includes(option.value))
    .map((option) => option.label)
    .join(', ')}

Representa cada uno de los grupos seleccionados con al menos un ejercicio adecuado. Reparte el volumen de toda la sesión entre los grupos elegidos, sin repetir el volumen completo por grupo.
Diseña la sesión tomando como referencia orientativa unas 20 series de trabajo totales para toda la sesión, con un margen aproximado de 17 a 23 en conjunto. Cuenta las series sumando las series de cada ejercicio; 20 series no significa 20 ejercicios ni 20 series por grupo. Ajusta la propuesta para que sea coherente con los parámetros y no conviertas ese margen en una condición rígida.
Incluye únicamente ejercicios reales en la lista "exercises". No añadas encabezados de días como ejercicios ni crees una división semanal. Si se seleccionó Cuerpo completo, úsalo como enfoque exclusivo de la sesión.

${outputFormat}`;
}

type CreditSnapshot = {
  remaining: number | null;
  reset_at: string | null;
  unlimited: boolean;
};

function toCreditsPayload(
  creditState: { remaining: number | null; reset_at: string | null; unlimited?: boolean } | null,
  unlimited: boolean
): CreditSnapshot | null {
  if (!creditState) return null;
  return {
    remaining: creditState.remaining ?? null,
    reset_at: creditState.reset_at ?? null,
    unlimited: typeof creditState.unlimited === 'boolean' ? creditState.unlimited : unlimited,
  };
}

async function safeRefund(
  monthlyCredits: { refund(reservationId: string): Promise<{ remaining: number | null; reset_at: string | null; unlimited?: boolean }> },
  reservationId: string
): Promise<{ remaining: number | null; reset_at: string | null; unlimited?: boolean } | null> {
  try {
    return await monthlyCredits.refund(reservationId);
  } catch {
    console.error(reservationId);
    return null;
  }
}

function errorResponse(
  message: string,
  status: number,
  origin: string | null,
  details: Record<string, unknown> = {}
): Response {
  return new Response(JSON.stringify({ error: message, ...details }), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': allowedOriginHeader(origin),
    },
  });
}

export async function handler(
  req: Request,
  deps: HandlerDeps = {}
): Promise<Response> {
  const origin = req.headers.get('Origin');

  if (req.method === 'OPTIONS') {
    return corsOptionsResponse(origin);
  }

  if (req.method !== 'POST') {
    return errorResponse('Método no permitido', 405, origin);
  }

  const corsError = corsCheck(origin);
  if (corsError) return corsError;

  // Leer y validar el cuerpo antes de autenticar y consumir cuota.
  let bodyText: string;
  try {
    bodyText = await req.text();
  } catch {
    return errorResponse('Cuerpo inválido', 400, origin);
  }

  let requestData: ValidatedRoutineRequest;
  try {
    validateBodySize(bodyText);
    requestData = validateRoutineRequest(JSON.parse(bodyText));
  } catch (err) {
    if (err instanceof ValidationErrorImpl) {
      return errorResponse(err.message, err.status, origin);
    }
    if (err instanceof SyntaxError) {
      return errorResponse('Cuerpo inválido', 400, origin);
    }
    return errorResponse('Error interno', 500, origin);
  }

  const validateSessionFn = deps.validateSession ?? validateSession;
  const session = await validateSessionFn(req);
  if (!session) {
    return errorResponse('No autorizado', 401, origin);
  }

  // Restricción del piloto en servidor: comprueba exclusivamente el userId de la sesión validada
  const isPilotAllowedFn = deps.isPilotUserAllowed ?? isPilotUserAllowed;
  if (!isPilotAllowedFn(session.userId)) {
    return errorResponse('Acceso denegado: usuario no incluido en el piloto de IA', 403, origin);
  }

  const MonthlyCreditsClass = deps.MonthlyCredits ?? MonthlyCreditService;
  const reservationId = newReservationId();
  let credits;
  const monthlyCredits = (() => { try { return new MonthlyCreditsClass(); } catch { return null; } })();
  if (!monthlyCredits) return errorResponse('Servicio de IA no disponible temporalmente', 503, origin);
  try {
    credits = await monthlyCredits.reserve(session.userId, reservationId, 'routine', requestData.mode === 'pro_plan');
  } catch (err) {
    if (err instanceof MonthlyCreditServiceNotConfiguredError) return errorResponse('Servicio de IA no disponible temporalmente', 503, origin);
    return errorResponse('Error interno', 500, origin);
  }
  if (!credits.allowed) {
    if (credits.code === 'PLAN_REQUIRED') return errorResponse('La operación requiere un plan Pro.', 403, origin);
    const creditPayload = { remaining: credits.remaining, reset_at: credits.resetAt, unlimited: credits.unlimited };
    return errorResponse(`Has usado tus 8 créditos Free de este mes. Se renuevan el ${credits.resetAt.slice(0, 10)}.`, 429, origin, {
      code: 'MONTHLY_CREDITS_EXHAUSTED', remaining: credits.remaining, reset_at: credits.resetAt, credits: creditPayload,
    });
  }
  // La cuota diaria es antiabuso y no se reembolsa.
  const RateLimiterClass = deps.RateLimiter ?? ServerRateLimiter;
  let limitResult;
  try {
    const rateLimiter = new RateLimiterClass();
    limitResult = await rateLimiter.check(session.userId, 'groq-routine');
  } catch (err) {
    if (err instanceof RateLimiterNotConfiguredError) {
      const refunded = await safeRefund(monthlyCredits, reservationId);
      return errorResponse('Servicio de IA no disponible temporalmente', 503, origin, { credits: toCreditsPayload(refunded, credits.unlimited) });
    }
    const refunded = await safeRefund(monthlyCredits, reservationId);
    return errorResponse('Error interno', 500, origin, { credits: toCreditsPayload(refunded, credits.unlimited) });
  }

  if (!limitResult.allowed) {
    const refunded = await safeRefund(monthlyCredits, reservationId);
    const creditPayload = toCreditsPayload(refunded, credits.unlimited);
    return errorResponse('Cuota diaria de IA agotada', 429, origin, {
      code: 'DAILY_QUOTA_EXHAUSTED',
      remaining: creditPayload?.remaining ?? null,
      reset_at: limitResult.resetAt.toISOString(),
      credits: creditPayload,
    });
  }

  const callGroqFn = deps.callGroq ?? callGroq;
  let routine: {
    id: string;
    name: string;
    description: string;
    exercises: Array<{ id: string; name: string; sets: number; reps: string; restTime: string }>;
  };
  try {
    const prompt = buildPrompt(requestData);
    const content = await callGroqFn([{ role: 'user', content: prompt }]);
    const validatedRoutine = validateRoutineResponse(content);
    routine = {
      id: Math.random().toString(36).slice(2, 11),
      name: validatedRoutine.name,
      description: validatedRoutine.description,
      exercises: validatedRoutine.exercises.map((exercise) => ({
        id: Math.random().toString(36).slice(2, 11),
        ...exercise,
      })),
    };
  } catch (err) {
    if (err instanceof GroqClientError) {
      const refunded = await safeRefund(monthlyCredits, reservationId);
      return errorResponse(err.info.message, err.info.status, origin, { credits: toCreditsPayload(refunded, credits.unlimited) });
    }
    if (err instanceof ValidationErrorImpl && err.status === 502) {
      const refunded = await safeRefund(monthlyCredits, reservationId);
      return errorResponse('Respuesta inesperada del proveedor de IA', 502, origin, { credits: toCreditsPayload(refunded, credits.unlimited) });
    }
    const refunded = await safeRefund(monthlyCredits, reservationId);
    return errorResponse('Error interno', 500, origin, { credits: toCreditsPayload(refunded, credits.unlimited) });
  }

  try {
    await monthlyCredits.confirm(reservationId);
  } catch (err) {
    console.error(reservationId, err);
  }

  return new Response(
    JSON.stringify({
      data: routine,
      credits: { remaining: credits.remaining, reset_at: credits.resetAt, unlimited: credits.unlimited },
    }),
    {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': ALLOWED_ORIGINS[origin!],
      },
    }
  );
}

if (import.meta.main) {
  Deno.serve((req) => handler(req));
}
