import type { Database } from "bun:sqlite";

export interface CashuPaymentStats {
  sends: number;
  receives: number;
  swappedSends: number;
  sendSwapFees: number;
  receiveSwapFees: number;
  /** Earliest send/receive operation in this wallet store, in Unix milliseconds. */
  firstRecordedAt: number | null;
}

/** Read-only aggregation; no history pagination, token decoding, or mint calls. */
export function readCashuPaymentStats(db: Database, start: number | undefined, end: number): CashuPaymentStats {
  // Coco stores operation timestamps as seconds, unlike usage (milliseconds).
  const bounds = [start === undefined ? 0 : Math.ceil(start / 1000), Math.floor(end / 1000)] as const;
  const send = db.query<{ sends: number; swappedSends: number; sendSwapFees: number }, [number, number]>(`
    SELECT COUNT(*) FILTER (WHERE state IN ('pending', 'finalized')) AS sends,
           COUNT(*) FILTER (WHERE state IN ('pending', 'finalized') AND needsSwap = 1) AS swappedSends,
           COALESCE(SUM(fee) FILTER (WHERE needsSwap = 1 AND (
             state IN ('pending', 'finalized') OR EXISTS (
               SELECT 1 FROM coco_cashu_proofs p WHERE p.createdByOperationId = s.id AND p.mintUrl = s.mintUrl
             )
           )), 0) AS sendSwapFees
      FROM coco_cashu_send_operations s WHERE createdAt BETWEEN ? AND ?
  `).get(...bounds)!;
  // A saved output also confirms a swap if the app failed to persist the final
  // operation state. A fee on a prepared or rolled-back row alone proves nothing.
  const receive = db.query<{ receives: number; receiveSwapFees: number }, [number, number]>(`
    SELECT COUNT(*) FILTER (WHERE state = 'finalized') AS receives,
           COALESCE(SUM(fee) FILTER (WHERE state = 'finalized' OR EXISTS (
             SELECT 1 FROM coco_cashu_proofs p WHERE p.createdByOperationId = r.id AND p.mintUrl = r.mintUrl
           )), 0) AS receiveSwapFees
      FROM coco_cashu_receive_operations r WHERE unit = 'sat' AND createdAt BETWEEN ? AND ?
  `).get(...bounds)!;
  const { firstRecordedAt } = db.query<{ firstRecordedAt: number | null }, []>(`
    SELECT MIN(firstAt) * 1000 AS firstRecordedAt FROM (
      SELECT MIN(createdAt) AS firstAt FROM coco_cashu_send_operations
      UNION ALL
      SELECT MIN(createdAt) FROM coco_cashu_receive_operations WHERE unit = 'sat'
    )
  `).get()!;
  return { ...send, ...receive, firstRecordedAt };
}
