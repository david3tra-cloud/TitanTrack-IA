/**
 * Edge Function: groq-recommendations
 * Proxy de recomendaciones IA (Coach IA).
 * Contrato conservado: recibe { workouts, profile } y devuelve Recommendation[].
 * El handler está separado de Deno.serve para poder importarlo en pruebas.
 */

import { corsCheck, corsOptionsResponse } from '../_shared/cors.ts';
import { validateSession, isPilotUserAllowed } from '../_shared/auth.ts';
import { callGroq, GroqClientError } from '../_shared/groq-client.ts';
import { ServerRateLimiter, RateLimiterNotConfiguredError } from '../_shared/server-rate-limit.ts';
import { MonthlyCreditService, MonthlyCreditServiceNotConfiguredError, newReservationId } from '../_shared/monthly-credits.ts';
import {
  validateBodySize,
  validateRecommendationRequest,
  validateRecommendationsResponse,
  ValidationErrorImpl,
  type ValidatedRecommendationRequest,
} from '../_shared/validate.ts';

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

function buildPrompt({ workouts, profile }: ValidatedRecommendationRequest): string {
  const historySummary = workouts
    .slice(-10)
    .map(
      (w) =>
        `${w.date} - ${w.exercises
          .map((e: any) => `${e.name} (${e.sets.length} series)`)
          .join(', ')}`
    )
    .join('\n');

  return `Eres un entrenador personal experto.
Analiza el siguiente PERFIL e historial de entrenamientos.
Devuelve SOLO un JSON con este formato exacto:
[
  {
    "title": "string",
    "description": "string",
    "category": "strength" | "recovery" | "nutrition" | "technique"
  }
]

Reglas:
- Devuelve entre 3 y 5 recomendaciones, en español.
- "title": máximo 80 caracteres. "description": máximo 250 caracteres.
- "category": exactamente uno de strength, recovery, nutrition, technique.
- Responde solo con el JSON, sin texto antes ni después y sin bloques de código.

Perfil:
${JSON.stringify(profile)}

Entrenamientos recientes:
${historySummary}
`;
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

  let requestData: ValidatedRecommendationRequest;
  try {
    validateBodySize(bodyText);
    requestData = validateRecommendationRequest(JSON.parse(bodyText));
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
    credits = await monthlyCredits.reserve(session.userId, reservationId, 'recommendation');
  } catch (err) {
    if (err instanceof MonthlyCreditServiceNotConfiguredError) return errorResponse('Servicio de IA no disponible temporalmente', 503, origin);
    return errorResponse('Error interno', 500, origin);
  }
  if (!credits.allowed) {
    const creditPayload = { remaining: credits.remaining, reset_at: credits.resetAt, unlimited: credits.unlimited };
    return errorResponse(`Has usado tus 8 créditos Free de este mes. Se renuevan el ${credits.resetAt.slice(0, 10)}.`, 429, origin, {
      code: 'MONTHLY_CREDITS_EXHAUSTED', remaining: credits.remaining, reset_at: credits.resetAt, credits: creditPayload,
    });
  }

  // La cuota diaria se conserva como freno antiabuso y no se reembolsa.
  const RateLimiterClass = deps.RateLimiter ?? ServerRateLimiter;
  let limitResult;
  try {
    const rateLimiter = new RateLimiterClass();
    limitResult = await rateLimiter.check(session.userId, 'groq-recommendations');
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
  let recommendations: ReturnType<typeof validateRecommendationsResponse>;
  try {
    const prompt = buildPrompt(requestData);
    const content = await callGroqFn([{ role: 'user', content: prompt }], { maxTokens: 4000 });
    recommendations = validateRecommendationsResponse(content);
  } catch (err) {
    if (err instanceof GroqClientError) {
      const refunded = await safeRefund(monthlyCredits, reservationId);
      return errorResponse(err.info.message, err.info.status, origin, { credits: toCreditsPayload(refunded, credits.unlimited) });
    }
    if (err instanceof ValidationErrorImpl && err.status === 502) {
      console.error('groq-recommendations: respuesta no válida', err instanceof Error ? err.message : 'desconocido');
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
      data: recommendations,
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
