/**
 * Every port of the production composition carries a brand: 'real' (a working adapter) or 'unconfigured' (a
 * placeholder that fails closed). A port without a brand is rejected at startup. The registry is private to this
 * file, so a brand cannot be forged by adding a property to an object.
 *
 * markReal is exported because a test that replaces a port must say so explicitly (a spec asserts that no non-spec
 * file outside src/capture-composition imports this file).
 */
export type PortBrand = 'real' | 'unconfigured';

const brands = new WeakMap<object, PortBrand>();

export function markReal<T extends object>(port: T): T {
  brands.set(port, 'real');
  return port;
}

export function markUnconfigured<T extends object>(port: T): T {
  brands.set(port, 'unconfigured');
  return port;
}

export function brandOf(port: object): PortBrand | undefined {
  return brands.get(port);
}

export function isPlaceholder(port: object): boolean {
  return brands.get(port) === 'unconfigured';
}

/** Throws when any named port has no brand. The message names the ports, never a value. */
export function assertBranded(ports: Readonly<Record<string, object>>): void {
  const unbranded = Object.entries(ports)
    .filter(([, port]) => typeof port !== 'object' || port === null || !brands.has(port))
    .map(([name]) => name);
  if (unbranded.length > 0) {
    throw new Error(`Capture wiring: a port has no brand (real or unconfigured): ${unbranded.join(', ')}`);
  }
}
