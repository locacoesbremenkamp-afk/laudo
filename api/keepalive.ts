import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createClient } from '@supabase/supabase-js';

/**
 * Chamado todo dia pela Vercel (vercel.json > crons). Faz uma consulta leve
 * no banco para o Supabase (plano grátis) não pausar o projeto por falta de uso.
 * Não grava nada.
 */
export default async function handler(_req: VercelRequest, res: VercelResponse) {
  const anon = createClient(process.env.VITE_SUPABASE_URL!, process.env.VITE_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false },
  });
  const started = Date.now();
  const { data, error } = await anon.rpc('public_board');
  if (error) {
    console.error('[keepalive] banco não respondeu:', error.message);
    return res.status(503).json({ ok: false, error: error.message });
  }
  return res.json({ ok: true, chamados: Array.isArray(data) ? data.length : 0, ms: Date.now() - started });
}
