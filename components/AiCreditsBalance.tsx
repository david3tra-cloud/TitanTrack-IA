import React from 'react';
import type { MonthlyCreditBalance } from '../services/aiService.edge';

interface AiCreditsBalanceProps {
  balance: MonthlyCreditBalance | null;
  isPro: boolean;
}

const AiCreditsBalance: React.FC<AiCreditsBalanceProps> = ({ balance, isPro }) => {
  if (isPro || !balance || balance.unlimited) return null;
  const renewal = new Date(balance.reset_at).toLocaleDateString('es-ES', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  });
  return (
    <div className="rounded-2xl border border-cyan-500/25 bg-cyan-500/5 px-4 py-3 text-sm text-cyan-100" role="status" aria-live="polite">
      <strong>Créditos IA: {balance.remaining} de 8</strong>
      <span className="ml-2 text-cyan-200/70">Renovación: {renewal}</span>
    </div>
  );
};

export default AiCreditsBalance;
