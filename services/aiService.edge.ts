/// <reference types="vite/client" />

/**
 * services/aiService.edge.ts
 * Cliente de Edge Functions de Supabase. Recomendaciones usa un payload
 * ficticio y explícito durante el piloto local.
 *
 * La generación de recomendaciones y rutinas usa Edge Functions.
 */

import { supabase } from '../src/lib/supabaseClient';
import type { Recommendation, Routine } from '../types';
import type { RoutineFocus } from '../shared/routine';

const FUNCTIONS_BASE =
  'https://aziowzwhizjytzcqfent.supabase.co/functions/v1';

async function getAccessToken(): Promise<string> {
  try {
    const {
      data: { session },
      error,
    } = await supabase.auth.getSession();
    if (error || !session?.access_token) {
      throw new EdgeRecommendationsError(401, 'No hay sesión válida de Supabase');
    }
    return session.access_token;
  } catch (error) {
    if (error instanceof EdgeRecommendationsError) throw error;
    throw new EdgeRecommendationsError(null, 'No se pudo comprobar la sesión.');
  }
}

export type CreditInfo = {
  remaining: number | null;
  reset_at: string | null;
  unlimited: boolean;
};

export class EdgeRecommendationsError extends Error {
  constructor(
    public readonly status: number | null,
    message: string,
    public readonly code?: string,
    public readonly credits?: CreditInfo
  ) {
    super(message);
    this.name = 'EdgeRecommendationsError';
  }
}

type RoutineGenerationCommon = {
  objective: string;
  level: string;
  equipment?: string;
  sessionMinutes?: number;
};

type RoutineGenerationParams =
  | (RoutineGenerationCommon & {
      mode?: 'basic';
      focuses: RoutineFocus[];
      daysPerWeek?: string;
    })
  | (RoutineGenerationCommon & {
      mode: 'pro_plan';
      daysPerWeek: string;
      focus?: RoutineFocus;
    });

const SYNTHETIC_RECOMMENDATION_REQUEST = {
  workouts: [],
  profile: {
    displayName: 'Perfil ficticio de prueba',
    sex: '',
    goal: 'Mejorar la fuerza general',
    level: 'principiante',
    weightKg: null,
    heightCm: null,
    trainingDaysPerWeek: 3,
    sessionMinutes: 45,
    preferredStyle: 'Entrenamiento general',
    equipment: ['Mancuernas'],
    limitations: 'Perfil sintético sin información de una persona real',
    measurements: {},
  },
};

export interface MonthlyCreditBalance {
  unlimited: boolean;
  remaining: number | null;
  limit: number | null;
  reset_at: string;
}

export async function getMonthlyCreditBalance(): Promise<MonthlyCreditBalance> {
  const { data, error } = await supabase.rpc('ai_get_monthly_credit_balance');
  if (error || !data || typeof data !== 'object') throw new Error('No se pudo cargar el saldo de créditos.');
  return data as MonthlyCreditBalance;
}

function isRecommendation(value: unknown): value is Recommendation {
  if (!value || typeof value !== 'object') return false;
  const recommendation = value as Record<string, unknown>;
  return (
    typeof recommendation.title === 'string' &&
    typeof recommendation.description === 'string' &&
    ['strength', 'recovery', 'nutrition', 'technique'].includes(
      recommendation.category as string
    )
  );
}

function isCreditResponse(value: unknown): value is { remaining: number | null; reset_at: string; unlimited: boolean } {
  if (!value || typeof value !== 'object') return false;
  const credits = value as Record<string, unknown>;
  return (
    (credits.remaining === null || (typeof credits.remaining === 'number' && Number.isInteger(credits.remaining) && credits.remaining >= 0)) &&
    typeof credits.reset_at === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(credits.reset_at) &&
    typeof credits.unlimited === 'boolean'
  );
}

function isRoutine(value: unknown): value is Routine {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const routine = value as Record<string, unknown>;
  return (
    typeof routine.id === 'string' &&
    typeof routine.name === 'string' &&
    Array.isArray(routine.exercises)
  );
}

function extractErrorCredits(body: any): CreditInfo | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const source = body.credits && typeof body.credits === 'object' ? body.credits : body.reset_at ? body : null;
  if (!source) return undefined;
  return {
    remaining: typeof source.remaining === 'number' || source.remaining === null ? source.remaining : null,
    reset_at: typeof source.reset_at === 'string' ? source.reset_at : null,
    unlimited: typeof source.unlimited === 'boolean' ? source.unlimited : false,
  };
}

export async function getPersonalizedRecommendationsGroq(): Promise<{ recommendations: Recommendation[]; credits: { remaining: number | null; reset_at: string; unlimited: boolean } | null }> {
  const accessToken = await getAccessToken();

  let response: Response;
  try {
    response = await fetch(`${FUNCTIONS_BASE}/groq-recommendations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(SYNTHETIC_RECOMMENDATION_REQUEST),
    });
  } catch {
    throw new EdgeRecommendationsError(
      null,
      'No se pudo confirmar el resultado. No se reintentó la solicitud.'
    );
  }

  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new EdgeRecommendationsError(
      response.status,
      response.status === 429 ? (body?.error || 'Cuota agotada') : 'Error en Edge Function',
      body?.code,
      extractErrorCredits(body)
    );
  }

  let result: unknown;
  try {
    result = await response.json();
  } catch {
    throw new EdgeRecommendationsError(502, 'Respuesta no válida de Edge Function');
  }
  if (Array.isArray(result) && result.every(isRecommendation)) {
    return { recommendations: result, credits: null };
  }
  if (!result || typeof result !== 'object' || !Array.isArray((result as any).data) || !(result as any).data.every(isRecommendation) || !isCreditResponse((result as any).credits)) {
    throw new EdgeRecommendationsError(502, 'Respuesta no válida de Edge Function');
  }
  return { recommendations: (result as any).data, credits: (result as any).credits };
}

export async function generateRoutineGroq(params: RoutineGenerationParams): Promise<{ routine: Routine; credits: { remaining: number | null; reset_at: string; unlimited: boolean } | null }> {
  const accessToken = await getAccessToken();

  const response = await fetch(`${FUNCTIONS_BASE}/groq-routine`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(params),
  });

  if (!response.ok) {
    const err = await response.json().catch(() => null);
    throw new EdgeRecommendationsError(
      response.status,
      response.status === 429 ? (err?.error || 'Cuota agotada') : 'No se pudo generar la rutina',
      err?.code,
      extractErrorCredits(err)
    );
  }

  let result: unknown;
  try {
    result = await response.json();
  } catch {
    throw new EdgeRecommendationsError(502, 'Respuesta no válida de Edge Function');
  }
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    if ('data' in result) {
      if (!isRoutine((result as any).data) || !isCreditResponse((result as any).credits)) {
        throw new EdgeRecommendationsError(502, 'Respuesta no válida de Edge Function');
      }
      return { routine: (result as any).data as Routine, credits: (result as any).credits };
    }
    if (isRoutine(result)) {
      return { routine: result, credits: null };
    }
  }
  throw new EdgeRecommendationsError(502, 'Respuesta no válida de Edge Function');
}
