// Lazy loader for heavy third-party libs that only the Record/session flow
// needs. Keeps the leaderboard home fast (Spec §6.7 — install encouraged, not
// required; board view must not pull the TF stack).
//
// Each loader injects a CDN <script> once and resolves when the global is ready.
// The service worker caches these after first load (MoveNet weights ~3 MB).

const CDN = {
  tf: 'https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.22.0/dist/tf.min.js',
  poseDetection: 'https://cdn.jsdelivr.net/npm/@tensorflow-models/pose-detection@2.1.3/dist/pose-detection.min.js',
  knnClassifier: 'https://cdn.jsdelivr.net/npm/@tensorflow-models/knn-classifier@1.2.6/dist/knn-classifier.min.js',
  // tus-js-client: the only permitted new runtime dependency (CDN-pinned). Spec rules.
  tus: 'https://cdn.jsdelivr.net/npm/tus-js-client@4.3.1/dist/tus.min.js',
};

const _loaded = new Map();

function loadScript(src) {
  if (_loaded.has(src)) return _loaded.get(src);
  const p = new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) { existing.addEventListener('load', resolve); existing.addEventListener('error', reject); return; }
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(s);
  });
  _loaded.set(src, p);
  return p;
}

// Loads the full MoveNet vision stack (tf → pose-detection → knn-classifier).
// pose-detection depends on tf being present first, so order matters.
export async function ensureVisionLibs() {
  await loadScript(CDN.tf);
  await Promise.all([loadScript(CDN.poseDetection), loadScript(CDN.knnClassifier)]);
  if (typeof tf === 'undefined' || typeof poseDetection === 'undefined') {
    throw new Error('Vision libraries failed to initialise (CDN blocked?)');
  }
}

// Loads tus-js-client; resolves the global `tus` namespace object.
export async function ensureTus() {
  await loadScript(CDN.tus);
  if (typeof tus === 'undefined') throw new Error('tus-js-client failed to load');
  return tus;
}
