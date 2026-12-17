export type CreditOperation = 'routine' | 'recommendation';
export interface MonthlyCreditResult {
  allowed: boolean;
  remaining: number | null;
  resetAt: string;
  unlimited: boolean;
  code?: string;
}

export class MonthlyCreditServiceNotConfiguredError extends Error {
  constructor() {
    super('Monthly credit service is not configured');
    this.name = 'MonthlyCreditServiceNotConfiguredError';
  }
}

export class MonthlyCreditService {
  private client: any;

  constructor(client?: any) {
    if (client?.rpc) {
      this.client = client;
      return;
    }
    const url = Deno.env.get('SUPABASE_URL');
    const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !key) throw new MonthlyCreditServiceNotConfiguredError();
    this.client = {
      pending: import('https://esm.sh/@supabase/supabase-js@2').then(({ createClient }) =>
        createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
      ),
    };
  }

  private async rpc(name: string, args: Record<string, unknown>): Promise<any> {
    const client = this.client?.pending ? await this.client.pending : this.client;
    const { data, error } = await client.rpc(name, args);
    if (error) throw new Error(`Monthly credit RPC failed: ${error.code ?? 'unknown'}`);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Invalid monthly credit RPC response');
    }
    return data;
  }

  async reserve(userId: string, reservationId: string, operation: CreditOperation, requiresPro = false): Promise<MonthlyCreditResult> {
    const data = await this.rpc('ai_reserve_monthly_credit', {
      p_user_id: userId,
      p_reservation_id: reservationId,
      p_operation: operation,
      p_requires_pro: requiresPro,
    });
    if (typeof data.allowed !== 'boolean' || typeof data.reset_at !== 'string' || typeof data.unlimited !== 'boolean') {
      throw new Error('Invalid monthly credit reservation contract');
    }
    if (data.remaining !== null && (!Number.isInteger(data.remaining) || data.remaining < 0)) {
      throw new Error('Invalid monthly credit remaining value');
    }
    return { allowed: data.allowed, remaining: data.remaining, resetAt: data.reset_at, unlimited: data.unlimited, code: typeof data.code === 'string' ? data.code : undefined };
  }

  async confirm(reservationId: string): Promise<void> {
    await this.rpc('ai_confirm_monthly_credit', { p_reservation_id: reservationId });
  }

  async refund(reservationId: string): Promise<{ remaining: number | null; reset_at: string | null }> {
    const data = await this.rpc('ai_refund_monthly_credit', { p_reservation_id: reservationId });
    return {
      remaining: Number.isInteger(data.remaining) ? data.remaining : null,
      reset_at: typeof data.reset_at === 'string' ? data.reset_at : null,
    };
  }
}

export function newReservationId(): string {
  return crypto.randomUUID();
}
