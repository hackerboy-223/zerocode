import { useEffect, useRef, useState } from "react";

type Particle = {
  x: number;
  y: number;
  angle: number;
  distance: number;
  radius: number;
  hue: number;
  phase: number;
};

export default function ParticleWordmark() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [canvasReady, setCanvasReady] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d", { alpha: true });
    if (!canvas || !context) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    let particles: Particle[] = [];
    let width = 620;
    let height = 160;
    let pixelRatio = 1;
    let lastFrame = 0;
    let paused = document.hidden;
    let hasDrawn = false;

    const buildParticles = () => {
      const offscreen = document.createElement("canvas");
      offscreen.width = Math.round(width * pixelRatio);
      offscreen.height = Math.round(height * pixelRatio);
      const mask = offscreen.getContext("2d", { willReadFrequently: true });
      if (!mask) return;
      mask.scale(pixelRatio, pixelRatio);
      mask.clearRect(0, 0, width, height);
      mask.textAlign = "center";
      mask.textBaseline = "middle";
      mask.font = `800 ${Math.min(88, width * 0.14)}px Manrope, DM Sans, system-ui, sans-serif`;
      mask.fillStyle = "#fff";
      mask.fillText("ZeroCode", width / 2, height / 2 + 1, width - 18);

      const pixels = mask.getImageData(0, 0, offscreen.width, offscreen.height).data;
      const next: Particle[] = [];
      const step = Math.max(2, Math.round(2.8 * pixelRatio));
      for (let y = 0; y < offscreen.height; y += step) {
        for (let x = 0; x < offscreen.width; x += step) {
          const alpha = pixels[(y * offscreen.width + x) * 4 + 3];
          if (alpha > 80) {
            const px = x / pixelRatio;
            const py = y / pixelRatio;
            const angle = Math.random() * Math.PI * 2;
            next.push({
              x: px,
              y: py,
              angle,
              distance: 18 + Math.random() * 112,
              radius: 0.82 + Math.random() * 1.2,
              hue: [204, 213, 190, 260][Math.floor(Math.random() * 4)],
              phase: Math.random() * Math.PI * 2,
            });
          }
        }
      }
      particles = next;
    };

    const resize = () => {
      const bounds = canvas.getBoundingClientRect();
      width = Math.max(280, bounds.width || 620);
      height = Math.max(112, bounds.height || 160);
      pixelRatio = Math.min(window.devicePixelRatio || 1, 1.5);
      canvas.width = Math.round(width * pixelRatio);
      canvas.height = Math.round(height * pixelRatio);
      context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
      buildParticles();
      if (reducedMotion.matches) draw(0, true);
    };

    const draw = (time: number, still = false) => {
      context.clearRect(0, 0, width, height);
      const cycle = (time / 1000) % 9;
      const scatter = still ? 0 : cycle < 5.2 ? 0 : cycle < 6.8
        ? Math.pow((cycle - 5.2) / 1.6, 1.7)
        : Math.pow(1 - (cycle - 6.8) / 2.2, 1.7);
      const centerX = 0;
      const centerY = 0;

      for (const particle of particles) {
        const drift = still ? 0 : Math.sin(time * 0.00065 + particle.phase) * 1.7;
        const burst = scatter * particle.distance;
        const x = particle.x + centerX + Math.cos(particle.angle) * burst + Math.cos(particle.phase + time * 0.0007) * drift;
        const y = particle.y + centerY + Math.sin(particle.angle) * burst + Math.sin(particle.phase + time * 0.0008) * drift;
        const alpha = 0.78 - scatter * 0.22;
        context.beginPath();
        context.fillStyle = `hsla(${particle.hue}, 88%, ${66 + (particle.hue % 4) * 2}%, ${alpha})`;
        context.shadowColor = `hsla(${particle.hue}, 95%, 65%, .34)`;
        context.shadowBlur = scatter > 0.15 ? 5 : 2;
        context.arc(x, y, particle.radius * (1 - scatter * 0.12), 0, Math.PI * 2);
        context.fill();
      }
      context.shadowBlur = 0;
      if (!hasDrawn) {
        hasDrawn = true;
        setCanvasReady(true);
      }
    };

    const animate = (time: number) => {
      if (paused || reducedMotion.matches) return;
      if (time - lastFrame > 28) {
        draw(time);
        lastFrame = time;
      }
      frame = window.requestAnimationFrame(animate);
    };
    const onVisibility = () => {
      paused = document.hidden;
      if (!paused && !reducedMotion.matches) frame = window.requestAnimationFrame(animate);
      else window.cancelAnimationFrame(frame);
    };
    const onMotionChange = () => {
      if (reducedMotion.matches) {
        window.cancelAnimationFrame(frame);
        draw(0, true);
      } else if (!paused) frame = window.requestAnimationFrame(animate);
    };

    resize();
    if (!reducedMotion.matches && !paused) frame = window.requestAnimationFrame(animate);
    document.addEventListener("visibilitychange", onVisibility);
    reducedMotion.addEventListener?.("change", onMotionChange);
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);

    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      reducedMotion.removeEventListener?.("change", onMotionChange);
    };
  }, []);

  return (
    <div className={"particle-wordmark" + (canvasReady ? " is-ready" : "")} aria-label="ZeroCode">
      <span className="particle-wordmark-fallback" aria-hidden="true">ZeroCode</span>
      <canvas ref={canvasRef} role="img" aria-label="ZeroCode formé de particules bleues et cyan qui se dispersent puis se recomposent." />
      <span className="sr-only">ZeroCode</span>
    </div>
  );
}
