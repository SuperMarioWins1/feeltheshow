// Depth parallax: tilting the phone (or moving the pointer on desktop) shifts the background light
// and a few foreground layers by different amounts. Writes --tx / --ty (-1..1) on <html>; style.css
// decides what moves and how far. Eased, and idle once settled so it costs nothing while still.
const root = document.documentElement;

if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
  let tx = 0, ty = 0, cx = 0, cy = 0, running = false;
  const clamp = (v) => Math.max(-1, Math.min(1, v));

  const tick = () => {
    cx += (tx - cx) * 0.08;
    cy += (ty - cy) * 0.08;
    root.style.setProperty('--tx', cx.toFixed(3));
    root.style.setProperty('--ty', cy.toFixed(3));
    if (Math.abs(tx - cx) > 0.002 || Math.abs(ty - cy) > 0.002) requestAnimationFrame(tick);
    else running = false;
  };
  const target = (x, y) => {
    tx = clamp(x); ty = clamp(y);
    if (!running) { running = true; requestAnimationFrame(tick); }
  };

  // Phone held upright sits around beta 45-60°; measure tilt from there.
  addEventListener('deviceorientation', (e) => {
    if (e.gamma == null || e.beta == null) return;
    target(e.gamma / 25, (e.beta - 50) / 25);
  }, { passive: true });

  if (matchMedia('(pointer: fine)').matches) {
    addEventListener('pointermove', (e) => {
      target((e.clientX / innerWidth) * 2 - 1, (e.clientY / innerHeight) * 2 - 1);
    }, { passive: true });
  }
}
