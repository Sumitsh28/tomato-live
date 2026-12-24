import { haversine, type LatLng } from '../../common/geo.ts';
import { travelSeconds, PICKUP_HANDOVER_S, DROP_HANDOVER_S } from '../tracking/eta.ts';

export type BatchLimits = { maxDelayToExistingS: number; maxExtraMeters: number };
export const NORMAL_LIMITS: BatchLimits = { maxDelayToExistingS: 8 * 60, maxExtraMeters: 3000 };
export const SURGE_LIMITS: BatchLimits = { maxDelayToExistingS: 12 * 60, maxExtraMeters: 4500 };

type Stop = { kind: 'pickup' | 'drop'; order: 'E' | 'N'; at: LatLng };

export type BatchPlan = {
  feasible: boolean;
  reason?: string;
  newDeliveredInS: number; // when the NEW order would reach its customer
  existingDelayS: number; // how much later the EXISTING order arrives vs. solo
  extraMeters: number;
  sequence: string[];
  newDropFirst: boolean;
};

function routeTimes(start: LatLng, stops: Stop[], kmh: number) {
  let t = 0;
  let meters = 0;
  let pos = start;
  const done: Record<string, number> = {};
  for (const s of stops) {
    t += travelSeconds(pos, s.at, kmh) + (s.kind === 'pickup' ? PICKUP_HANDOVER_S : DROP_HANDOVER_S);
    meters += haversine(pos, s.at);
    pos = s.at;
    if (s.kind === 'drop') done[s.order] = t;
  }
  return { E: done.E ?? 0, N: done.N ?? 0, meters };
}

/**
 * Can a rider already carrying order E (READY or PICKED_UP) also take N without
 * hurting E's customer too much? Tries every valid stop order (each pickup
 * before its drop) and returns the best plan. Pure function, unit tested.
 */
export function planBatch(rider: LatLng, existing: { status: 'READY' | 'PICKED_UP'; pickup: LatLng; drop: LatLng }, next: { pickup: LatLng; drop: LatLng }, kmh: number, limits: BatchLimits): BatchPlan {
  const Ep: Stop = { kind: 'pickup', order: 'E', at: existing.pickup };
  const Ed: Stop = { kind: 'drop', order: 'E', at: existing.drop };
  const Np: Stop = { kind: 'pickup', order: 'N', at: next.pickup };
  const Nd: Stop = { kind: 'drop', order: 'N', at: next.drop };

  const solo = routeTimes(rider, existing.status === 'READY' ? [Ep, Ed] : [Ed], kmh);
  const sequences: Stop[][] =
    existing.status === 'READY'
      ? [
          [Ep, Np, Ed, Nd],
          [Ep, Np, Nd, Ed],
          [Np, Ep, Ed, Nd],
          [Np, Ep, Nd, Ed],
        ]
      : [
          [Np, Ed, Nd],
          [Np, Nd, Ed],
        ];

  let best: BatchPlan | null = null;
  for (const seq of sequences) {
    const r = routeTimes(rider, seq, kmh);
    const plan: BatchPlan = {
      feasible: true,
      newDeliveredInS: r.N,
      existingDelayS: Math.max(0, r.E - solo.E),
      extraMeters: Math.max(0, r.meters - solo.meters),
      sequence: seq.map((s) => `${s.order}:${s.kind}`),
      newDropFirst: seq.findIndex((s) => s === Nd) < seq.findIndex((s) => s === Ed),
    };
    if (plan.existingDelayS > limits.maxDelayToExistingS) {
      plan.feasible = false;
      plan.reason = 'delays existing order too much';
    } else if (plan.extraMeters > limits.maxExtraMeters) {
      plan.feasible = false;
      plan.reason = 'detour too long';
    }
    const better = !best || (plan.feasible && !best.feasible) || (plan.feasible === best.feasible && plan.newDeliveredInS + plan.existingDelayS < best.newDeliveredInS + best.existingDelayS);
    if (better) best = plan;
  }
  return best!;
}
