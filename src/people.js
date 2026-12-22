// people.js - the module that gets edited between publishes
export const VERSION = 'v2';
export function crowd(n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push({ id: i, x: Math.sin(i) * 100, z: Math.cos(i) * 100 });
  return out;
}

// a one-line fix nobody rebuilt
