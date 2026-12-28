import { UnitSystem } from '../types/cad';

export function toDisplayUnit(meters: number, unit: UnitSystem): number {
  switch (unit) {
    case 'mm':
      return meters * 1000;
    case 'cm':
      return meters * 100;
    case 'm':
    default:
      return meters;
  }
}

export function fromDisplayUnit(value: number, unit: UnitSystem): number {
  switch (unit) {
    case 'mm':
      return value / 1000;
    case 'cm':
      return value / 100;
    case 'm':
    default:
      return value;
  }
}

export function formatLength(meters: number, unit: UnitSystem): string {
  const v = toDisplayUnit(meters, unit);
  if (unit === 'mm') return `${Math.round(v)} mm`;
  if (unit === 'cm') return `${v.toFixed(1)} cm`;
  return `${v.toFixed(3)} m`;
}

export function formatArea(sqMeters: number, unit: UnitSystem): string {
  if (unit === 'mm') return `${Math.round(sqMeters * 1_000_000)} mm²`;
  if (unit === 'cm') return `${(sqMeters * 10_000).toFixed(1)} cm²`;
  return `${sqMeters.toFixed(3)} m²`;
}

export function formatCoord(meters: number, unit: UnitSystem): string {
  const v = toDisplayUnit(meters, unit);
  if (unit === 'mm') return `${Math.round(v)}`;
  if (unit === 'cm') return v.toFixed(1);
  return v.toFixed(2);
}
