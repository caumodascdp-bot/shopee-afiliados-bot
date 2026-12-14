-- ==============================================================================
-- Migration 003: trava global de envio (1 envio total a cada 15 minutos)
-- submitted_at carimba o instante da reserva/submissão ao WhatsApp, antes do
-- envio. É esse carimbo (não o recibo) que alimenta a trava global, para
-- recibo tardio não empurrar o próximo envio e job incerto não ser reenviado.
-- ==============================================================================

ALTER TABLE queue_jobs ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ;

-- Backfill conservador dos envios já submetidos: sem o instante exato da
-- submissão, usa sent_at/updated_at (nunca antes do envio real).
UPDATE queue_jobs
SET submitted_at = COALESCE(sent_at, updated_at)
WHERE submitted_at IS NULL
  AND status IN ('sent', 'delivered', 'awaiting_receipt');

-- Recusa posterior à submissão também foi um envio: carimba para a trava
-- contar esse intervalo.
UPDATE queue_jobs
SET submitted_at = updated_at
WHERE submitted_at IS NULL
  AND status = 'dead_letter'
  AND whatsapp_message_id IS NOT NULL;

-- Job preso em 'processing' com ID reservado pode já ter saído: vira incerto
-- (awaiting_receipt), nunca volta para a fila de envio.
UPDATE queue_jobs
SET status = 'awaiting_receipt',
    submitted_at = COALESCE(submitted_at, updated_at)
WHERE status = 'processing'
  AND whatsapp_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_queue_jobs_submitted_at
  ON queue_jobs (submitted_at DESC)
  WHERE submitted_at IS NOT NULL;
