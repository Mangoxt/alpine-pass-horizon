/// <reference types="vite/client" />

/**
 * Resolve public asset URLs cleanly relative to Vite's BASE_URL so both
 * local dev (`/`) and GitHub Pages subpaths (`./`) load every asset without 404s.
 */
export function assetUrl(path: string): string {
  const base = import.meta.env.BASE_URL || './';
  const normalizedBase = base.endsWith('/') ? base : `${base}/`;
  const cleanPath = path.replace(/^\/+/, '');
  return `${normalizedBase}${cleanPath}`;
}
