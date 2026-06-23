// Brand constant — single source of truth for the product name (Spec §14.6).
// "Murph" alone is likely contested space (memorial-foundation sensitivities,
// Spec §14.6); routing every user-visible name through one constant keeps a
// rename cheap. All UI copy must reference BRAND rather than hardcoding a name.
export const BRAND = 'Murph';

// Tagline used on the home/empty states.
export const TAGLINE = 'The verified Murph leaderboard';
