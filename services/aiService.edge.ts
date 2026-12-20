/// <reference types="vite/client" />

/**
 * services/aiService.edge.ts
 * Cliente de Edge Functions de Supabase para recomendaciones con perfil e
 * historial reales y generación de rutinas.
 */

import { supabase } from '../src/lib/supabaseClient';
import type { Recommendation, Routine, UserProfile, Workout } from '../types';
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

const MAX_RECOMMENDATION_WORKOUTS = 10;
const MAX_EXERCISES_PER_WORKOUT = 30;
const MAX_SETS_PER_EXERCISE = 20;
const MAX_TEXT_LENGTH = 500;

function sanitizeText(value: unknown, fallback: string, maxLen = MAX_TEXT_LENGTH): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim().slice(0, maxLen);
  return trimmed.length > 0 ? trimmed : fallback;
}

function sanitizeOptionalText(value: unknown, maxLen = MAX_TEXT_LENGTH): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLen) : '';
}

function sanitizeOptionalNumber(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    return null;
  }
  return value;
}

function parseWorkoutTimestamp(date: string): number {
  const timestamp = Date.parse(date);
  return Number.isFinite(timestamp) ? timestamp : 0;
}

/**
 * Construye y sanea el payload de recomendaciones cumpliendo los límites de
 * `validateRecommendationRequest` sin incluir datos de cuenta o plan.
 */
export function buildRecommendationRequest(workouts: Workout[], profile: UserProfile) {
  const recentWorkouts = [...(Array.isArray(workouts) ? workouts : [])]
    .sort((a, b) => parseWorkoutTimestamp(a.date) - parseWorkoutTimestamp(b.date))
    .slice(-MAX_RECOMMENDATION_WORKOUTS)
    .map((workout) => ({
      id: sanitizeText(workout.id, 'Entrenamiento'),
      date: sanitizeText(workout.date, 'sin fecha'),
      name: sanitizeText(workout.name, 'Entrenamiento'),
      exercises: (Array.isArray(workout.exercises) ? workout.exercises : [])
        .slice(0, MAX_EXERCISES_PER_WORKOUT)
        .map((exercise) => ({
          id: sanitizeText(exercise.id, 'Ejercicio'),
          name: sanitizeText(exercise.name, 'Ejercicio'),
          category: sanitizeText(exercise.category, 'general'),
          sets: (Array.isArray(exercise.sets) ? exercise.sets : [])
            .filter((set) => typeof set.reps === 'number' && Number.isFinite(set.reps) && set.reps >= 1 && set.reps <= 1000)
            .slice(0, MAX_SETS_PER_EXERCISE)
            .map((set) => {
              const sanitizedSet: { id: string; reps: number; weight: number; completed?: boolean } = {
                id: sanitizeText(set.id, 'serie'),
                reps: set.reps,
                weight:
                  typeof set.weight === 'number' && Number.isFinite(set.weight)
                    ? Math.min(1000, Math.max(0, set.weight))
                    : 0,
              };
              if (typeof set.completed === 'boolean') {
                sanitizedSet.completed = set.completed;
              }
              return sanitizedSet;
            }),
        })),
    }));

  const equipment = Array.isArray(profile?.equipment)
    ? profile.equipment
        .map((item) => (typeof item === 'string' ? item.trim().slice(0, 100) : ''))
        .filter((item) => item.length > 0)
        .slice(0, 20)
    : [];

  const measurements =
    profile?.measurements && typeof profile.measurements === 'object' && !Array.isArray(profile.measurements)
      ? { ...profile.measurements }
      : {};

  return {
    workouts: recentWorkouts,
    profile: {
      displayName: '',
      sex: sanitizeOptionalText(profile?.sex),
      goal: sanitizeOptionalText(profile?.goal),
      level: sanitizeOptionalText(profile?.level),
      weightKg: sanitizeOptionalNumber(profile?.weightKg, 0, 500),
      heightCm: sanitizeOptionalNumber(profile?.heightCm, 0, 300),
      trainingDaysPerWeek: sanitizeOptionalNumber(profile?.trainingDaysPerWeek, 1, 7),
      sessionMinutes: sanitizeOptionalNumber(profile?.sessionMinutes, 1, 480),
      preferredStyle: sanitizeOptionalText(profile?.preferredStyle),
      equipment,
      limitations: sanitizeOptionalText(profile?.limitations),
      measurements,
    },
  };
}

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

export async function getPersonalizedRecommendationsGroq(
  workouts: Workout[],
  profile: UserProfile
): Promise<{ recommendations: Recommendation[]; credits: { remaining: number | null; reset_at: string; unlimited: boolean } | null }> {
  const accessToken = await getAccessToken();

  let response: Response;
  try {
    response = await fetch(`${FUNCTIONS_BASE}/groq-recommendations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(buildRecommendationRequest(workouts, profile)),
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
