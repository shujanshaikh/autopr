import { type ReactNode, type RefObject, useEffect, useId, useState } from "react";

const BODY = "M500 200C600 200 668 268 712 370 752 462 800 600 812 690 822 775 780 806 700 806H290C215 806 175 775 188 690 205 600 255 470 300 370 345 268 405 200 500 200Z";
const PAW = "M8 78C-4 22 40 0 72 2 112 4 140 32 132 80 128 104 102 106 96 88 92 108 56 108 52 88 46 106 12 102 8 78Z";

const ACCESSORIES = {
  glasses: (
    <g fill="#ffffff22" stroke="#12203a" strokeWidth={16}>
      <circle cx={408} cy={505} r={104} />
      <circle cx={600} cy={505} r={104} />
      <path d="M304 490 268 470M704 490 738 470" strokeLinecap="round" />
    </g>
  ),
  hardHat: (
    <g>
      <path d="M318 338C322 226 404 168 500 168S678 226 682 338Z" fill="#ffd02e" />
      <path d="M448 176C448 150 552 150 552 176L560 338H440Z" fill="#ffe27a" />
      <path d="M270 336H730" stroke="#f2b400" strokeWidth={40} strokeLinecap="round" />
    </g>
  ),
  sunglasses: (
    <g transform="rotate(-4 500 345)">
      <path d="M332 330H668" stroke="#12203a" strokeWidth={20} strokeLinecap="round" />
      <path d="M346 328H486C486 420 456 440 416 440S346 420 346 328ZM514 328H654C654 420 624 440 584 440S514 420 514 328Z" fill="#12203a" />
      <path d="M372 348 412 348M540 348 580 348" stroke="#8fa8ff" strokeWidth={13} strokeLinecap="round" />
    </g>
  ),
  goggles: (
    <g>
      <path d="M300 372C380 334 620 334 700 372" stroke="#6b3a1e" strokeWidth={44} fill="none" />
      <g fill="#bfeaff" stroke="#f0b13c" strokeWidth={20}>
        <circle cx={430} cy={350} r={60} />
        <circle cx={570} cy={350} r={60} />
      </g>
      <path d="M404 334l24-22M546 334l24-22" stroke="#fff" strokeWidth={12} strokeLinecap="round" />
    </g>
  ),
} satisfies Record<string, ReactNode>;

function Eye({ cx }: { cx: number }) {
  const clipId = useId();
  return (
    <g data-mascot-eye="">
      <clipPath id={clipId}>
        <ellipse cx={cx} cy={505} rx={64} ry={91} />
      </clipPath>
      <ellipse cx={cx} cy={505} rx={64} ry={91} fill="#fff" />
      <g clipPath={`url(#${clipId})`}>
        <g data-mascot-pupil="" className="lp-mascot-pupil">
          <ellipse cx={cx} cy={505} rx={42} ry={62} fill="#0d1524" />
          <circle cx={cx - 16} cy={476} r={12} fill="#fff" />
        </g>
        <rect className="lp-mascot-lid" x={cx - 70} y={408} width={140} height={194} fill="#9a6bff" />
      </g>
    </g>
  );
}

export function Mascot({ accessory, paws = true }: { accessory?: keyof typeof ACCESSORIES; paws?: boolean }) {
  const gradientId = useId();
  const [hopping, setHopping] = useState(false);
  return (
    <svg
      className={hopping ? "lp-mascot lp-mascot-hop" : "lp-mascot"}
      viewBox="150 0 700 900"
      aria-hidden="true"
      onPointerDown={() => setHopping(true)}
      onAnimationEnd={() => setHopping(false)}
    >
      <linearGradient id={gradientId} x1="0" y1="0" x2=".35" y2="1">
        <stop offset="0" stopColor="#9a6bff" />
        <stop offset="1" stopColor="#6a3fe9" />
      </linearGradient>
      <path d="M500 118V214" stroke="#0d1524" strokeWidth={22} strokeLinecap="round" />
      <circle cx={500} cy={66} r={43} fill="none" stroke="#6a3fe9" strokeWidth={25} />
      <path d={BODY} fill={`url(#${gradientId})`} />
      <path d="M344 350C364 300 392 268 428 250" stroke="#fff" strokeOpacity={0.35} strokeWidth={26} strokeLinecap="round" fill="none" />
      <Eye cx={408} />
      <Eye cx={600} />
      <path d="M466 646C486 674 528 674 548 642" stroke="#0d1524" strokeWidth={12} strokeLinecap="round" fill="none" />
      {accessory ? ACCESSORIES[accessory] : null}
      {paws ? (
        <g fill="#6a3fe9" stroke="#00000022" strokeWidth={5}>
          <path transform="translate(212 764)" d={PAW} />
          <path transform="translate(652 764)" d={PAW} />
        </g>
      ) : null}
    </svg>
  );
}

const PUPIL_REACH_X = 22;
const PUPIL_REACH_Y = 29;
const FULL_REACH_DISTANCE = 160;
const IDLE_AFTER_MS = 2_600;
const IDLE_GLANCE_MS = 1_500;

function pupilTransform(eye: Element, x: number, y: number) {
  const box = eye.getBoundingClientRect();
  const dx = x - (box.left + box.width / 2);
  const dy = y - (box.top + box.height / 2);
  const distance = Math.hypot(dx, dy) || 1;
  const reach = Math.min(1, distance / FULL_REACH_DISTANCE);
  return `translate(${(dx / distance) * PUPIL_REACH_X * reach}px, ${(dy / distance) * PUPIL_REACH_Y * reach}px)`;
}

export function useMascotEyes(rootRef: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const eyes = [...root.querySelectorAll("[data-mascot-eye]")].flatMap((eye) => {
      const pupil = eye.querySelector<SVGGElement>("[data-mascot-pupil]");
      const white = eye.querySelector(":scope > ellipse");
      return pupil && white ? [{ pupil, white }] : [];
    });
    let frame = 0;
    let lastPointerAt = 0;

    const lookAt = (x: number, y: number) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const transforms = eyes.map(({ white }) => pupilTransform(white, x, y));
        eyes.forEach(({ pupil }, index) => {
          pupil.style.transform = transforms[index]!;
        });
      });
    };
    const followPointer = (event: PointerEvent) => {
      lastPointerAt = Date.now();
      lookAt(event.clientX, event.clientY);
    };
    const glance = () => {
      if (document.hidden || Date.now() - lastPointerAt < IDLE_AFTER_MS) return;
      lookAt(Math.random() * window.innerWidth, Math.random() * window.innerHeight);
    };

    window.addEventListener("pointermove", followPointer, { passive: true });
    window.addEventListener("pointerdown", followPointer, { passive: true });
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = reducedMotion ? undefined : window.setInterval(glance, IDLE_GLANCE_MS);
    return () => {
      window.removeEventListener("pointermove", followPointer);
      window.removeEventListener("pointerdown", followPointer);
      window.clearInterval(timer);
      cancelAnimationFrame(frame);
    };
  }, [rootRef]);
}
